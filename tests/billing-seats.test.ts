import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {guardSeats} from '../apps/api/src/seats.js';
import {ConnectApplication,ConnectApplicationError} from '../packages/sdk/src/application.js';

const origin='https://menu.example';
const functions=[{key:'team.manage',name:'Squadra'},{key:'menu.edit',name:'Modifica menu'}];
const all=['team.manage','menu.edit'];
const plan=(key:string,amount:number,users?:number)=>({key,name:key,functions:all,prices:{month:amount},...(users===undefined?{}:{limits:{users}})});
const catalog=(limits:{base?:number;pro?:number})=>({currency:'eur',taxBehavior:'inclusive',plans:[plan('base',1000,limits.base),plan('pro',2000,limits.pro),plan('libero',3000)],addons:[]});

/** Finto Stripe: `hold` fa restare il cambio in sospeso, `during` gira mentre Stripe sta ancora rispondendo. */
function fakeStripe(){
 const prices:any[]=[],sessions=new Map<string,any>(),subs=new Map<string,any>();let n=0;
 const control={hold:false,during:undefined as undefined|(()=>Promise<void>),fail:false,portalPlanChange:false};
 return {mode:'test' as 'test'|'live',prices,sessions,subs,control,changes:[] as any[],
  async upsertProduct(p:any){return p.id;},
  async priceByLookupKey(k:string){const p=prices.find(x=>x.lookupKey===k&&x.active);return p?{id:p.id,unitAmount:p.unitAmount,currency:p.currency,interval:p.interval,taxBehavior:p.taxBehavior,product:p.product}:null;},
  async createPrice(p:any){const id='price_'+p.lookupKey;prices.push({...p,id,active:true});return id;},
  async archivePrice(id:string){prices.find(x=>x.id===id).active=false;},
  async createCheckout(c:any){const id='cs_'+(++n);sessions.set(id,{...c,id,status:'open'});return {id,url:'https://checkout.stripe.test/'+id,expiresAt:Math.floor(Date.now()/1000)+3600};},
  async retrieveCheckout(id:string){const s=sessions.get(id);return {id,status:s.status,paymentStatus:s.status==='complete'?'paid':'unpaid',subscription:s.subscription||null,customer:'cus_1',metadata:s.metadata};},
  async retrieveSubscription(id:string){const s=structuredClone(subs.get(id));return {...s,items:s.prices.map((p:string)=>({id:'si_'+p,price:p}))};},
  async changeSubscription(id:string,remove:string[],add:string[],key:string){
   (this as any).changes.push({remove,add,key});
   await control.during?.();
   if(control.fail)throw new Error('Carta rifiutata');
   const s=subs.get(id),next=s.prices.filter((p:string)=>!remove.includes('si_'+p)).concat(add);
   if(control.hold){s.pendingPrices=next;return {pending:true,actionUrl:'https://invoice.stripe.test/i'};}
   s.prices=next;delete s.pendingPrices;return {pending:false,actionUrl:null};},
  async pauseSubscription(){},async resumeSubscription(){},
  async portal(customer:string){return 'https://billing.stripe.test/'+customer;},
  async portalAllowsPlanChange(){return control.portalPlanChange;},
  verifyEvent(raw:Buffer){const e=JSON.parse(raw.toString());return {id:e.id,type:e.type,object:e.data.object};},
  pay(sessionId:string){const s=sessions.get(sessionId),sub='sub_'+sessionId;s.status='complete';s.subscription=sub;
   subs.set(sub,{id:sub,customer:'cus_1',status:'active',cancelAtPeriodEnd:false,currentPeriodEnd:1800000000,prices:s.prices,metadata:s.metadata,paused:false,lastPayment:null});return sub;}};
}

