import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';

const origin='https://menu.example';
const functions=[{key:'menu.edit',name:'Modifica menu'},{key:'promo.own',name:'Promozioni proprie'},{key:'design.pro',name:'Design Pro'}];
const billing={currency:'eur',taxBehavior:'inclusive',
 plans:[{key:'base',name:'Base',functions:['menu.edit'],prices:{month:2900,year:31320}},{key:'pro',name:'Pro',functions:['menu.edit','promo.own'],prices:{month:4900,year:52920}}],
 addons:[{key:'design-pro',name:'Design Pro',functions:['design.pro'],prices:{month:1499,year:16189}}]};

/** Finto Stripe con catalogo, pagamenti e abbonamenti; il webhook è firmato con la parola «ok». */
function fakeStripe(){
 const prices:any[]=[],sessions=new Map<string,any>(),subs=new Map<string,any>();let n=0;
 return {mode:'test' as const,prices,sessions,subs,
  async upsertProduct(p:any){return p.id;},
  async priceByLookupKey(k:string){const p=prices.find(x=>x.lookupKey===k&&x.active);return p?{id:p.id,unitAmount:p.unitAmount,currency:p.currency,interval:p.interval,taxBehavior:p.taxBehavior,product:p.product}:null;},
  async createPrice(p:any){const id='price_'+p.lookupKey;prices.push({...p,id,active:true});return id;},
  async archivePrice(id:string){prices.find(x=>x.id===id).active=false;},
  async createCheckout(c:any){const id='cs_'+(++n);sessions.set(id,{...c,id,status:'open'});return {id,url:'https://checkout.stripe.test/'+id,expiresAt:Math.floor(Date.now()/1000)+3600};},
  async retrieveCheckout(id:string){const s=sessions.get(id);return {id,status:s.status,paymentStatus:s.status==='complete'?'paid':'unpaid',subscription:s.subscription||null,customer:'cus_1',metadata:s.metadata};},
  async retrieveSubscription(id:string){const s=structuredClone(subs.get(id));return {...s,items:s.prices.map((p:string)=>({id:'si_'+p,price:p}))};},
  changes:[] as any[],
  async changeSubscription(id:string,remove:string[],add:string[],key:string){const s=subs.get(id);(this as any).changes.push({remove,add,key});s.prices=s.prices.filter((p:string)=>!remove.includes('si_'+p)).concat(add);return {pending:false,actionUrl:null};},
  pauses:[] as any[],
  async pauseSubscription(id:string,metadata:any,key:string){const s=subs.get(id);s.paused=true;s.metadata={...s.metadata,...metadata};(this as any).pauses.push({id,key,metadata});},
  async resumeSubscription(id:string,trialEnd:number|null,key:string){const s=subs.get(id);s.paused=false;s.metadata={...s.metadata,paused_at:'',paused_remaining_seconds:''};
   if(trialEnd){s.status='trialing';s.currentPeriodEnd=trialEnd;}else s.currentPeriodEnd=Math.floor(Date.now()/1000)+30*86400;(this as any).pauses.push({id,key,trialEnd,resumed:true});},
  async portal(customer:string,returnUrl:string){return 'https://billing.stripe.test/'+customer+'?return='+encodeURIComponent(returnUrl);},
  verifyEvent(raw:Buffer,signature:string){if(signature!=='ok')throw new Error('firma');const e=JSON.parse(raw.toString());return {id:e.id,type:e.type,object:e.data.object};},
  /** Il cliente paga: Stripe crea l'abbonamento con i prezzi del pagamento. */
  pay(sessionId:string,status='active'){const s=sessions.get(sessionId);const sub='sub_'+sessionId;s.status='complete';s.subscription=sub;
   subs.set(sub,{id:sub,customer:'cus_1',status,cancelAtPeriodEnd:false,currentPeriodEnd:1800000000,prices:s.prices,metadata:s.metadata,lastPayment:{amount:6399,currency:'eur',status:'paid',paidAt:1797000000}});return sub;}};
}

function identityProvider(h:any){
 const users=new Map<string,any>();
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  if(path.startsWith('/users?')){const q=new URLSearchParams(path.split('?')[1]),email=q.get('email'),username=q.get('username');
   return {body:[...users.values()].filter((u:any)=>(email!==null&&u.email===email)||(username!==null&&u.username===username))};}
  if(path==='/users'&&method==='POST'){const user={...body,id:randomUUID()};users.set(user.id,user);return {body:null,location:'https://sso.test/users/'+user.id};}
  if(path.endsWith('/role-mappings/realm/composite'))return {body:[]};
  if(path.endsWith('/logout')&&method==='POST')return {body:null};
  if(path.startsWith('/users/'))return {body:users.get(decodeURIComponent(path.split('/')[2]))};
  throw new Error('Percorso identità non previsto: '+path);
 });
 return users;
}

