import {Injectable,BadRequestException,ForbiddenException,UnauthorizedException,HttpException} from '@nestjs/common';
import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Database,audit} from './database.js';
import {hash,seal,secret} from './security.js';
import {StripeGateway,type StripeSubscriptionView} from './stripe-gateway.js';
import {OnboardingService} from './onboarding.service.js';
import {IdentitiesService} from './identities.service.js';
import {MailService} from './mail.service.js';
import {billingCode,billingCycles} from './billing-catalog.js';
import {lockSeats,planUsers,seatHolders} from './seats.js';
import {emitN8nBilling} from './n8n/events.service.js';

/**
 * Gateway pagamenti (docs/PAGAMENTI.md § 4-7). Il prodotto chiede un pagamento, Stripe incassa e avvisa Connect,
 * Connect rilegge l'abbonamento, attiva cliente e licenza e manda al prodotto un solo evento con lo stato completo.
 */
const url=z.string().url().max(2000);
const base={plan:billingCode,cycle:z.enum(billingCycles),addons:z.array(billingCode).max(20).default([])};
export const checkoutSchema=z.union([
 z.object({activationRequestId:z.string().uuid(),...base,successUrl:url,cancelUrl:url}).strict(),
 z.object({localTenantId:z.string().min(1).max(200),...base,successUrl:url,cancelUrl:url}).strict()
]);
export const changeSchema=z.object({localTenantId:z.string().min(1).max(200),...base}).strict();
export const portalSchema=z.object({localTenantId:z.string().min(1).max(200),returnUrl:url}).strict();
export const confirmSchema=z.object({checkoutId:z.string().regex(/^co_[a-f0-9]{24}$/)}).strict();
export const pauseSchema=z.object({localTenantId:z.string().min(1).max(200)}).strict();
export const webhookEndpointSchema=z.object({url:url}).strict();

/** JSON con chiavi ordinate: jsonb di PostgreSQL non conserva l'ordine delle chiavi. */
const canonical=(v:unknown)=>JSON.stringify(v??null,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:1)):x);
const ACCESS=new Set(['trialing','active']);
const fail=(status:number,code:string,message:string)=>new HttpException({statusCode:status,code,message},status);

type Source={id:string;appId:string;origins:string[]};
type Sub={id:string;app_id:string;source_id:string;checkout_id:string|null;customer_id:string|null;local_tenant_id:string|null;installation_id:string|null;stripe_customer_id:string|null;stripe_subscription_id:string;status:string;access:boolean;plan:string|null;cycle:string|null;addons:string[];current_period_end:Date|null;cancel_at_period_end:boolean;pause:{since:string;remainingDays:number}|null;last_payment:any;version:number;activation_state:string;activation_error:string|null;pending_plan:string|null};

@Injectable()
export class BillingService {
 /** Un abbonamento alla volta: Stripe manda più eventi quasi insieme per lo stesso pagamento. */
 private readonly chains=new Map<string,Promise<unknown>>();
 constructor(private readonly db:Database,private readonly stripe:StripeGateway,private readonly onboarding:OnboardingService,private readonly identities:IdentitiesService,private readonly mail:MailService){}

 // ---------- sorgente ----------

 /** Stesse credenziali di app-onboarding: Bearer segreto della sorgente e X-Connect-Source. */
 async source(req:any):Promise<Source>{
  const declared=String(req.headers?.['x-connect-source']||'');
  if(!declared)throw new UnauthorizedException('Credenziali di sorgente richieste');
  const [row]=await this.db.query('SELECT app_id FROM connect_sources WHERE id=$1',[declared]);
  if(!row)throw new UnauthorizedException('Sorgente non autorizzata');
  const s:any=await this.onboarding.authenticate(req,{schemaVersion:1,sourceId:declared,appId:row.app_id});
  if(s.presenter_id&&!s.integration_approved)throw new ForbiddenException('Sorgente non ancora approvata');
  return {id:s.id,appId:s.approved_app_id||s.app_id,origins:s.origins||[]};
 }
 private allowed(source:Source,value:string){
  let u:URL;try{u=new URL(value);}catch{throw new BadRequestException('Indirizzo non valido');}
  const local=['localhost','127.0.0.1','[::1]'].includes(u.hostname);
  if(u.protocol!=='https:'&&!(local&&u.protocol==='http:'))throw new BadRequestException('Serve HTTPS');
  if(!source.origins.includes(u.origin))throw new BadRequestException(`Origine non registrata per la sorgente: ${u.origin}`);
 }
 private async tenant(source:Source,localTenantId:string){
  const [b]=await this.db.query('SELECT customer_id FROM source_tenant_bindings WHERE source_id=$1 AND local_tenant_id=$2',[source.id,localTenantId]);
  if(!b)throw fail(404,'no_subscription','Azienda locale non collegata a Connect');
  return b.customer_id as string;
 }

 // ---------- dal prodotto ----------