function identityProvider(h:any){
 const users=new Map<string,any>();
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  if(path==='/users/profile')return {body:{attributes:['eulab_mirror_proof','eulab_app_mirror_profile'].map(name=>({name,permissions:{view:['admin'],edit:['admin']},multivalued:true}))}};
  if(path.startsWith('/users?')){const q=new URLSearchParams(path.split('?')[1]),email=q.get('email'),username=q.get('username');
   return {body:[...users.values()].filter((u:any)=>(email!==null&&u.email===email)||(username!==null&&u.username===username))};}
  if(path==='/users'&&method==='POST'){const user={...body,id:randomUUID()};users.set(user.id,user);return {body:null,location:'https://sso.test/users/'+user.id};}
  if(path.includes('/role-mappings/realm'))return {body:[]};
  if(path.endsWith('/logout'))return {body:null};
  const id=decodeURIComponent(path.split('/')[2]);
  if(path.endsWith('/credentials'))return {body:(users.get(id)?.credentials||[]).map((c:any)=>({type:c.type}))};
  if(method==='PUT'){users.set(id,{...body,id});return {body:null};}
  return {body:users.get(id)};
 });
 return users;
}

/** Azienda che ha comprato `bought` pagando dal prodotto: titolare, installazione, sorgente e un ruolo per la squadra. */
async function company(bought:'base'|'pro'|'libero',limits:{base?:number;pro?:number}={base:2,pro:4}){
 // PGlite ha una sola connessione: con SEATS_DATABASE_URL la contesa si prova su un PostgreSQL vero.
 const settings=process.env.SEATS_DATABASE_URL?{databaseUrl:process.env.SEATS_DATABASE_URL}:{};
 const h=await harness(settings),stripe=fakeStripe();h.setStripe(stripe);const users=identityProvider(h);
 const declare=async(version:number,next:{base?:number;pro?:number})=>{
  h.setCatalogReader(async()=>({...defineFunctions({appId:'menu-ai',version,functions}),schemaVersion:2,billing:catalog(next)}));
  const r=await h.request('/v1/applications/menu-ai/catalog-sync','POST');assert.equal(r.body.ok,true,JSON.stringify(r.body));return r.body;};
 const eulab=(await h.request('/v1/customers','POST',{name:'EULAB'})).body;
 await h.request('/v1/application-connections','POST',{id:'menu-ai',name:'Menu AI',customerId:eulab.id,domain:origin,integration:'web'});
 await declare(1,limits);
 await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true});
 const src=(await h.request('/v1/connect-sources','POST',{id:'menu-ai-prod',appId:'menu-ai',name:'Menu AI',environment:'production',origins:[origin],
  catalogUrl:origin+'/.well-known/eulab-connect.json',oidcCallbacks:[origin+'/api/auth/callback'],deploymentIdentity:'menu-ai-vercel'})).body;
 const sourceHeaders={Authorization:'Bearer '+src.secret,'X-Connect-Source':src.id,'Content-Type':'application/json'};
 const call=(path:string,body:any,key:string=randomUUID())=>h.injectRequest(path,'POST',body,{...sourceHeaders,'Idempotency-Key':key});
 let event=0;
 const stripeEvent=(type:string,object:any)=>h.injectRequest('/v1/billing/stripe/webhook','POST',{id:'evt_'+(++event),type,data:{object}},{'Content-Type':'application/json','Stripe-Signature':'ok'});
 const signup=await call('/v1/app-onboarding/requests',{schemaVersion:1,appId:'menu-ai',sourceId:src.id,kind:'activation',companyName:'Trattoria',
  applicant:{email:'titolare@sole.test',firstName:'Anna',lastName:'Sole'},initialPassword:'Sole-Password-42!'});
 const paid=await call('/v1/billing/checkout',{activationRequestId:signup.body.requestId,plan:bought,cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'});
 assert.equal(paid.status,201,JSON.stringify(paid.body));
 const sub=stripe.pay([...stripe.sessions.keys()][0]);
 assert.equal((await stripeEvent('checkout.session.completed',{mode:'subscription',subscription:sub})).status,200);
 const [row]=await h.store.query('SELECT * FROM billing_subscriptions');
 assert.equal(row.activation_state,'done',row.activation_error);
 const customerId=row.customer_id as string,installationId=row.installation_id||(await h.store.query('SELECT id FROM installations WHERE customer_id=$1',[customerId]))[0].id;
 const owner=(await h.store.query('SELECT subject FROM assignments WHERE customer_id=$1',[customerId]))[0].subject as string;
 const rotated=await h.request('/v1/installations/'+installationId,'PUT',{enabled:true,rotateSecret:true});
 assert.equal(rotated.status,200,JSON.stringify(rotated.body));
 const personal=async()=>({Authorization:'Bearer '+await h.token(owner,[]),'X-Installation-Id':installationId,Origin:origin});
 const team=async(path:string,method:string,body?:any)=>h.request('/v1/team'+path,method,body,await personal());
 const role=(await team('/roles','POST',{name:'Collaboratore',permissions:['menu.edit']})).body;
 assert.ok(role.id,JSON.stringify(role));
 const mirrorBody=(name:string)=>({localUserId:'local-'+name,username:'user.'+name,email:name+'@sole.test',displayName:'Persona '+name,initialPassword:'Persona-Password-42!',
  application:{sourceId:src.id,localTenantId:row.local_tenant_id,firstName:'Persona',lastName:name,role:'collaborator',permissions:['menu.edit'],roleIds:[role.id]}});
 const mirror=async(name:string)=>h.request('/v1/users/mirror','POST',mirrorBody(name),{Authorization:'Bearer '+await h.token(owner,[]),'X-Installation-Id':installationId,'X-Installation-Secret':rotated.body.secret});
 const change=(to:string,key?:string)=>call('/v1/billing/change',{localTenantId:row.local_tenant_id,plan:to,cycle:'month',addons:[]},key);
 const checkout=(to:string,key?:string)=>call('/v1/billing/checkout',{localTenantId:row.local_tenant_id,plan:to,cycle:'month',addons:[],successUrl:origin+'/ok',cancelUrl:origin+'/no'},key);
 const setRoles=(subject:string,roleIds:string[])=>team('/users/'+subject+'/roles','PUT',{roleIds});
 const seats=async()=>(await h.store.query(`SELECT DISTINCT a.subject FROM assignments a WHERE a.customer_id=$1 AND NOT EXISTS
  (SELECT 1 FROM app_access_revocations r WHERE r.customer_id=a.customer_id AND r.app_id=a.app_id AND r.subject=a.subject)`,[customerId])).length;
 const member=async(subject:string,roleIds:string[],enabled=true)=>h.request('/v1/memberships','PUT',{subject,customerId,enabled,roleIds});
 return {h,stripe,users,src,row,sub,customerId,installationId,owner,role,mirror,team,setRoles,change,checkout,seats,member,stripeEvent,declare,call};
}

const full=(r:any,limit:number)=>{assert.equal(r.status,409,JSON.stringify(r.body));assert.equal(r.body.code,'seat_limit_reached',JSON.stringify(r.body));assert.equal(r.body.limit,limit);};

test('Posti: titolare incluso, replay, revoca, ripristino e ultimo posto conteso',async()=>{
 const c=await company('base');try{
  const first=await c.mirror('uno');assert.equal(first.status,201,JSON.stringify(first.body));
  assert.equal((await c.mirror('uno')).body.status,'already_linked','il replay non occupa un secondo posto');
  const providerUsers=c.users.size;
  full(await c.mirror('due'),2);
  assert.equal(c.users.size,providerUsers,'a squadra piena non nasce un’identità nel provider');
  const uno=first.body.subject;
  assert.equal((await c.setRoles(uno,[c.role.id])).status,200,'riassegnare a chi ha già il posto resta possibile');
  assert.equal((await c.team('/users/'+uno,'DELETE')).status,200);
  const second=await c.mirror('due');assert.equal(second.status,201,'la revoca libera il posto: '+JSON.stringify(second.body));
  const due=second.body.subject;
  // ripristino tramite assegnazione ruoli: la revoca resta se il posto non c'è
  full(await c.setRoles(uno,[c.role.id]),2);
  assert.equal((await c.h.store.query('SELECT 1 FROM app_access_revocations WHERE subject=$1',[uno])).length,1);
  assert.equal((await c.h.store.query('SELECT 1 FROM assignments WHERE subject=$1',[uno])).length,0);
  // ripristino esplicito: ruoli rimasti e revoca ancora presente
  assert.equal((await c.member(uno,[c.role.id])).status,200,'un accesso revocato non occupa posti');
  full(await c.team('/users/'+uno+'/restore','POST'),2);
  assert.equal((await c.team('/users/'+due,'DELETE')).status,200);
  assert.equal((await c.team('/users/'+uno+'/restore','POST')).status,201);
  // due richieste insieme per l'ultimo posto
  assert.equal((await c.team('/users/'+uno,'DELETE')).status,200);
  const race=await Promise.all([c.setRoles(uno,[c.role.id]),c.setRoles(due,[c.role.id])]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409],JSON.stringify(race.map(r=>r.body)));
  assert.equal(await c.seats(),2);
  assert.equal((await c.team('/users/'+race.map((_,i)=>[uno,due][i])[race.findIndex(r=>r.status===200)],'DELETE')).status,200);
  const mirrors=await Promise.all([c.mirror('tre'),c.mirror('quattro')]);
  assert.deepEqual(mirrors.map(r=>r.status).sort(),[201,409],JSON.stringify(mirrors.map(r=>r.body)));
  assert.equal(await c.seats(),2);
  // due transazioni sovrapposte di certo: la seconda deve aspettare la prima e trovare il posto occupato
  await c.h.store.query('DELETE FROM assignments WHERE role_id=$1',[c.role.id]);
  for(const subject of ['primo','secondo']){await c.h.request('/v1/identities','PUT',{subject,displayName:subject,enabled:true});assert.equal((await c.member(subject,[])).status,200);}
  const take=(subject:string)=>c.h.store.transaction(async(tx:any)=>{
   const check=await guardSeats(tx,c.customerId,'menu-ai');
   await tx.query("INSERT INTO assignments VALUES($1,$2,'menu-ai',$3)",[subject,c.customerId,c.role.id]);
   await new Promise(done=>setTimeout(done,300));
   await check();
  });
  const taken=await Promise.allSettled([take('primo'),take('secondo')]);
  assert.deepEqual(taken.map(t=>t.status).sort(),['fulfilled','rejected'],JSON.stringify(taken));
  assert.equal(await c.seats(),2);
 }finally{await c.h.close();}
});