async function setup(h:any){
 const stripe=fakeStripe();h.setStripe(stripe);const users=identityProvider(h);
 const owner=(await h.request('/v1/customers','POST',{name:'EULAB'})).body;
 await h.request('/v1/application-connections','POST',{id:'menu-ai',name:'Menu AI',customerId:owner.id,domain:origin,integration:'web'});
 h.setCatalogReader(async()=>({...defineFunctions({appId:'menu-ai',version:1,functions}),schemaVersion:2,billing:structuredClone(billing)}));
 assert.equal((await h.request('/v1/applications/menu-ai/catalog-sync','POST')).body.billing.published,true);
 const src=(await h.request('/v1/connect-sources','POST',{id:'menu-ai-prod',appId:'menu-ai',name:'Menu AI',environment:'production',origins:[origin],
  catalogUrl:origin+'/.well-known/eulab-connect.json',oidcCallbacks:[origin+'/api/auth/callback'],deploymentIdentity:'menu-ai-vercel'})).body;
 const headers={Authorization:'Bearer '+src.secret,'X-Connect-Source':src.id,'Content-Type':'application/json'};
 const call=(path:string,method:string,body?:any,extra:any={})=>h.injectRequest(path,method,body,{...headers,...extra});
 const stripeEvent=(id:string,type:string,object:any)=>h.injectRequest('/v1/billing/stripe/webhook','POST',{id,type,data:{object}},{'Content-Type':'application/json','Stripe-Signature':'ok'});
 return {stripe,users,src,call,stripeEvent};
}

const events=(h:any)=>h.store.query("SELECT e.payload,(SELECT count(*)::int FROM deliveries d WHERE d.event_id=e.id) AS deliveries FROM events e WHERE kind='billing.subscription.updated' ORDER BY created_at,(payload->'subscription'->>'version')::int");