 async checkout(req:any,body:unknown,key:string|undefined){
  const source=await this.source(req);
  if(!key||key.length>200)throw new BadRequestException('Idempotency-Key richiesta');
  const p=checkoutSchema.safeParse(body);if(!p.success)throw new BadRequestException(p.error.issues.map(i=>`${i.path.join('.')} ${i.message}`).join('; '));
  const b=p.data;this.allowed(source,b.successUrl);this.allowed(source,b.cancelUrl);
  const digest=hash(JSON.stringify(b));
  const [seen]=await this.db.query('SELECT * FROM billing_checkouts WHERE source_id=$1 AND idempotency_key=$2',[source.id,key]);
  if(seen&&seen.request_hash!==digest)throw fail(409,'idempotency_conflict','Stessa Idempotency-Key con un corpo diverso');
  if(seen?.stripe_session_id)return {checkoutId:seen.id,url:seen.url,expiresAt:seen.expires_at};
  const [app]=await this.db.query('SELECT billing_enabled FROM applications WHERE id=$1',[source.appId]);
  if(!app?.billing_enabled)throw fail(409,'billing_disabled','Vendita online non attiva per questa app');
  const prices=await this.prices(source.appId,b.plan,b.cycle,b.addons);
  let customerId:string|null=null,email:string|undefined,activation:string|null=null,stripeCustomer:string|undefined;
  if('activationRequestId' in b){
   const [r]=await this.db.query("SELECT id,email,state FROM onboarding_requests WHERE id=$1 AND source_id=$2 AND kind='activation'",[b.activationRequestId,source.id]);
   if(!r)throw fail(404,'not_found','Richiesta di attivazione sconosciuta per questa sorgente');
   if(['rejected','expired'].includes(r.state))throw fail(409,'activation_closed','Richiesta di attivazione chiusa');
   if(r.state==='completed')throw fail(409,'already_subscribed','Attivazione già completata: usa localTenantId');
   activation=r.id;email=r.email;
  }else{
   customerId=await this.tenant(source,b.localTenantId);
   const [live]=await this.db.query('SELECT access,status,stripe_customer_id FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 ORDER BY updated_at DESC LIMIT 1',[customerId,source.appId]);
   if(live?.status==='past_due')throw fail(409,'already_subscribed','Rinnovo non pagato: saldalo dal portale pagamenti');
   if(live?.access)throw fail(409,'already_subscribed','Abbonamento già attivo: usa change');
   // In pausa c'è già un abbonamento con i giorni da parte: si riprende (§ 4.6), non se ne apre un secondo.
   if(live?.status==='paused')throw fail(409,'subscription_paused','Abbonamento in pausa: usa resume');
   stripeCustomer=live?.stripe_customer_id||undefined;
  }
  const id=seen?.id||'co_'+randomBytes(12).toString('hex');
  // Azienda già esistente: la squadra deve stare nel piano, e finché la sessione è aperta non può superarlo (§ 3.1).
  await this.db.transaction(async tx=>{
   if(customerId)await this.assertTeamFits(tx,customerId,source.appId,b.plan);
   if(!seen)await tx.query(`INSERT INTO billing_checkouts(id,source_id,app_id,activation_request_id,customer_id,local_tenant_id,plan,cycle,addons,idempotency_key,request_hash,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '24 hours')`,[id,source.id,source.appId,activation,customerId,'localTenantId' in b?b.localTenantId:null,b.plan,b.cycle,JSON.stringify(b.addons),key,digest]);
   else await tx.query("UPDATE billing_checkouts SET state='open',expires_at=now()+interval '24 hours' WHERE id=$1",[id]);
  });
  const meta={checkout_id:id,app_id:source.appId,source_id:source.id};
  const session=await this.stripe.createCheckout({prices,customerEmail:email,stripeCustomer,reference:id,metadata:meta,
   successUrl:b.successUrl.replace('{CHECKOUT_ID}',id),cancelUrl:b.cancelUrl,idempotencyKey:'checkout:'+id})
   .catch(async error=>{await this.db.query("UPDATE billing_checkouts SET state='expired' WHERE id=$1 AND stripe_session_id IS NULL",[id]);throw error;});
  const expiresAt=new Date(session.expiresAt*1000);
  await this.db.query('UPDATE billing_checkouts SET stripe_session_id=$2,url=$3,expires_at=$4 WHERE id=$1',[id,session.id,session.url,expiresAt]);
  return {checkoutId:id,url:session.url,expiresAt};
 }

 /** Prezzi Stripe attivi per piano e addon; codici sconosciuti o archiviati = errore del contratto. */
 private async prices(appId:string,plan:string,cycle:string,addons:string[]){
  const one=async(code:string,kind:'plan'|'addon')=>{
   const [p]=await this.db.query(`SELECT p.stripe_price_id FROM billing_prices p JOIN billing_items i ON i.app_id=p.app_id AND i.code=p.code
    WHERE p.app_id=$1 AND p.code=$2 AND p.cycle=$3 AND p.active AND i.kind=$4 AND NOT i.archived AND p.stripe_price_id IS NOT NULL`,[appId,code,cycle,kind]);
   if(!p)throw fail(400,kind==='plan'?'unknown_plan':'unknown_addon',`${kind==='plan'?'Piano':'Addon'} non in vendita: ${code} (${cycle})`);
   return p.stripe_price_id as string;
  };
  if(new Set(addons).size!==addons.length)throw fail(400,'unknown_addon','Addon ripetuto');
  return [await one(plan,'plan'),...await Promise.all(addons.map(a=>one(a,'addon')))];
 }