test('Posti: vale il catalogo pubblicato, non la bozza; senza limite nulla cambia; il limite abbassato non espelle',async()=>{
 const c=await company('base');try{
  assert.equal((await c.mirror('uno')).status,201);
  c.stripe.mode='live'; // in produzione la dichiarazione resta una bozza finché l'admin non pubblica
  assert.equal((await c.declare(2,{base:5,pro:4})).billing.published,false);
  full(await c.mirror('due'),2);
  // catalogo pubblicato prima di questa regola: la migrazione recupera i limiti usciti, non quelli della bozza più nuova
  await c.h.store.query("UPDATE billing_catalogs SET published_user_limits='{}'");
  await c.h.pg.exec(await readFile('infra/postgres/031-posti-piano.sql','utf8'));
  assert.deepEqual((await c.h.store.query('SELECT published_user_limits AS l FROM billing_catalogs'))[0].l,{base:2,pro:4});
  full(await c.mirror('due'),2);
  assert.equal((await c.h.request('/v1/applications/menu-ai/billing/publish','POST',{})).status,201);
  assert.equal((await c.mirror('due')).status,201);
  c.stripe.mode='test';
  await c.declare(3,{base:1,pro:4});
  full(await c.mirror('tre'),1);
  assert.equal(await c.seats(),3,'nessuna espulsione');
  await c.declare(4,{pro:4});
  assert.equal((await c.mirror('tre')).status,201,'limite assente: nessun blocco');
 }finally{await c.h.close();}
});