const databaseUrl=process.env.BILLING_TEST_DATABASE_URL;
test('PostgreSQL: due istanze non registrano due volte il rinnovo non pagato', {skip:!databaseUrl,timeout:15_000},async()=>{
 const {BillingService}=await import('../dist/server/apps/api/src/billing.service.js');
 const h=await harness({databaseUrl});try{
  const {stripe,src,call,stripeEvent}=await setup(h);
  assert.equal((await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true})).status,200);
  assert.equal((await call('/v1/billing/webhook','PUT',{url:origin+'/api/connect/events'})).status,200);
  const signup=await call('/v1/app-onboarding/requests','POST',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Bar Replay',
   applicant:{email:'owner@replay.test',firstName:'Ari',lastName:'Replay'},initialPassword:'Replay-Password-42!'},{'Idempotency-Key':'signup-replay'});
  assert.equal(signup.status,201);
  assert.equal((await call('/v1/billing/checkout','POST',{activationRequestId:signup.body.requestId,plan:'pro',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-replay'})).status,201);
  const sub=stripe.pay([...stripe.sessions.values()][0].id);
  assert.equal((await stripeEvent('evt_start','checkout.session.completed',{mode:'subscription',subscription:sub})).status,200);
  // Riproduce un past_due registrato quando la regola precedente lasciava attivo l'accesso.
  await h.store.query("UPDATE billing_subscriptions SET status='past_due' WHERE stripe_subscription_id=$1",[sub]);
  stripe.subs.get(sub).status='past_due';
  const payload=Buffer.from(JSON.stringify({id:'evt_renewal',type:'invoice.payment_failed',data:{object:{subscription:sub}}}));
  const deferred=Promise.withResolvers<void>();let arrivals=0;
  const store={...h.store,transaction:async (fn:any)=>{
   if(++arrivals<=2){if(arrivals===2)deferred.resolve();await deferred.promise;}
   return h.store.transaction(fn);
  }};
  const instance=()=>new BillingService(store as any,stripe as any,{} as any,{} as any,{} as any);
  const results=await Promise.all([instance().webhook(payload,'ok'),instance().webhook(payload,'ok')]);
  assert.equal(arrivals>=2,true,'entrambe le istanze raggiungono il tentativo concorrente');
  assert.ok(results.every(r=>r.received));
  assert.deepEqual((await events(h)).map((e:any)=>[e.payload.reason,e.payload.subscription.version,e.deliveries]),[['checkout_completed',1,1],['payment_failed',2,1]]);
  assert.deepEqual(await h.store.query('SELECT state,suspended_by FROM licenses WHERE customer_id=(SELECT customer_id FROM billing_subscriptions WHERE stripe_subscription_id=$1)',[sub]),[{state:'suspended',suspended_by:'billing'}]);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='billing.subscription.sync' AND detail->>'reason'='payment_failed'"))[0].n,1);
  assert.equal((await stripeEvent('evt_renewal','invoice.payment_failed',{subscription:sub})).body.duplicate,true);
 }finally{await h.close();}
});

test('Pagamento: registrazione, pagamento, attivazione automatica con la stessa password, evento al prodotto',async()=>{
 const h=await harness();try{
  const {stripe,users,src,call,stripeEvent}=await setup(h);
  const hook=await call('/v1/billing/webhook','PUT',{url:origin+'/api/connect/events'});
  assert.equal(hook.status,200,JSON.stringify(hook.body));assert.equal(typeof hook.body.secret,'string');
  assert.equal((await call('/v1/billing/webhook','PUT',{url:'https://evil.example/x'})).status,400);
  // registrazione: la password va a Connect, cifrata, nella richiesta di attivazione
  const signup=await call('/v1/app-onboarding/requests','POST',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Trattoria Sole',
   applicant:{email:'titolare@sole.test',firstName:'Anna',lastName:'Sole'},initialPassword:'Sole-Password-42!'},{'Idempotency-Key':'signup-1'});
  assert.equal(signup.status,201,JSON.stringify(signup.body));
  const body={activationRequestId:signup.body.requestId,plan:'pro',cycle:'month',addons:['design-pro'],successUrl:origin+'/pagamento/esito?checkout={CHECKOUT_ID}',cancelUrl:origin+'/pagamento'};
  // vendita online spenta: niente pagamento
  assert.equal((await call('/v1/billing/checkout','POST',body,{'Idempotency-Key':'pay-1'})).body.code,'billing_disabled');
  await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
  assert.equal((await call('/v1/billing/checkout','POST',{...body,plan:'gold'},{'Idempotency-Key':'pay-0'})).body.code,'unknown_plan');
  assert.equal((await call('/v1/billing/checkout','POST',{...body,addons:['nulla']},{'Idempotency-Key':'pay-00'})).body.code,'unknown_addon');
  assert.equal((await call('/v1/billing/checkout','POST',body)).status,400);
  const co=await call('/v1/billing/checkout','POST',body,{'Idempotency-Key':'pay-1'});
  assert.equal(co.status,201,JSON.stringify(co.body));assert.match(co.body.checkoutId,/^co_/);assert.match(co.body.url,/^https:\/\/checkout\.stripe\.test\//);
  assert.equal((await call('/v1/billing/checkout','POST',body,{'Idempotency-Key':'pay-1'})).body.checkoutId,co.body.checkoutId);
  assert.equal((await call('/v1/billing/checkout','POST',{...body,cycle:'year'},{'Idempotency-Key':'pay-1'})).body.code,'idempotency_conflict');
  const session=[...stripe.sessions.values()][0];
  assert.deepEqual(session.prices,['price_menu-ai.pro.month','price_menu-ai.design-pro.month']);assert.equal(session.customerEmail,'titolare@sole.test');
  assert.equal(session.successUrl,origin+'/pagamento/esito?checkout='+co.body.checkoutId);
  // prima di pagare: confirm dice non pagato
  assert.deepEqual((await call('/v1/billing/checkout/confirm','POST',{checkoutId:co.body.checkoutId})).body,{paid:false,subscription:null});
  // pagato: Stripe avvisa Connect
  const sub=stripe.pay(session.id);
  assert.equal((await h.injectRequest('/v1/billing/stripe/webhook','POST',{id:'evt_x',type:'x',data:{object:{}}},{'Content-Type':'application/json','Stripe-Signature':'falsa'})).status,400);
  const r=await stripeEvent('evt_1','checkout.session.completed',{mode:'subscription',subscription:sub});
  assert.equal(r.status,200,JSON.stringify(r.body));
  const [row]=await h.store.query('SELECT * FROM billing_subscriptions');
  assert.equal(row.activation_state,'done',row.activation_error);assert.ok(row.customer_id);assert.equal(row.access,true);assert.equal(row.version,1);
  // azienda, titolare con la password della registrazione, licenza con le funzioni di Pro + Design Pro
  const [cust]=await h.store.query('SELECT name FROM customers WHERE id=$1',[row.customer_id]);assert.equal(cust.name,'Trattoria Sole');
  const owner=[...users.values()].find((u:any)=>u.email==='titolare@sole.test');assert.equal(owner.credentials[0].value,'Sole-Password-42!');
  assert.equal((await h.store.query('SELECT state FROM licenses WHERE customer_id=$1',[row.customer_id]))[0].state,'active');
  const bought=async()=>(await h.store.query("SELECT feature_key FROM entitlements WHERE customer_id=$1 AND app_id='menu-ai' AND purchased ORDER BY feature_key",[row.customer_id])).map((e:any)=>e.feature_key);
  assert.deepEqual(await bought(),['design.pro','menu.edit','promo.own']);
  // evento al prodotto, con l'oggetto del contratto
  let ev=await events(h);assert.equal(ev.length,1);assert.equal(ev[0].deliveries,1);
  const s1=ev[0].payload.subscription;assert.equal(ev[0].payload.reason,'checkout_completed');
  assert.deepEqual({...s1,customerId:undefined,currentPeriodEnd:undefined},{appId:'menu-ai',localTenantId:row.local_tenant_id,customerId:undefined,version:1,source:'stripe',plan:'pro',cycle:'month',
   addons:['design-pro'],status:'active',access:true,currentPeriodEnd:undefined,cancelAtPeriodEnd:false,pause:null,bundle:null,lastPayment:{amount:6399,currency:'eur',at:new Date(1797000000*1000).toISOString()}});
  assert.equal((await h.store.query('SELECT url FROM webhook_endpoints WHERE billing_source_id=$1',[src.id]))[0].url,origin+'/api/connect/events');
  // stesso evento due volte, o il ritorno dalla pagina di pagamento: nessun doppione
  assert.equal((await stripeEvent('evt_1','checkout.session.completed',{mode:'subscription',subscription:sub})).body.duplicate,true);
  const back=(await call('/v1/billing/checkout/confirm','POST',{checkoutId:co.body.checkoutId})).body;assert.equal(back.paid,true);assert.equal(back.subscription.version,1);
  assert.equal((await stripeEvent('evt_2','customer.subscription.created',{id:sub})).status,200);
  assert.equal((await events(h)).length,1);
  // lettura di riallineamento
  const tenant=row.local_tenant_id;
  assert.equal((await call('/v1/billing/subscription?localTenantId='+tenant,'GET')).body.plan,'pro');
  assert.equal((await call('/v1/billing/subscription?localTenantId=altro','GET')).status,404);
  // cambio dal prodotto: Pro + Design Pro mensile -> Pro mensile senza addon; stessa chiave = stessa risposta
  const change={localTenantId:tenant,plan:'pro',cycle:'month',addons:[]};
  const ch=await call('/v1/billing/change','POST',change,{'Idempotency-Key':'chg-1'});
  assert.equal(ch.status,200,JSON.stringify(ch.body));assert.deepEqual(ch.body.addons,[]);assert.equal(ch.body.version,2);
  assert.deepEqual(stripe.changes[0],{remove:['si_price_menu-ai.design-pro.month'],add:[],key:'change:'+src.id+':chg-1'});
  assert.deepEqual(await bought(),['menu.edit','promo.own']);
  assert.equal((await call('/v1/billing/change','POST',change,{'Idempotency-Key':'chg-1'})).body.version,2);assert.equal(stripe.changes.length,1);
  assert.equal((await call('/v1/billing/change','POST',{...change,plan:'base'},{'Idempotency-Key':'chg-1'})).body.code,'idempotency_conflict');
  assert.equal((await call('/v1/billing/change','POST',{...change,plan:'gold'},{'Idempotency-Key':'chg-2'})).body.code,'unknown_plan');
  // stessa situazione: nessuna chiamata a Stripe
  await call('/v1/billing/change','POST',change,{'Idempotency-Key':'chg-3'});assert.equal(stripe.changes.length,1);
  // passaggio all'annuale: tutte le voci cambiano insieme
  await call('/v1/billing/change','POST',{...change,cycle:'year',addons:['design-pro']},{'Idempotency-Key':'chg-4'});
  assert.deepEqual(stripe.changes[1].remove,['si_price_menu-ai.pro.month']);assert.deepEqual(stripe.changes[1].add,['price_menu-ai.pro.year','price_menu-ai.design-pro.year']);
  await call('/v1/billing/change','POST',{...change,cycle:'month',addons:['design-pro']},{'Idempotency-Key':'chg-5'});
  // portale Stripe del cliente
  const portal=await call('/v1/billing/portal','POST',{localTenantId:tenant,returnUrl:origin+'/app/impostazioni'});
  assert.equal(portal.status,200,JSON.stringify(portal.body));assert.match(portal.body.url,/^https:\/\/billing\.stripe\.test\/cus_1/);
  assert.equal((await call('/v1/billing/portal','POST',{localTenantId:tenant,returnUrl:'https://evil.example/'})).status,400);
  const v0=(await call('/v1/billing/subscription?localTenantId='+tenant,'GET')).body.version;
  // Primo rinnovo non pagato: sospensione immediata; il cliente recupera il pagamento dal portale, non da un nuovo checkout.
  stripe.subs.get(sub).status='past_due';
  assert.equal((await stripeEvent('evt_3','invoice.payment_failed',{subscription:sub})).status,200);
  ev=await events(h);assert.equal(ev.at(-1).payload.reason,'payment_failed');assert.equal(ev.at(-1).payload.subscription.access,false);assert.equal(ev.at(-1).payload.subscription.version,v0+1);
  assert.equal((await h.store.query('SELECT state FROM licenses WHERE customer_id=$1',[row.customer_id]))[0].state,'suspended');
  assert.equal((await call('/v1/billing/checkout','POST',{localTenantId:tenant,plan:'pro',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'duplicate-past-due'})).body.code,'already_subscribed');
  assert.equal((await call('/v1/billing/portal','POST',{localTenantId:tenant,returnUrl:origin+'/app/impostazioni'})).status,200);
  // passaggio a Base senza Design Pro: le funzioni tolte escono anche dai ruoli
  const role=(await h.store.query("SELECT id FROM roles WHERE customer_id=$1 AND app_id='menu-ai'",[row.customer_id]))[0].id;
  assert.ok((await h.store.query("SELECT 1 FROM role_permissions WHERE role_id=$1 AND permission_key='promo.own'",[role])).length);
  stripe.subs.get(sub).status='active';
  await stripeEvent('evt_3_recovered','invoice.paid',{subscription:sub});
  stripe.subs.get(sub).prices=['price_menu-ai.base.month'];
  await stripeEvent('evt_4','customer.subscription.updated',{id:sub});
  ev=await events(h);assert.equal(ev.at(-1).payload.reason,'plan_changed');assert.equal(ev.at(-1).payload.subscription.plan,'base');assert.deepEqual(ev.at(-1).payload.subscription.addons,[]);
  assert.deepEqual(await bought(),['menu.edit']);
  assert.equal((await h.store.query("SELECT 1 FROM role_permissions WHERE role_id=$1 AND permission_key='promo.own'",[role])).length,0);
  // disdetta: accesso chiuso, licenza sospesa
  stripe.subs.get(sub).status='canceled';
  await stripeEvent('evt_5','customer.subscription.deleted',{id:sub});
  ev=await events(h);assert.equal(ev.at(-1).payload.reason,'canceled');assert.equal(ev.at(-1).payload.subscription.access,false);
  assert.equal((await h.store.query('SELECT state FROM licenses WHERE customer_id=$1',[row.customer_id]))[0].state,'suspended');
  // dopo la disdetta può ripartire, con il suo localTenantId e lo stesso cliente Stripe
  const again=await call('/v1/billing/checkout','POST',{localTenantId:tenant,plan:'base',cycle:'year',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-2'});
  assert.equal(again.status,201,JSON.stringify(again.body));assert.equal([...stripe.sessions.values()].at(-1).stripeCustomer,'cus_1');
  // abbonamento attivo: un secondo pagamento è rifiutato
  stripe.pay([...stripe.sessions.values()].at(-1).id);
  await stripeEvent('evt_6','checkout.session.completed',{mode:'subscription',subscription:'sub_'+[...stripe.sessions.values()].at(-1).id});
  assert.equal((await h.store.query('SELECT state FROM licenses WHERE customer_id=$1',[row.customer_id]))[0].state,'active');
  assert.equal((await call('/v1/billing/checkout','POST',{localTenantId:tenant,plan:'pro',cycle:'year',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-3'})).body.code,'already_subscribed');
  // admin: elenco abbonamenti
  const list=(await h.request('/v1/applications/menu-ai/billing/subscriptions')).body;assert.equal(list.length,2);assert.equal(list[0].customerName,'Trattoria Sole');
  // senza credenziali di sorgente: niente
  assert.equal((await h.injectRequest('/v1/billing/subscription?localTenantId='+tenant,'GET')).status,401);
 }finally{await h.close();}
});

test('Pagamento: email già di un account EULAB, l’app si aggiunge a quell’account senza fermare il cliente',async()=>{
 const h=await harness();try{
  const {stripe,users,src,call,stripeEvent}=await setup(h);
  await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
  await call('/v1/billing/webhook','PUT',{url:origin+'/api/connect/events'});
  users.set('x',{id:'x',username:'cliente@alora.test',email:'cliente@alora.test',enabled:true,attributes:{},credentials:[{value:'Password-Di-Sempre-1!'}]});
  const signup=await call('/v1/app-onboarding/requests','POST',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Pizzeria Luna',
   applicant:{email:'cliente@alora.test',firstName:'Luca',lastName:'Luna'},initialPassword:'Nuova-Password-42!'},{'Idempotency-Key':'signup-2'});
  assert.equal(signup.status,201,JSON.stringify(signup.body));
  await call('/v1/billing/checkout','POST',{activationRequestId:signup.body.requestId,plan:'base',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-9'});
  const sub=stripe.pay([...stripe.sessions.values()][0].id);
  assert.equal((await stripeEvent('evt_1','checkout.session.completed',{mode:'subscription',subscription:sub})).status,200);
  const [row]=await h.store.query('SELECT * FROM billing_subscriptions');
  assert.equal(row.activation_state,'done',row.activation_error);assert.equal(row.access,true);
  // nessun nuovo account, la password di sempre non cambia, la password della registrazione è distrutta
  assert.equal(users.size,1);assert.equal(users.get('x').credentials[0].value,'Password-Di-Sempre-1!');
  assert.equal((await h.store.query('SELECT password_cipher FROM onboarding_requests WHERE id=$1',[signup.body.requestId]))[0].password_cipher,null);
  // l'account esistente è titolare della nuova azienda Menu AI
  assert.ok((await h.store.query('SELECT 1 FROM memberships WHERE subject=$1 AND customer_id=$2',['x',row.customer_id])).length);
  assert.equal((await h.store.query("SELECT subject FROM app_local_users WHERE local_tenant_id=$1",[row.local_tenant_id]))[0].subject,'x');
  assert.ok((await h.store.query("SELECT 1 FROM audit WHERE action='billing.activation.linked_existing'")).length);
  const ev=await events(h);assert.equal(ev.length,1);assert.equal(ev[0].payload.subscription.plan,'base');assert.equal(ev[0].deliveries,1);
 }finally{await h.close();}
});

test('Pagamento: due account diversi per la stessa email, serve un amministratore e «riprova» chiude',async()=>{
 const h=await harness();try{
  const {stripe,users,src,call,stripeEvent}=await setup(h);
  await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
  await call('/v1/billing/webhook','PUT',{url:origin+'/api/connect/events'});
  users.set('a',{id:'a',username:'admin-vecchio',email:'doppio@sole.test',enabled:true,attributes:{}});
  users.set('b',{id:'b',username:'doppio@sole.test',email:'altro@sole.test',enabled:true,attributes:{}});
  const signup=await call('/v1/app-onboarding/requests','POST',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Doppio',
   applicant:{email:'doppio@sole.test',firstName:'D',lastName:'S'},initialPassword:'Doppio-Password-42!'},{'Idempotency-Key':'signup-3'});
  await call('/v1/billing/checkout','POST',{activationRequestId:signup.body.requestId,plan:'base',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-8'});
  const sub=stripe.pay([...stripe.sessions.values()][0].id);
  assert.equal((await stripeEvent('evt_1','checkout.session.completed',{mode:'subscription',subscription:sub})).status,200);
  const [row]=await h.store.query('SELECT * FROM billing_subscriptions');
  assert.equal(row.activation_state,'needs_admin');assert.equal(row.customer_id,null);assert.equal((await events(h)).length,0);
  // l'amministratore sceglie l'account giusto, chiude la pratica, «riprova» collega e manda l'evento
  users.delete('b');
  const resync=await h.request('/v1/applications/menu-ai/billing/subscriptions/'+row.id+'/sync','POST');
  assert.equal(resync.status,201,JSON.stringify(resync.body));assert.equal(resync.body.activationState,'done');
  const ev=await events(h);assert.equal(ev.length,1);assert.equal(ev[0].deliveries,1);
 }finally{await h.close();}
});

test('Kit @eulab/connect: catalogo di vendita, client dei pagamenti ed evento firmato',async()=>{
 const {defineBilling,ConnectBilling,ConnectBillingError,parseBillingEvent}=await import('../packages/sdk/src/billing.js');
 const {signature}=await import('../apps/api/src/security.js');
 const matrix=defineBilling({appId:'menu-ai',version:1,functions,billing:structuredClone(billing) as any});
 assert.equal(matrix.schemaVersion,2);assert.deepEqual(matrix.billing.plans.map(p=>p.key),['base','pro']);
 assert.throws(()=>defineBilling({appId:'menu-ai',version:1,functions,billing:{...billing,plans:[{key:'x',name:'X',functions:['fantasma'],prices:{month:1}}]} as any}),ConnectBillingError);
 const h=await harness();try{
  const {stripe,src}=await setup(h);await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
  const client=new ConnectBilling({apiUrl:await h.listen(),sourceId:src.id,secret:src.secret});
  const hook=await client.registerWebhook(origin+'/api/connect/events');assert.equal(typeof hook.secret,'string');
  assert.equal(await client.subscription('nessuno'),null);
  await assert.rejects(client.checkout({localTenantId:'nessuno',plan:'pro',cycle:'month',successUrl:origin+'/ok',cancelUrl:origin+'/no'},'k1'),(e:any)=>e instanceof ConnectBillingError&&e.status===404);
  await assert.rejects(new ConnectBilling({apiUrl:await h.listen(),sourceId:src.id,secret:'sbagliato'}).subscription('x'),(e:any)=>e.status===401);
  assert.ok(stripe);
  // evento firmato come lo firma il runner di Connect
  const body=JSON.stringify({id:'e1',kind:'billing.subscription.updated',createdAt:new Date().toISOString(),installationId:'i',sessionId:null,payload:{reason:'renewed',subscription:{appId:'menu-ai',localTenantId:'t',customerId:'c',version:3,source:'stripe',plan:'pro',cycle:'month',addons:[],status:'active',access:true,currentPeriodEnd:null,cancelAtPeriodEnd:false,bundle:null,lastPayment:null}}});
  const ts=String(Math.floor(Date.now()/1000)),headers={'x-eulab-event-id':'e1','x-eulab-timestamp':ts,'x-eulab-signature':signature(hook.secret,ts,body)};
  assert.equal(parseBillingEvent(hook.secret,body,headers)?.payload.subscription.version,3);
  assert.equal(parseBillingEvent(hook.secret,body+' ',headers),null);
  assert.equal(parseBillingEvent('altro',body,headers),null);
  assert.equal(parseBillingEvent(hook.secret,body,new Headers(headers))?.id,'e1');
 }finally{await h.close();}
});

test('Pausa e accesso solo per pagare: servizio spento, giorni conservati e restituiti; il titolare entra solo per pagare',async()=>{
 const {Authorization}=await import('../apps/api/src/authorization.js');
 const h=await harness();try{
  const {stripe,src,call,stripeEvent}=await setup(h);
  await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
  await call('/v1/billing/webhook','PUT',{url:origin+'/api/connect/events'});
  const signup=await call('/v1/app-onboarding/requests','POST',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Bar Pausa',
   applicant:{email:'titolare@pausa.test',firstName:'Paola',lastName:'Pausa'},initialPassword:'Pausa-Password-42!'},{'Idempotency-Key':'signup-p'});
  await call('/v1/billing/checkout','POST',{activationRequestId:signup.body.requestId,plan:'pro',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-p'});
  const sub=stripe.pay([...stripe.sessions.values()][0].id);
  const end=Math.floor(Date.now()/1000)+20*86400;stripe.subs.get(sub).currentPeriodEnd=end;
  assert.equal((await stripeEvent('evt_p1','checkout.session.completed',{mode:'subscription',subscription:sub})).status,200);
  const [row]=await h.store.query('SELECT * FROM billing_subscriptions');const tenant=row.local_tenant_id;
  const login=()=>h.injectRequest('/v1/app-onboarding/login-context','POST',{schemaVersion:1,sourceId:src.id,appId:'menu-ai',email:'titolare@pausa.test'},{'Content-Type':'application/json',Authorization:'Bearer '+src.secret,'X-Connect-Source':src.id});
  const before=await login();assert.equal(before.status,201,JSON.stringify(before.body));assert.ok(before.body.context.user.permissions.length>0);
  const subject=before.body.context.user.subject,installationId=before.body.context.binding.installationId;
  const policy=new Authorization({query:(q:string,v:any[])=>h.store.query(q,v)} as any);
  const access=()=>policy.access({subject,installationId,admin:false} as any,installationId);
  // in pausa: chiave obbligatoria; poi stato «paused», accesso chiuso, giorni da parte, licenza sospesa dai pagamenti
  assert.equal((await call('/v1/billing/pause','POST',{localTenantId:tenant})).status,400);
  const p=await call('/v1/billing/pause','POST',{localTenantId:tenant},{'Idempotency-Key':'pause-1'});
  assert.equal(p.status,200,JSON.stringify(p.body));
  assert.equal(p.body.status,'paused');assert.equal(p.body.access,false);assert.equal(p.body.pause.remainingDays,20);
  assert.equal((await call('/v1/billing/pause','POST',{localTenantId:tenant},{'Idempotency-Key':'pause-1'})).body.version,p.body.version);
  assert.equal(stripe.pauses.length,1);assert.equal(stripe.pauses[0].metadata.paused_remaining_seconds,String(end-Number(stripe.pauses[0].metadata.paused_at)));
  let ev=await events(h);assert.equal(ev.at(-1).payload.reason,'paused');assert.equal(ev.at(-1).payload.subscription.pause.remainingDays,20);
  const lic=async()=>(await h.store.query('SELECT state,suspended_by FROM licenses WHERE customer_id=$1',[row.customer_id]))[0];
  assert.deepEqual(await lic(),{state:'suspended',suspended_by:'billing'});
  // il titolare entra lo stesso, ma senza funzioni: solo per pagare o riprendere
  const only=await login();assert.equal(only.status,201,JSON.stringify(only.body));assert.deepEqual(only.body.context.user.permissions,[]);
  let a=await access();assert.equal(a.canLogin,true);assert.equal(a.reason,'billing_only');assert.deepEqual(a.functions,[]);
  assert.equal((await policy.check({subject,installationId,admin:false} as any,installationId,'menu.edit')).allowed,false);
  // due pause di fila o un cambio piano in pausa: no
  assert.equal((await call('/v1/billing/change','POST',{localTenantId:tenant,plan:'base',cycle:'month',addons:[]},{'Idempotency-Key':'chg-p'})).body.code,'no_subscription');
  assert.equal((await call('/v1/billing/checkout','POST',{localTenantId:tenant,plan:'pro',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-p2'})).body.code,'subscription_paused','in pausa si riprende, non si apre un secondo abbonamento');
  // ripresa: i 20 giorni tornano senza addebito (trial fino alla nuova scadenza), accesso e funzioni di nuovo aperti
  const r=await call('/v1/billing/resume','POST',{localTenantId:tenant},{'Idempotency-Key':'resume-1'});
  assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.access,true);assert.equal(r.body.status,'trialing');assert.equal(r.body.pause,null);
  const back=stripe.pauses.at(-1);assert.equal(back.resumed,true);assert.ok(Math.abs(back.trialEnd-(Math.floor(Date.now()/1000)+20*86400))<120,'giorni restituiti');
  ev=await events(h);assert.equal(ev.at(-1).payload.reason,'resumed');
  assert.deepEqual(await lic(),{state:'active',suspended_by:null});
  assert.ok((await login()).body.context.user.permissions.length>0);
  assert.equal((await call('/v1/billing/resume','POST',{localTenantId:tenant},{'Idempotency-Key':'resume-2'})).body.code,'not_paused');
  // con un rinnovo da pagare o una disdetta in corso la pausa non si può
  stripe.subs.get(sub).status='past_due';await stripeEvent('evt_p2','customer.subscription.updated',{id:sub});
  assert.equal((await access()).reason,'billing_only');
  assert.equal((await policy.check({subject,installationId,admin:false} as any,installationId,'menu.edit')).allowed,false);
  assert.equal((await events(h)).at(-1).payload.reason,'payment_failed');
  await h.store.query("UPDATE app_local_users SET role='manager' WHERE subject=$1",[subject]);
  assert.equal((await access()).canLogin,false,'una sessione già aperta di un membro non autorizza altre operazioni');
  await h.store.query("UPDATE app_local_users SET role='owner' WHERE subject=$1",[subject]);
  assert.equal((await call('/v1/billing/pause','POST',{localTenantId:tenant},{'Idempotency-Key':'pause-2'})).body.code,'not_pausable');
  Object.assign(stripe.subs.get(sub),{status:'active'});await stripeEvent('evt_p_recovered','invoice.paid',{subscription:sub});
  assert.equal((await policy.check({subject,installationId,admin:false} as any,installationId,'menu.edit')).allowed,true);
  await stripeEvent('evt_p_late_failure','invoice.payment_failed',{subscription:sub});
  assert.equal((await access()).functions.some(f=>f.key==='menu.edit'),true,'un vecchio evento di errore non riapre la sospensione');
  Object.assign(stripe.subs.get(sub),{cancelAtPeriodEnd:true});await stripeEvent('evt_p3','customer.subscription.updated',{id:sub});
  assert.equal((await access()).functions.some(f=>f.key==='menu.edit'),true,'disdetta programmata non chiude il periodo già pagato');
  assert.equal((await call('/v1/billing/pause','POST',{localTenantId:tenant},{'Idempotency-Key':'pause-3'})).body.code,'not_pausable');
  // disdetto: il titolare entra solo per pagare; una persona della squadra no
  stripe.subs.get(sub).status='canceled';await stripeEvent('evt_p4','customer.subscription.deleted',{id:sub});
  assert.equal((await login()).status,201);
  await h.store.query("UPDATE app_local_users SET role='manager' WHERE subject=$1",[subject]);
  assert.equal((await login()).status,403);a=await access();assert.equal(a.canLogin,false);
  await h.store.query("UPDATE app_local_users SET role='owner' WHERE subject=$1",[subject]);
  // sospeso da un amministratore: nessuno entra, e un pagamento non riapre
  assert.equal((await call('/v1/billing/checkout','POST',{localTenantId:tenant,plan:'pro',cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},{'Idempotency-Key':'pay-p6'})).status,201,'disdetto: si riparte con un pagamento nuovo');
  const admin=await h.request('/v1/licenses','PUT',{customerId:row.customer_id,appId:'menu-ai',state:'suspended',expiresAt:null,features:[],reason:'Prova sospensione'});
  assert.ok(admin.status<300,JSON.stringify(admin.body));
  assert.equal((await lic()).suspended_by,'admin');assert.equal((await login()).status,403);assert.equal((await access()).canLogin,false);
  stripe.pay([...stripe.sessions.values()].at(-1).id);
  await stripeEvent('evt_p5','checkout.session.completed',{mode:'subscription',subscription:'sub_'+[...stripe.sessions.values()].at(-1).id});
  assert.deepEqual(await lic(),{state:'suspended',suspended_by:'admin'},'la sospensione dell\'amministratore resta anche dopo un pagamento');
 }finally{await h.close();}
});