 async confirm(req:any,body:unknown){
  const source=await this.source(req);
  const {checkoutId}=confirmSchema.parse(body);
  const [c]=await this.db.query('SELECT * FROM billing_checkouts WHERE id=$1 AND source_id=$2',[checkoutId,source.id]);
  if(!c?.stripe_session_id)throw fail(404,'not_found','Pagamento sconosciuto');
  const s=await this.stripe.retrieveCheckout(c.stripe_session_id);
  if(s.status==='expired')await this.db.query("UPDATE billing_checkouts SET state='expired' WHERE id=$1 AND state='open'",[c.id]);
  if(s.status!=='complete'||!s.subscription)return {paid:false,subscription:null};
  const sub=await this.sync(s.subscription,'checkout_completed');
  return {paid:true,subscription:sub&&sub.customer_id?this.view(sub):null};
 }

 /** Abbonamento vivo (accesso aperto) dell'azienda per l'app della sorgente. */
 private async live(source:Source,localTenantId:string){
  const customerId=await this.tenant(source,localTenantId);
  const [s]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 AND access ORDER BY updated_at DESC LIMIT 1',[customerId,source.appId]);
  if(!s)throw fail(404,'no_subscription','Nessun abbonamento attivo');
  return s;
 }

 /** Cambio piano, ciclo o addon (§ 4.3): il prodotto manda la situazione voluta, completa. */
 async change(req:any,body:unknown,key:string|undefined){
  const source=await this.source(req);
  if(!key||key.length>200)throw new BadRequestException('Idempotency-Key richiesta');
  const p=changeSchema.safeParse(body);if(!p.success)throw new BadRequestException(p.error.issues.map(i=>`${i.path.join('.')} ${i.message}`).join('; '));
  const b=p.data,digest=hash(JSON.stringify(b));
  const [seen]=await this.db.query('SELECT request_hash,response FROM billing_requests WHERE source_id=$1 AND idempotency_key=$2',[source.id,key]);
  if(seen&&seen.request_hash!==digest)throw fail(409,'idempotency_conflict','Stessa Idempotency-Key con un corpo diverso');
  if(seen?.response)return seen.response;
  if(!seen)await this.db.query("INSERT INTO billing_requests(source_id,idempotency_key,kind,request_hash) VALUES($1,$2,'change',$3)",[source.id,key,digest]);
  const sub=await this.live(source,b.localTenantId);
  const wanted=await this.prices(source.appId,b.plan,b.cycle,b.addons);
  const remote=await this.stripe.retrieveSubscription(sub.stripe_subscription_id);
  const keep=new Set(wanted.filter(w=>remote.prices.includes(w)));
  const remove=remote.items.filter(i=>!keep.has(i.price)).map(i=>i.id),add=wanted.filter(w=>!keep.has(w));
  let actionUrl:string|null=null;
  const release=()=>this.db.query('UPDATE billing_requests SET hold_plan=null WHERE source_id=$1 AND idempotency_key=$2',[source.id,key]);
  if(remove.length||add.length){
   // Squadra oltre la capienza del piano richiesto: si rifiuta qui, prima di toccare Stripe (§ 3.1).
   if(sub.customer_id&&b.plan!==await this.planOf(source.appId,remote.prices))await this.db.transaction(async tx=>{
    if(await this.assertTeamFits(tx,sub.customer_id!,source.appId,b.plan))await tx.query('UPDATE billing_requests SET customer_id=$3,app_id=$4,hold_plan=$5,held_at=now() WHERE source_id=$1 AND idempotency_key=$2',[source.id,key,sub.customer_id,source.appId,b.plan]);
   });
   // Mensile e annuale non convivono nello stesso abbonamento Stripe: si cambiano tutte le voci insieme.
   try{const r=await this.stripe.changeSubscription(sub.stripe_subscription_id,remove,add,'change:'+source.id+':'+key);actionUrl=r.actionUrl;}
   catch(error){
    // Esito da rileggere: la prenotazione si scioglie solo quando lo stato di Stripe è stato riallineato.
    await this.sync(sub.stripe_subscription_id,'plan_changed').then(release,()=>undefined);
    throw error;
   }
  }
  const after=await this.sync(sub.stripe_subscription_id,'plan_changed');
  await release();
  const response={...this.view(after||sub),...(actionUrl?{actionUrl}:{})};
  await this.db.query('UPDATE billing_requests SET response=$3 WHERE source_id=$1 AND idempotency_key=$2',[source.id,key,JSON.stringify(response)]);
  return response;
 }

 /** Il piano richiesto contiene la squadra attiva? Se ha un limite resta il lucchetto fino al commit e torna true. */
 private async assertTeamFits(tx:any,customerId:string,appId:string,plan:string){
  await lockSeats(tx,customerId,appId);
  const limit=await planUsers(tx,appId,plan);if(limit===null)return false;
  const users=(await seatHolders(tx,customerId,appId)).size;
  if(users>limit)throw new HttpException({statusCode:409,code:'team_exceeds_plan',limit,users,message:`La squadra ha ${users} utenti e il piano scelto ne comprende ${limit}: riduci prima la squadra`},409);
  return true;
 }

 /** Piano corrispondente a un elenco di prezzi Stripe; fra più piani, quello con meno posti. */
 private async planOf(appId:string,prices:string[]):Promise<string|null>{
  if(!prices.length)return null;
  const rows=await this.db.query(`SELECT p.code FROM billing_prices p JOIN billing_items i ON i.app_id=p.app_id AND i.code=p.code
   LEFT JOIN billing_catalogs c ON c.app_id=p.app_id WHERE p.app_id=$1 AND i.kind='plan' AND p.stripe_price_id=ANY($2::text[])
   ORDER BY (c.published_user_limits->>p.code)::int NULLS LAST LIMIT 1`,[appId,prices]);
  return rows[0]?.code??null;
 }