test('Cambio piano: eccedenza negata prima di Stripe, pari capienza valida, cambio in sospeso e in corso',async()=>{
 const c=await company('pro');try{
  const uno=(await c.mirror('uno')).body.subject,due=(await c.mirror('due')).body.subject;
  const denied=await c.change('base','down-1');
  assert.equal(denied.status,409,JSON.stringify(denied.body));assert.equal(denied.body.code,'team_exceeds_plan');assert.equal(denied.body.limit,2);assert.equal(denied.body.users,3);
  assert.equal(c.stripe.changes.length,0,'Stripe non viene toccato');assert.equal(await c.seats(),3);
  await c.team('/users/'+due,'DELETE');
  const equal=await c.change('base','down-1');
  assert.equal(equal.status,200,JSON.stringify(equal.body));assert.equal(equal.body.plan,'base');
  full(await c.mirror('tre'),2);
  assert.equal((await c.change('pro')).status,200);
  // conferma del pagamento in sospeso: il piano resta pro, ma la squadra non può superare quello richiesto
  c.stripe.control.hold=true;
  const pending=await c.change('base');
  assert.equal(pending.status,200,JSON.stringify(pending.body));assert.equal(pending.body.plan,'pro');assert.ok(pending.body.actionUrl);
  full(await c.mirror('tre'),2);
  delete c.stripe.subs.get(c.sub).pendingPrices; // scaduto senza pagamento
  await c.stripeEvent('customer.subscription.updated',{id:c.sub});
  const tre=await c.mirror('tre');assert.equal(tre.status,201,JSON.stringify(tre.body));
  await c.team('/users/'+tre.body.subject,'DELETE');
  // mentre Stripe sta ancora rispondendo l'ultimo posto del nuovo piano non si può occupare
  c.stripe.control.hold=false;
  let inside:any;c.stripe.control.during=async()=>{inside=await c.mirror('quattro');};
  assert.equal((await c.change('base')).status,200);
  full(inside,2);
  // Stripe rifiuta: la prenotazione si scioglie
  c.stripe.control.during=undefined;
  assert.equal((await c.change('pro')).status,200);
  c.stripe.control.fail=true;
  assert.equal((await c.change('base')).status,500);
  assert.equal((await c.mirror('cinque')).status,201);
  assert.equal(uno!==due,true);
 }finally{await c.h.close();}
});

test('Checkout di un’azienda già esistente: eccedenza negata, sessione aperta che tiene il limite',async()=>{
 const c=await company('pro');try{
  await c.mirror('uno');const due=(await c.mirror('due')).body.subject;
  c.stripe.subs.get(c.sub).status='canceled';
  await c.stripeEvent('customer.subscription.deleted',{id:c.sub});
  const sessions=c.stripe.sessions.size;
  const denied=await c.checkout('base','again-1');
  assert.equal(denied.status,409,JSON.stringify(denied.body));assert.equal(denied.body.code,'team_exceeds_plan');
  assert.equal(c.stripe.sessions.size,sessions,'nessuna sessione di pagamento');
  assert.equal((await c.member(due,[])).status,200);
  const open=await c.checkout('base','again-1');assert.equal(open.status,201,JSON.stringify(open.body));
  full(await c.member(due,[c.role.id]),2);
  await c.h.store.query("UPDATE billing_checkouts SET expires_at=now()-interval '1 minute' WHERE state='open'");
  assert.equal((await c.member(due,[c.role.id])).status,200,'sessione scaduta: nessun limite da un piano non comprato');
 }finally{await c.h.close();}
});

test('Gli altri percorsi: appartenenza, identità riattivata, link WordPress, Ospite; il portale non cambia piano',async()=>{
 const c=await company('base');try{
  const uno=(await c.mirror('uno')).body.subject;
  await c.h.request('/v1/identities','PUT',{subject:'extra',displayName:'Extra',enabled:true});
  full(await c.member('extra',[c.role.id]),2);
  assert.equal((await c.h.store.query('SELECT 1 FROM memberships WHERE subject=$1',['extra'])).length,0,'nulla resta a metà');
  // identità disattivata: libera il posto; riattivarla a squadra piena no
  assert.equal((await c.h.request('/v1/identities','PUT',{subject:uno,displayName:'Uno',enabled:false})).status,200);
  assert.equal((await c.member('extra',[c.role.id])).status,200);
  full(await c.h.request('/v1/identities','PUT',{subject:uno,displayName:'Uno',enabled:true}),2);
  await c.member('extra',[]);
  assert.equal((await c.h.request('/v1/identities','PUT',{subject:uno,displayName:'Uno',enabled:true})).status,200);
  // appartenenza sospesa riattivata dal collegamento WordPress
  await c.h.store.query('UPDATE memberships SET enabled=false WHERE subject=$1',[uno]);
  assert.equal((await c.member('extra',[c.role.id])).status,200);
  const wp=(await c.h.request('/v1/installations','POST',{customerId:c.customerId,appId:'menu-ai',domain:'https://wp.example',integration:'wordpress'})).body,generation=randomUUID();
  await c.h.store.query('INSERT INTO wordpress_directories(installation_id,active_generation) VALUES($1,$2)',[wp.id,generation]);
  await c.h.store.query("INSERT INTO wordpress_users VALUES($1,$2,'7','uno','Uno','uno@sole.test','[]')",[wp.id,generation]);
  const link=()=>c.h.request('/v1/installations/'+wp.id+'/wordpress/users/7/sso-link','PUT',{subject:uno,enableMembership:true});
  full(await link(),2);
  await c.member('extra',[]);
  assert.equal((await link()).status,200);
  // l'Ospite della registrazione aperta non è un utente del piano
  await c.h.store.query("INSERT INTO identities VALUES('guest','Ospite',true)");
  await c.h.store.query("INSERT INTO open_identities(subject,app_id,local_user_id,phone_hash,phone_cipher) VALUES('guest','menu-ai','g1','h','c')");
  const guest=randomUUID();
  await c.h.store.query("INSERT INTO roles(id,customer_id,app_id,name,open_guest) VALUES($1,$2,'menu-ai','Ospite',true)",[guest,c.customerId]);
  assert.equal((await c.member('guest',[guest])).status,200);
  // lo stesso ruolo dato a una persona della squadra occupa un posto
  full(await c.member('extra',[guest]),2);
  // portale Stripe: con il cambio piano acceso si aggirerebbe il controllo
  const portal=()=>c.call('/v1/billing/portal',{localTenantId:c.row.local_tenant_id,returnUrl:origin+'/app'});
  assert.equal((await portal()).status,200);
  c.stripe.control.portalPlanChange=true;
  const refused=await portal();assert.equal(refused.status,503,JSON.stringify(refused.body));assert.equal(refused.body.code,'portal_plan_change_enabled');
 }finally{await c.h.close();}
});