 /**
  * Pausa e ripresa (§ 4.6, decisione di Eugenio del 21/12/2026): in pausa il servizio è spento ovunque (access false) e i giorni
  * già pagati restano da parte; alla ripresa tornano tutti, senza addebito, e i rinnovi ripartono dalla nuova scadenza.
  */
 async pause(req:any,body:unknown,key:string|undefined){return this.pauseOrResume(req,body,key,'pause');}
 async resume(req:any,body:unknown,key:string|undefined){return this.pauseOrResume(req,body,key,'resume');}
 private async pauseOrResume(req:any,body:unknown,key:string|undefined,kind:'pause'|'resume'){
  const source=await this.source(req);
  if(!key||key.length>200)throw new BadRequestException('Idempotency-Key richiesta');
  const p=pauseSchema.safeParse(body);if(!p.success)throw new BadRequestException(p.error.issues.map(i=>`${i.path.join('.')} ${i.message}`).join('; '));
  const b=p.data,digest=hash(kind+':'+JSON.stringify(b));
  const [seen]=await this.db.query('SELECT request_hash,response FROM billing_requests WHERE source_id=$1 AND idempotency_key=$2',[source.id,key]);
  if(seen&&seen.request_hash!==digest)throw fail(409,'idempotency_conflict','Stessa Idempotency-Key con un corpo diverso');
  if(seen?.response)return seen.response;
  const customerId=await this.tenant(source,b.localTenantId);
  const [sub]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 ORDER BY (status NOT IN (\'canceled\',\'incomplete_expired\')) DESC,updated_at DESC LIMIT 1',[customerId,source.appId]);
  if(!sub||['canceled','incomplete_expired'].includes(sub.status))throw fail(404,'no_subscription','Nessun abbonamento da mettere in pausa o riprendere');
  if(!seen)await this.db.query('INSERT INTO billing_requests(source_id,idempotency_key,kind,request_hash) VALUES($1,$2,$3,$4)',[source.id,key,kind,digest]);
  const now=Math.floor(Date.now()/1000);
  if(kind==='pause'){
   if(sub.status!=='paused'){
    // Solo un abbonamento in regola: chi ha un rinnovo da pagare paga prima; chi ha già disdetto lascia scadere.
    if(!['active','trialing'].includes(sub.status)||!sub.access)throw fail(409,'not_pausable','Si mette in pausa solo un abbonamento attivo e pagato');
    if(sub.cancel_at_period_end)throw fail(409,'not_pausable','Abbonamento già disdetto: annulla prima la disdetta');
    const end=sub.current_period_end?Math.floor(new Date(sub.current_period_end).getTime()/1000):now;
    await this.stripe.pauseSubscription(sub.stripe_subscription_id,{paused_at:String(now),paused_remaining_seconds:String(Math.max(0,end-now))},'pause:'+source.id+':'+key);
   }
  }else{
   if(sub.status!=='paused')throw fail(409,'not_paused','Abbonamento non in pausa');
   const remote=await this.stripe.retrieveSubscription(sub.stripe_subscription_id);
   const remaining=Number(remote.metadata.paused_remaining_seconds||0);
   // Meno di un'ora da restituire: il nuovo periodo parte subito (Stripe vuole una fine prova abbastanza nel futuro).
   await this.stripe.resumeSubscription(sub.stripe_subscription_id,remaining>3600?now+remaining:null,'resume:'+source.id+':'+key);
  }
  const after=await this.sync(sub.stripe_subscription_id,kind==='pause'?'paused':'resumed');
  const response=this.view(after||sub);
  await this.db.query('UPDATE billing_requests SET response=$3 WHERE source_id=$1 AND idempotency_key=$2',[source.id,key,JSON.stringify(response)]);
  return response;
 }

 /** Portale Stripe del cliente: carta, fatture, disdetta (§ 4.4). */
 async portal(req:any,body:unknown){
  const source=await this.source(req);
  const b=portalSchema.parse(body);this.allowed(source,b.returnUrl);
  const customerId=await this.tenant(source,b.localTenantId);
  const [s]=await this.db.query<Sub>('SELECT stripe_customer_id FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 AND stripe_customer_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1',[customerId,source.appId]);
  if(!s)throw fail(404,'no_subscription','Nessun abbonamento');
  // Con posti limitati i cambi di piano devono passare da change: un portale che li permette non si apre (§ 3.1).
  const [limited]=await this.db.query("SELECT 1 FROM billing_catalogs WHERE app_id=$1 AND published_user_limits<>'{}'::jsonb",[source.appId]);
  if(limited&&await this.stripe.portalAllowsPlanChange())throw fail(503,'portal_plan_change_enabled','Portale pagamenti non disponibile: nella configurazione Stripe è attivo il cambio piano');
  return {url:await this.stripe.portal(s.stripe_customer_id!,b.returnUrl)};
 }

 async subscription(req:any,localTenantId:string){
  const source=await this.source(req);
  const customerId=await this.tenant(source,String(localTenantId||''));
  const [s]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 ORDER BY (status NOT IN (\'canceled\',\'incomplete_expired\')) DESC,updated_at DESC LIMIT 1',[customerId,source.appId]);
  if(!s)throw fail(404,'no_subscription','Nessun abbonamento');
  return this.view(s);
 }

 /** Indirizzo del ricevitore di eventi del prodotto. Il segreto si vede una volta sola; ogni chiamata lo rinnova. */
 async registerWebhook(req:any,body:unknown){
  const source=await this.source(req);
  const b=webhookEndpointSchema.parse(body);this.allowed(source,b.url);
  if(new URL(b.url).protocol!=='https:')throw new BadRequestException('Serve HTTPS');
  const value=secret(),cipher=seal(value);
  await this.db.transaction(async tx=>{
   await tx.query('UPDATE connect_sources SET billing_webhook_url=$2,billing_webhook_secret_cipher=$3 WHERE id=$1',[source.id,b.url,cipher]);
   await tx.query('UPDATE webhook_endpoints SET url=$2,secret_cipher=$3 WHERE billing_source_id=$1',[source.id,b.url,cipher]);
   await audit(tx,'source:'+source.id,'billing.webhook.register',source.id,{url:b.url});
  });
  return {url:b.url,secret:value};
 }

 // ---------- da Stripe ----------

 async webhook(raw:Buffer,signature:string){
  if(!Buffer.isBuffer(raw)||!signature)throw new BadRequestException('Firma Stripe mancante');
  let e;try{e=this.stripe.verifyEvent(raw,signature);}catch(error){if(error instanceof HttpException)throw error;throw new BadRequestException('Firma Stripe non valida');}
  const inserted=await this.db.query('INSERT INTO billing_stripe_events(id,type) VALUES($1,$2) ON CONFLICT(id) DO NOTHING RETURNING id',[e.id,e.type]);
  if(!inserted.length){const [old]=await this.db.query('SELECT processed_at FROM billing_stripe_events WHERE id=$1',[e.id]);if(old?.processed_at)return {received:true,duplicate:true};}
  const o=e.object||{},subId:string|null=
   e.type==='checkout.session.completed'?(o.mode==='subscription'?o.subscription:null):
   e.type.startsWith('customer.subscription.')?o.id:
   e.type.startsWith('invoice.')?(o.subscription||o.parent?.subscription_details?.subscription||null):null;
  const reason=({'checkout.session.completed':'checkout_completed','invoice.paid':'renewed','invoice.payment_failed':'payment_failed','customer.subscription.deleted':'canceled'} as Record<string,string>)[e.type]||'updated';
  try{
   if(subId)await this.sync(typeof subId==='string'?subId:(subId as any).id,reason);
   await this.db.query('UPDATE billing_stripe_events SET processed_at=now(),error=null WHERE id=$1',[e.id]);
   return {received:true};
  }catch(error){
   // Errore = 500: Stripe riprova più tardi con lo stesso evento.
   await this.db.query('UPDATE billing_stripe_events SET error=$2 WHERE id=$1 AND processed_at IS NULL',[e.id,(error instanceof Error?error.message:'errore').slice(0,500)]);
   throw error;
  }
 }

 /** Rilegge l'abbonamento da Stripe e allinea tutto. Serializzato per abbonamento. */
 sync(stripeSubscriptionId:string,reason:string):Promise<Sub|null>{
  const prev=this.chains.get(stripeSubscriptionId)||Promise.resolve();
  const next=prev.catch(()=>undefined).then(()=>this.syncNow(stripeSubscriptionId,reason));
  this.chains.set(stripeSubscriptionId,next);
  return next.finally(()=>{if(this.chains.get(stripeSubscriptionId)===next)this.chains.delete(stripeSubscriptionId);}) as Promise<Sub|null>;
 }

 private async syncNow(id:string,reason:string):Promise<Sub|null>{
  for(let attempt=0;attempt<4;attempt++){
   const result=await this.syncAttempt(id,reason);
   if(result!==undefined)return result;
  }
  throw fail(503,'billing_sync_busy','Abbonamento aggiornato in parallelo: riprova');
 }

 private async syncAttempt(id:string,reason:string):Promise<Sub|null|undefined>{
  let [row]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE stripe_subscription_id=$1',[id]);
  // Leggiamo la versione prima di Stripe: uno snapshot remoto già superato non può sovrascrivere una versione nuova.
  const expectedVersion=row?.version??0,expectedPendingPlan=row?.pending_plan??null;
  const remote=await this.stripe.retrieveSubscription(id);
  const [checkout]=row?.checkout_id?await this.db.query('SELECT * FROM billing_checkouts WHERE id=$1',[row.checkout_id]):remote.metadata.checkout_id?await this.db.query('SELECT * FROM billing_checkouts WHERE id=$1',[remote.metadata.checkout_id]):[];
  if(!row&&!checkout)return null; // abbonamento non nato da Connect: non è nostro
  const appId=row?.app_id||checkout.app_id,state=await this.stateOf(appId,remote);
  if(!row){
   const activation=checkout.activation_request_id?'pending':'not_needed';
   let localTenant=checkout.local_tenant_id;
   await this.db.query(`INSERT INTO billing_subscriptions(id,app_id,source_id,checkout_id,customer_id,local_tenant_id,stripe_customer_id,stripe_subscription_id,status,activation_state)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'incomplete',$9) ON CONFLICT(stripe_subscription_id) DO NOTHING`,[randomUUID(),appId,checkout.source_id,checkout.id,checkout.customer_id,localTenant,remote.customer,id,activation]);
   // Il limite del piano comprato vale da subito, prima che la sessione di pagamento risulti chiusa.
   await this.db.query('UPDATE billing_subscriptions SET plan=$2 WHERE stripe_subscription_id=$1 AND version=0',[id,state.plan]);
   await this.db.query("UPDATE billing_checkouts SET state='completed' WHERE id=$1",[checkout.id]);
   [row]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE stripe_subscription_id=$1',[id]);
  }
  // Primo pagamento di un cliente nuovo: Connect completa da solo la pratica di attivazione (§ 5).
  let activated=false;
  if(!row.customer_id&&state.access&&checkout?.activation_request_id){row=await this.activate(row,checkout.activation_request_id,state.functions);activated=!!row.customer_id;}
  const pendingPlan=await this.planOf(appId,remote.pendingPrices??[]);
  return this.db.transaction(async tx=>{
   const current=(await tx.query<Sub>('SELECT * FROM billing_subscriptions WHERE id=$1 FOR UPDATE',[row.id])).rows[0];
   // Una seconda istanza può aver già scritto licenza, evento e audit. Rileggere Stripe prima di riprovare.
   if(!current||current.version!==expectedVersion||current.pending_plan!==expectedPendingPlan)return undefined;
   const changed=activated||current.status!==state.status||current.access!==state.access||current.plan!==state.plan||current.cycle!==state.cycle||JSON.stringify(current.addons)!==JSON.stringify(state.addons)
    ||String(current.current_period_end?.valueOf()??'')!==String(state.currentPeriodEnd?.valueOf()??'')||current.cancel_at_period_end!==state.cancelAtPeriodEnd||canonical(current.last_payment)!==canonical(state.lastPayment)||canonical(current.pause)!==canonical(state.pause);
   if(!changed){
    if(current.pending_plan===pendingPlan)return current;
    return (await tx.query<Sub>('UPDATE billing_subscriptions SET pending_plan=$2 WHERE id=$1 RETURNING *',[current.id,pendingPlan])).rows[0];
   }
   const why=state.status==='past_due'&&(current.status!=='past_due'||current.access)?'payment_failed':
    ['updated','payment_failed'].includes(reason)?this.reasonOf(current,state):reason;
   const r=(await tx.query<Sub>(`UPDATE billing_subscriptions SET status=$2,access=$3,plan=$4,cycle=$5,addons=$6,current_period_end=$7,cancel_at_period_end=$8,last_payment=$9,
    stripe_customer_id=$10,pause=$11,pending_plan=$12,version=version+1,updated_at=now() WHERE id=$1 RETURNING *`,[row.id,state.status,state.access,state.plan,state.cycle,JSON.stringify(state.addons),state.currentPeriodEnd,state.cancelAtPeriodEnd,state.lastPayment?JSON.stringify(state.lastPayment):null,remote.customer,state.pause?JSON.stringify(state.pause):null,pendingPlan])).rows[0];
   if(r.customer_id){
    await this.license(tx,r.customer_id,r.app_id,state.access,state.functions);
    await this.emit(tx,r,why);
   }
   await audit(tx,'stripe','billing.subscription.sync',r.id,{status:r.status,access:r.access,plan:r.plan,cycle:r.cycle,addons:r.addons,version:r.version,reason:why});
   return r;
  });
 }

 /** Stato Stripe tradotto nel modello di Connect: piano, ciclo e addon dai prezzi, funzioni comprate. */
 private async stateOf(appId:string,remote:StripeSubscriptionView){
  const rows=remote.prices.length?await this.db.query(`SELECT p.stripe_price_id,p.code,p.cycle,i.kind,i.functions FROM billing_prices p JOIN billing_items i ON i.app_id=p.app_id AND i.code=p.code
   WHERE p.app_id=$1 AND p.stripe_price_id=ANY($2::text[])`,[appId,remote.prices]):[];
  const plan=rows.find(r=>r.kind==='plan'),addons=rows.filter(r=>r.kind==='addon').map(r=>r.code as string).sort();
  const functions=[...new Set(rows.flatMap(r=>r.functions as string[]))].sort();
  const paid=remote.lastPayment&&remote.lastPayment.status==='paid'&&remote.lastPayment.paidAt?{amount:remote.lastPayment.amount,currency:remote.lastPayment.currency,at:new Date(remote.lastPayment.paidAt*1000).toISOString()}:null;
  // Pausa di Connect (pause_collection): per il prodotto lo stato è «paused» e l'accesso è chiuso, anche se per Stripe resta «active».
  const paused=remote.paused&&ACCESS.has(remote.status),status=paused?'paused':remote.status;
  const left=Number(remote.metadata.paused_remaining_seconds||0),since=Number(remote.metadata.paused_at||0);
  const pause=paused?{since:new Date((since||Math.floor(Date.now()/1000))*1000).toISOString(),remainingDays:Math.ceil(left/86400)}:null;
  return {status,access:ACCESS.has(status)&&!!plan,pause,plan:plan?.code??null,cycle:plan?.cycle??null,addons,functions,
   currentPeriodEnd:remote.currentPeriodEnd?new Date(remote.currentPeriodEnd*1000):null,cancelAtPeriodEnd:remote.cancelAtPeriodEnd,lastPayment:paid};
 }
 private reasonOf(old:Sub,s:{status:string;pause?:unknown;plan:string|null;cycle:string|null;addons:string[];cancelAtPeriodEnd:boolean;access:boolean}){
  if(s.status==='canceled')return 'canceled';
  if(s.status==='paused'&&old.status!=='paused')return 'paused';
  if(old.status==='paused'&&s.access)return 'resumed';
  if(!old.access&&s.access&&old.version>0)return 'reactivated';
  if(s.cancelAtPeriodEnd!==old.cancel_at_period_end)return s.cancelAtPeriodEnd?'cancel_scheduled':'cancel_reverted';
  if(old.version>0&&(old.plan!==s.plan||old.cycle!==s.cycle||JSON.stringify(old.addons)!==JSON.stringify(s.addons)))return 'plan_changed';
  return 'updated';
 }

 private async activate(row:Sub,requestId:string,functions:string[]):Promise<Sub>{
  const actor='billing:'+row.id;let linkedExisting:string|null=null;
  try{
   const [r]=await this.db.query('SELECT o.practice_id,o.email,o.first_name,p.state FROM onboarding_requests o JOIN onboarding_practices p ON p.id=o.practice_id WHERE o.id=$1',[requestId]);
   if(!r)throw new Error('Richiesta di attivazione scomparsa');
   // Pratica già chiusa da un amministratore dopo un intoppo: si collega e basta.
   if(r.state!=='completed'){
   const plan:any={license:{state:'active',expiresAt:null,features:functions.map(key=>({key,purchased:true,enabled:true}))},
    roles:[{localRole:'owner',roleName:'Titolare',permissions:functions}],
    activation:{localTenantId:'tenant-'+r.practice_id,localUserId:'user-'+requestId,localRole:'owner'}};
   // Email già di un account EULAB: dopo un pagamento riuscito l'app si aggiunge a quell'account, senza fermare il cliente.
   // L'azienda è nuova e il titolare è l'unico membro, quindi nessuno ottiene accesso ai dati di altri; la password
   // scelta alla registrazione viene scartata e il titolare entra con la sua di sempre (gli scriviamo per dirglielo).
   const existing=await this.identities.findUserByEmail(r.email);
   if(existing){
    const byUsername=await this.identities.findUserByUsername(r.email);
    if(byUsername&&byUsername.id!==existing.id)throw new Error('Due account diversi per questa email: serve un amministratore');
    plan.identities={[requestId]:existing.id};linkedExisting=r.email;
   }
   await this.onboarding.savePlan(r.practice_id,plan,actor);
   const done:any=await this.onboarding.executePractice(r.practice_id,actor);
   if(done.state!=='completed')throw new Error(done.requests?.find((q:any)=>q.safeError)?.safeError||'Attivazione non completata');
   }
   const [p]=await this.db.query('SELECT target_customer_id,target_installation_id,local_tenant_id FROM onboarding_practices WHERE id=$1',[r.practice_id]);
   if(linkedExisting){
    await this.db.transaction(tx=>audit(tx,actor,'billing.activation.linked_existing',row.id,{requestId,customerId:p.target_customer_id}));
    void this.notifyLinked(linkedExisting,row.app_id).catch(()=>undefined);
   }
   return (await this.db.query<Sub>(`UPDATE billing_subscriptions SET customer_id=$2,installation_id=$3,local_tenant_id=$4,activation_state='done',activation_error=null,updated_at=now() WHERE id=$1 RETURNING *`,
    [row.id,p.target_customer_id,p.target_installation_id,p.local_tenant_id]))[0];
  }catch(error){
   // Il pagamento resta valido: un amministratore chiude la pratica e l'evento parte al passaggio successivo.
   const message=error instanceof HttpException?JSON.stringify(error.getResponse()):error instanceof Error?error.message:'errore';
   const [r]=await this.db.query<Sub>("UPDATE billing_subscriptions SET activation_state='needs_admin',activation_error=$2,updated_at=now() WHERE id=$1 RETURNING *",[row.id,message.slice(0,500)]);
   await this.db.transaction(tx=>audit(tx,actor,'billing.activation.failed',row.id,{requestId,error:message.slice(0,200)}));
   return r;
  }
 }

 /** Avviso al titolare: l'app è nel suo account EULAB e si entra con la password di sempre. Avvisa anche chi non l'ha chiesto. */
 private async notifyLinked(email:string,appId:string){
  if(!process.env.SMTP_HOST)return;
  const [app]=await this.db.query('SELECT name FROM applications WHERE id=$1',[appId]);const name=app?.name||appId;
  await this.mail.send(email,`${name} è nel tuo account EULAB`,`Ciao,\n\n${name} è stato aggiunto al tuo account EULAB dopo il pagamento.\nPer entrare usa «Accedi con EULAB» con l'email e la password che usi già per i prodotti EULAB.\nSe non ricordi la password puoi reimpostarla dalla pagina di accesso.\n\nSe non hai fatto tu questo acquisto, rispondi a questa email.\n\nEULAB Connect`);
 }

 /** Licenza e funzioni comprate seguono l'abbonamento; i ruoli perdono ciò che non è più comprato (§ 5.1). */
 private async license(tx:any,customerId:string,appId:string,access:boolean,functions:string[]){
  // Sospesa dai pagamenti: il titolare può ancora entrare, solo per pagare o riprendere (§ 10). Una sospensione dell'admin non si tocca.
  if(access)await tx.query("INSERT INTO licenses(customer_id,app_id,state,expires_at,suspended_by) VALUES($1,$2,'active',null,null) ON CONFLICT(customer_id,app_id) DO UPDATE SET state='active',expires_at=null,suspended_by=null WHERE licenses.suspended_by IS DISTINCT FROM 'admin'",[customerId,appId]);
  else await tx.query("INSERT INTO licenses(customer_id,app_id,state,expires_at,suspended_by) VALUES($1,$2,'suspended',null,'billing') ON CONFLICT(customer_id,app_id) DO UPDATE SET state='suspended',expires_at=null,suspended_by=CASE WHEN licenses.suspended_by='admin' THEN 'admin' ELSE 'billing' END",[customerId,appId]);
  if(!access)return;
  await tx.query('UPDATE entitlements SET purchased=false,enabled=false WHERE customer_id=$1 AND app_id=$2',[customerId,appId]);
  for(const f of functions)await tx.query('INSERT INTO entitlements(customer_id,app_id,feature_key,purchased,enabled) VALUES($1,$2,$3,true,true) ON CONFLICT(customer_id,app_id,feature_key) DO UPDATE SET purchased=true,enabled=true',[customerId,appId,f]);
  await tx.query(`DELETE FROM role_permissions rp USING roles r, permissions p WHERE rp.role_id=r.id AND r.customer_id=$1 AND r.app_id=$2 AND p.app_id=rp.app_id AND p.key=rp.permission_key
   AND NOT (p.feature_key=ANY($3::text[]))`,[customerId,appId,functions]);
 }

 /** Evento billing.subscription.updated all'indirizzo registrato dalla sorgente (§ 7) e alle connessioni n8n autorizzate. */
 private async emit(tx:any,s:Sub,reason:string){
  // Prima di tutto: n8n lo riceve anche se la sorgente non ha un webhook o l'installazione del cliente non è individuabile.
  await emitN8nBilling(tx,{reason,subscription:this.view(s)});
  let installation=s.installation_id;
  if(!installation){
   const rows=(await tx.query('SELECT i.id FROM source_installation_bindings b JOIN installations i ON i.id=b.installation_id WHERE b.source_id=$1 AND i.customer_id=$2 AND i.app_id=$3',[s.source_id,s.customer_id,s.app_id])).rows;
   if(rows.length!==1)return;installation=rows[0].id;
   await tx.query('UPDATE billing_subscriptions SET installation_id=$2 WHERE id=$1',[s.id,installation]);
  }
  const src=(await tx.query('SELECT billing_webhook_url,billing_webhook_secret_cipher FROM connect_sources WHERE id=$1',[s.source_id])).rows[0];
  if(!src?.billing_webhook_url)return;
  const exists=(await tx.query('SELECT 1 FROM webhook_endpoints WHERE installation_id=$1 AND billing_source_id=$2',[installation,s.source_id])).rows.length;
  if(!exists)await tx.query('INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher,enabled,billing_source_id) VALUES($1,$2,$3,$4,true,$5)',[randomUUID(),installation,src.billing_webhook_url,src.billing_webhook_secret_cipher,s.source_id]);
  const eventId=randomUUID();
  await tx.query('INSERT INTO events(id,installation_id,session_id,kind,payload) VALUES($1,$2,null,$3,$4)',[eventId,installation,'billing.subscription.updated',JSON.stringify({reason,subscription:this.view(s)})]);
  await tx.query('INSERT INTO deliveries(id,event_id,endpoint_id) SELECT gen_random_uuid(),$1,id FROM webhook_endpoints WHERE installation_id=$2 AND enabled=true AND billing_source_id IS NOT NULL',[eventId,installation]);
 }

 /** L'oggetto abbonamento del contratto (§ 6). */
 view(s:Sub){
  return {appId:s.app_id,localTenantId:s.local_tenant_id,customerId:s.customer_id,version:s.version,source:'stripe',plan:s.plan,cycle:s.cycle,addons:s.addons,
   status:s.status,access:s.access,currentPeriodEnd:s.current_period_end?new Date(s.current_period_end).toISOString():null,cancelAtPeriodEnd:s.cancel_at_period_end,pause:s.pause||null,bundle:null,lastPayment:s.last_payment||null};
 }

 async byId(appId:string,id:string){
  const [s]=await this.db.query<Sub>('SELECT * FROM billing_subscriptions WHERE app_id=$1 AND id::text=$2',[appId,id]);
  if(!s)throw fail(404,'no_subscription','Abbonamento sconosciuto');return s;
 }
 /** Per l'admin: abbonamenti di un'app, con le attivazioni che aspettano un amministratore. */
 async list(appId:string){
  return this.db.query(`SELECT s.id,s.customer_id AS "customerId",c.name AS "customerName",s.local_tenant_id AS "localTenantId",s.status,s.access,s.plan,s.cycle,s.addons,
   s.current_period_end AS "currentPeriodEnd",s.cancel_at_period_end AS "cancelAtPeriodEnd",s.version,s.activation_state AS "activationState",s.activation_error AS "activationError",s.updated_at AS "updatedAt"
   FROM billing_subscriptions s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.app_id=$1 ORDER BY s.updated_at DESC LIMIT 500`,[appId]);
 }
}