test('Migrazione dal prodotto: la persona oltre il limite resta in richiesta, senza identità nuova',async()=>{
 const c=await company('base');try{
  assert.equal((await c.mirror('uno')).status,201);
  const sent=await c.call('/v1/app-onboarding/requests',{schemaVersion:1,appId:'menu-ai',sourceId:c.src.id,kind:'migration',consentVersion:'2026-10-21-mandatory-v1',
   localTenant:{id:c.row.local_tenant_id,name:'Trattoria',slug:'trattoria'},
   localUser:{id:'legacy-9',email:'legacy@sole.test',firstName:'Vecchio',lastName:'Utente',role:'collaborator',permissions:['menu.edit']},initialPassword:'Legacy-Password-42!'});
  assert.equal(sent.status,201,JSON.stringify(sent.body));
  const [request]=await c.h.store.query('SELECT practice_id,id FROM onboarding_requests WHERE id=$1',[sent.body.requestId]);
  const saved=await c.h.request('/v1/onboarding/practices/'+request.practice_id+'/plan','PUT',{license:{state:'active',expiresAt:null,features:all.map(key=>({key,purchased:true,enabled:true}))},
   roles:[{localRole:'collaborator',roleName:'Collaboratore',permissions:['menu.edit']}]});
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  const users=c.users.size;
  const run=await c.h.request('/v1/onboarding/practices/'+request.practice_id+'/execute','POST',{});
  const [after]=await c.h.store.query('SELECT state,safe_error FROM onboarding_requests WHERE id=$1',[request.id]);
  assert.notEqual(after.state,'completed',JSON.stringify(run.body));assert.match(after.safe_error,/posti|utenti/i,JSON.stringify([after,run.body]));
  assert.equal(c.users.size,users,'nessuna identità creata per chi non ha posto');assert.equal(await c.seats(),2);
  assert.equal((await c.change('pro')).status,200);
  await c.h.request('/v1/onboarding/practices/'+request.practice_id+'/execute','POST',{});
  assert.equal((await c.h.store.query('SELECT state FROM onboarding_requests WHERE id=$1',[request.id]))[0].state,'completed');
  assert.equal(await c.seats(),3);
 }finally{await c.h.close();}
});

/** La facciata dell'SDK contro l'API vera. La sessione è scritta direttamente nello store (l'accesso OIDC ha i suoi test);
 * contesto, permessi e squadra passano dalle stesse chiamate che fa il prodotto. */
async function product(c:Awaited<ReturnType<typeof company>>){
 const records=new Map<string,string>();
 const app=new ConnectApplication({apiUrl:await c.h.listen(),sourceId:c.src.id,sourceSecret:c.src.secret,appId:'menu-ai',appOrigin:origin,allowLoopbackHttp:true,encryptionKey:'c'.repeat(64),
  catalog:{schemaVersion:1,appId:'menu-ai',version:1,functions:[{key:'menu.edit',name:'Modifica menu'}]},
  accounts:{verifyLegacy:async()=>null,provision:async()=>{throw new Error('non usato');},restrict:async()=>true},
  store:{transaction:async(_key,fn)=>fn({get:async id=>records.get(id)??null,put:async(id,cipher)=>{records.set(id,cipher);},remove:async id=>{records.delete(id);},checkpoint:async()=>{}})}});
 const open=async(email:string)=>{
  const found=await app.source.loginContext(email);assert.ok(found.status!=='not_found');
  const id=randomUUID(),key='session:'+createHash('sha256').update(id).digest('base64url');
  const tokens={access_token:await c.h.token(found.context.user.subject,[]),refresh_token:'non-usato',expires_in:300,expiresAt:Date.now()+240000};
  await (app as any).config.store.transaction(key,(tx:any)=>(app as any).put(tx,key,{context:found.context,email,tokens,profile:{localUserId:found.context.user.id,localTenantId:found.context.tenant.id},expiresAt:Date.now()+240000,refreshedAt:0,generation:'g'},240));
  return id;
 };
 const input=(name:string,lastName=name)=>({localUser:{localUserId:'local-'+name,email:name+'@sole.test',firstName:'Persona',lastName,role:'collaborator' as const,permissions:['menu.edit']},roleIds:[c.role.id],initialPassword:'Persona-Password-42!'});
 return {app,open,input};
}
const refused=(status:number,code:string)=>(e:any)=>{assert.equal(e.status,status,e.message);assert.equal(e.code,code,e.message);return true;};
const closed=(code:string)=>(e:any)=>e instanceof ConnectApplicationError&&e.code===code;

test('Facciata squadra: creazione, ruoli distinti dal replay, revoca a sessione aperta, ripristino, posti, altra app e azienda',async()=>{
 const c=await company('base',{base:3,pro:4});try{
  const {app,open,input}=await product(c),owner=await open('titolare@sole.test');
  const uno=(await app.team.createUser(owner,input('uno'))).subject;
  await app.team.createUser(owner,input('due'));
  await assert.rejects(()=>app.team.createUser(owner,input('tre')),refused(409,'seat_limit_reached'));

  // modifica dei ruoli: richiesta esplicita; il replay della creazione non la riscrive
  const cucina=await app.team.createRole(owner,{name:'Cucina',permissions:['menu.edit']});
  assert.equal((await app.team.updateRole(owner,cucina.id,{name:'Sala',permissions:['menu.edit']})).name,'Sala');
  assert.deepEqual((await app.team.setRoles(owner,uno,[cucina.id])).roleIds,[cucina.id]);
  await assert.rejects(()=>app.team.createUser(owner,input('uno')),refused(409,'mirror_review_required'));
  await assert.rejects(()=>app.team.createUser(owner,input('uno','Altro')),refused(409,'mirror_profile_conflict'));
  const view=await app.team.overview(owner);
  assert.equal(view.appId,'menu-ai');assert.equal(view.customerId,c.customerId);
  const person=view.users.find(u=>u.subject===uno)!;
  assert.equal(person.displayName,'Persona uno');assert.deepEqual(person.roles.map(r=>r.id),[cucina.id]);

  // la stessa persona ha anche un'altra app della stessa azienda
  await c.h.request('/v1/application-connections','POST',{id:'other-app',name:'Altra App',customerId:c.customerId,domain:'https://other.example',integration:'web'});
  const elsewhere=randomUUID();
  await c.h.store.query("INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,'other-app','Altrove')",[elsewhere,c.customerId]);
  await c.h.store.query("INSERT INTO assignments VALUES($1,$2,'other-app',$3)",[uno,c.customerId,elsewhere]);

  const session=await open('uno@sole.test');
  assert.equal((await app.access.authorize(session,'menu.edit')).allowed,true);
  await assert.rejects(()=>app.team.revoke(session,c.owner),(e:any)=>e.status===403,'senza team.manage non si modifica la squadra');
  const revoked=await app.team.revoke(owner,uno);
  assert.equal(revoked.identityPreserved,true);assert.equal(revoked.otherApplicationsPreserved,true);
  await assert.rejects(()=>app.access.authorize(session,'menu.edit'),closed('access_denied'));
  await assert.rejects(()=>app.access.authorize(session,'menu.edit'),closed('session_expired'));
  assert.equal((await c.h.store.query('SELECT enabled FROM identities WHERE subject=$1',[uno]))[0].enabled,true);
  assert.ok(c.users.get(uno),'l’identità condivisa resta nel provider');
  assert.deepEqual((await c.h.store.query('SELECT app_id FROM assignments WHERE subject=$1',[uno])).map((r:any)=>r.app_id),['other-app']);
  assert.deepEqual((await c.h.store.query('SELECT app_id FROM app_access_revocations WHERE subject=$1',[uno])).map((r:any)=>r.app_id),['menu-ai']);

  // il posto liberato si riusa; il replay della creazione non riattiva chi è revocato
  const tre=(await app.team.createUser(owner,input('tre'))).subject;
  await assert.rejects(()=>app.team.createUser(owner,input('uno')),(e:any)=>e.status===409);
  // la revoca toglie i ruoli: il solo ripristino non basta, e a squadra piena nessuna strada riapre
  await assert.rejects(()=>app.team.restore(owner,uno),refused(409,'conflict'));
  await assert.rejects(()=>app.team.setRoles(owner,uno,[cucina.id]),refused(409,'seat_limit_reached'));
  await c.h.store.query("INSERT INTO assignments VALUES($1,$2,'menu-ai',$3)",[uno,c.customerId,cucina.id]);
  await assert.rejects(()=>app.team.restore(owner,uno),refused(409,'seat_limit_reached'));
  await app.team.revoke(owner,tre);
  assert.equal((await app.team.restore(owner,uno)).restored,true);
  assert.equal((await app.access.authorize(await open('uno@sole.test'),'menu.edit')).allowed,true);
  await app.team.revoke(owner,uno);
  assert.equal((await app.team.setRoles(owner,uno,[cucina.id])).accessRestored,true);

  // un'altra azienda della stessa app non è raggiungibile: né le sue persone né i suoi ruoli
  const other=(await c.h.request('/v1/customers','POST',{name:'Altra azienda'})).body,foreignRole=randomUUID();
  await c.h.store.query("INSERT INTO identities VALUES('estraneo','Estraneo',true)");
  await c.h.store.query("INSERT INTO memberships VALUES('estraneo',$1,true)",[other.id]);
  await c.h.store.query("INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,'menu-ai','Loro')",[foreignRole,other.id]);
  await c.h.store.query("INSERT INTO assignments VALUES('estraneo',$1,'menu-ai',$2)",[other.id,foreignRole]);
  for(const attempt of [()=>app.team.setRoles(owner,'estraneo',[]),()=>app.team.revoke(owner,'estraneo'),()=>app.team.restore(owner,'estraneo'),()=>app.team.setRoles(owner,uno,[foreignRole]),()=>app.team.deleteRole(owner,foreignRole)])
   await assert.rejects(attempt,(e:any)=>e.status===404,String(attempt));
  assert.equal((await c.h.store.query("SELECT 1 FROM assignments WHERE subject='estraneo'")).length,1);
  assert.equal((await c.h.store.query("SELECT 1 FROM app_access_revocations WHERE subject='estraneo'")).length,0);
  assert.equal((await app.team.deleteRole(owner,cucina.id)).removed,true);
 }finally{await c.h.close();}
});
