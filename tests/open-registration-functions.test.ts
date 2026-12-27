import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';

const PHONE='+39 333 1234567',OTHER='+39 333 7654321',OPEN=['book.create','book.cancel','book.mine'];
const FUNCTIONS=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'},{key:'admin.manage',name:'Gestione'},{key:'users.read',name:'Utenti'},{key:'team.manage',name:'Squadra'},{key:'book.reception',name:'Accoglienza'},{key:'book.hall',name:'Sala'},{key:'book.admin',name:'Amministrazione prenotazioni'}];

/** Cliente, app «book» con catalogo e licenza, identità SSO finta (nessun Keycloak) e verificatore `test`. */
async function setup(h:any,appId='book',customerName='Chiesa'){
 const customer=(await h.request('/v1/customers','POST',{name:customerName})).body;
 const domain=`https://${appId}.example`;
 const conn=(await h.request('/v1/application-connections','POST',{id:appId,name:appId,customerId:customer.id,domain,integration:'web'})).body;
 const document=defineFunctions({appId,version:1,functions:FUNCTIONS});
 h.setCatalogReader(async()=>structuredClone(document));
 assert.equal((await h.request(`/v1/applications/${appId}/catalog-sync`,'POST')).body.ok,true);
 const license={customerId:customer.id,appId,state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'};
 assert.equal((await h.request('/v1/licenses','PUT',license)).status,200);
 return {customer,installationId:conn.installationId as string,domain,appId};
}
function fakeIdentityProvider(h:any){
 const users=new Map<string,any>(),calls:{path:string;method:string;body?:any}[]=[],extraRoles=new Map<string,{name:string}[]>();
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  calls.push({path,method,body});
  const [pathname,query='']=path.split('?');const user=pathname.match(/^\/users\/([^/]+)$/)?.[1];
  if(pathname==='/users'&&method==='POST'){if([...users.values()].some(u=>u.username===body.username))throw new ConflictException('presente');const id=randomUUID();users.set(id,{id,...body});return {body:null,location:'http://sso/users/'+id};}
  if(pathname==='/users'&&method==='GET'){const username=new URLSearchParams(query).get('username');return {body:[...users.values()].filter(u=>u.username===username)};}
  const roles=pathname.match(/^\/users\/([^/]+)\/role-mappings\/realm\/composite$/)?.[1];
  if(roles)return {body:extraRoles.get(roles)||[{name:'default-roles-eulab'}]};
  if(user&&method==='GET'){if(!users.has(user))throw new NotFoundException();return {body:users.get(user)};}
  if(user&&method==='PUT'){users.set(user,{...users.get(user),...body});return {body:null};}
  if(user&&method==='DELETE'){if(!users.delete(user))throw new NotFoundException();return {body:null};}
  return {body:null};
 });
 h.setIdentitySession(async(subject:string)=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);
 return {users,calls,extraRoles,verifier};
}
const configure=(h:any,appId='book',functions=OPEN,enabled=true)=>h.request(`/v1/applications/${appId}/open-registration`,'PUT',{enabled,functions,dailyCap:50});
const start=(h:any,s:any,phone=PHONE,name='Maria Rossi',extra:any={})=>h.injectRequest('/v1/open-registration/start','POST',{appId:s.appId,installationId:s.installationId,name,phone,...extra},{'Content-Type':'application/json',Origin:s.domain});
const verify=(h:any,challengeId:string,code:string)=>h.injectRequest('/v1/open-registration/verify','POST',{challengeId,code},{'Content-Type':'application/json'});
async function register(h:any,s:any,idp:any,phone=PHONE,name='Maria Rossi'){
 const started=await start(h,s,phone,name);assert.equal(started.status,200,started.text);
 const code=idp.verifier.last(normalizePhone(phone)!)!.code;
 const done=await verify(h,started.body.challengeId,code);assert.equal(done.status,200,done.text);return done.body;
}
const asGuest=(s:any,session:any,extra:any={})=>({Authorization:`Bearer ${session.accessToken}`,'X-Installation-Id':s.installationId,Origin:s.domain,...extra});


// EUL-2478: funzioni non apribili a UNA identità della registrazione aperta, date e tolte dall'amministrazione.
const functionsPath=(s:any,subject:string)=>`/v1/applications/${s.appId}/open-registration/people/${subject}/functions`;
const grant=(h:any,s:any,subject:string,functions:string[],customerId=s.customer.id)=>h.request(functionsPath(s,subject),'PUT',{customerId,functions});
const allowed=async(h:any,s:any,session:any,permission:string)=>(await h.request('/v1/authorize','POST',{installationId:s.installationId,permission},asGuest(s,session))).body.allowed;
const keys=async(h:any,s:any,session:any)=>(await h.request('/v1/access','GET',undefined,asGuest(s,session))).body.functions.map((f:any)=>f.key).sort();

test('Chi si registra non riceve funzioni non apribili, nemmeno con un ruolo che le contiene',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h);assert.equal((await configure(h)).status,200);
  const person=await register(h,s,idp);
  assert.deepEqual(await keys(h,s,person.session),[...OPEN].sort());
  for(const f of ['book.reception','book.hall','book.admin'])assert.equal(await allowed(h,s,person.session,f),false,f);
  // Un ruolo con la funzione, assegnato all'identità, continua a non bastare: serve la concessione esplicita.
  const role=(await h.store.query('SELECT role_id FROM assignments WHERE subject=$1',[person.subject]))[0].role_id;
  await h.store.query("INSERT INTO role_permissions VALUES($1,'book','book.reception')",[role]);
  assert.equal(await allowed(h,s,person.session,'book.reception'),false);
  assert.deepEqual(await keys(h,s,person.session),[...OPEN].sort());
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_identity_functions'))[0].n,0);
 }finally{await h.close();}
});

test('L’admin dà e toglie una funzione a una sola identità, con il registro di chi ha dato cosa',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h);await configure(h);
  const staff=await register(h,s,idp),other=await register(h,s,idp,OTHER,'Luca Bianchi');
  const given=await grant(h,s,staff.subject,['book.reception','book.admin']);
  assert.equal(given.status,200,given.text);
  assert.deepEqual(given.body.customers[0].functions.map((f:any)=>[f.key,f.grantedBy]),[['book.admin','operator'],['book.reception','operator']]);
  assert.deepEqual(await keys(h,s,staff.session),[...OPEN,'book.admin','book.reception'].sort());
  // La forma delle funzioni non cambia.
  for(const f of (await h.request('/v1/access','GET',undefined,asGuest(s,staff.session))).body.functions)assert.deepEqual(Object.keys(f).sort(),['key','name']);
  assert.equal(await allowed(h,s,staff.session,'book.reception'),true);
  assert.equal(await allowed(h,s,staff.session,'book.hall'),false);
  assert.equal(await allowed(h,s,other.session,'book.reception'),false,'l’altra persona non riceve nulla');
  assert.deepEqual(await keys(h,s,other.session),[...OPEN].sort());
  // Chi si registra dopo non eredita.
  const later=await register(h,s,idp,'+39 333 5550000','Anna Verdi');
  assert.equal(await allowed(h,s,later.session,'book.reception'),false);
  // Vale anche dopo un nuovo accesso della stessa persona.
  assert.equal(await allowed(h,s,(await register(h,s,idp)).session,'book.reception'),true);
  // Togliere: l'elenco sostituisce quello di prima e l'effetto è immediato.
  assert.equal((await grant(h,s,staff.subject,['book.admin'])).status,200);
  assert.equal(await allowed(h,s,staff.session,'book.reception'),false);
  assert.equal(await allowed(h,s,staff.session,'book.admin'),true);
  assert.equal((await grant(h,s,staff.subject,[])).status,200);
  assert.deepEqual(await keys(h,s,staff.session),[...OPEN].sort());
  const log=await h.store.query("SELECT actor,target,detail FROM audit WHERE action='open_registration.functions' ORDER BY id");
  assert.deepEqual(log.map((r:any)=>[r.actor,r.target,r.detail.added,r.detail.removed]),[
   ['operator',staff.subject,['book.admin','book.reception'],[]],['operator',staff.subject,[],['book.reception']],['operator',staff.subject,[],['book.admin']]]);
  assert.equal(log[0].detail.customerId,s.customer.id);assert.equal(log[0].detail.appId,'book');
  // Una richiesta che non cambia nulla non scrive righe.
  await grant(h,s,staff.subject,[]);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='open_registration.functions'"))[0].n,3);
 }finally{await h.close();}
});

test('Concessioni: solo l’admin, mai funzioni di piattaforma, mai oltre il cliente, la licenza, il blocco o la cancellazione',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h);await configure(h);
  const staff=await register(h,s,idp),path=functionsPath(s,staff.subject);
  // Solo l'amministrazione: né la persona stessa, né il backend dell'app, né un utente senza ruolo EULAB.
  const self=await h.request(path,'PUT',{customerId:s.customer.id,functions:['book.reception']},asGuest(s,staff.session));assert.equal(self.status,403);
  const plain=await h.request(path,'PUT',{customerId:s.customer.id,functions:['book.reception']},{Authorization:`Bearer ${await h.token('someone',[])}`});assert.equal(plain.status,403);
  assert.equal((await h.request(path,'GET',undefined,asGuest(s,staff.session))).status,403);
  for(const forbidden of ['users.read','admin.manage','team.manage','book.unknown'])assert.equal((await grant(h,s,staff.subject,[forbidden])).status,400,forbidden);
  assert.equal((await grant(h,s,randomUUID(),['book.reception'])).status,404);
  // Un altro cliente a cui la persona non appartiene.
  const stranger=(await h.request('/v1/customers','POST',{name:'Altra'})).body;
  assert.equal((await grant(h,s,staff.subject,['book.reception'],stranger.id)).status,404);
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_identity_functions'))[0].n,0);
  // Riga messa a mano per una funzione di piattaforma: a runtime non vale comunque.
  await h.store.query("INSERT INTO open_identity_functions(subject,customer_id,app_id,permission_key,granted_by) VALUES($1,$2,'book','users.read','x')",[staff.subject,s.customer.id]);
  assert.equal(await allowed(h,s,staff.session,'users.read'),false);assert.equal((await keys(h,s,staff.session)).includes('users.read'),false);
  assert.equal((await grant(h,s,staff.subject,['book.hall'])).status,200);
  assert.equal(await allowed(h,s,staff.session,'book.hall'),true);
  // Licenza senza la funzione: la concessione resta ma non vale.
  await h.store.query("UPDATE entitlements SET enabled=false WHERE customer_id=$1 AND app_id='book' AND feature_key='book.hall'",[s.customer.id]);
  assert.equal(await allowed(h,s,staff.session,'book.hall'),false);assert.equal((await keys(h,s,staff.session)).includes('book.hall'),false);
  await h.store.query("UPDATE entitlements SET enabled=true WHERE customer_id=$1 AND app_id='book'",[s.customer.id]);
  // Registrazione spenta: niente.
  await configure(h,'book',OPEN,false);
  assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission:'book.hall'},asGuest(s,staff.session))).body.allowed,false);
  await configure(h);
  assert.equal(await allowed(h,s,staff.session,'book.hall'),true);
  // Blocco.
  await h.store.query('UPDATE open_identities SET blocked=true WHERE subject=$1',[staff.subject]);
  assert.equal(await allowed(h,s,staff.session,'book.hall'),false);
  await h.store.query('UPDATE open_identities SET blocked=false WHERE subject=$1',[staff.subject]);
  // Cancellazione della persona: spariscono le concessioni e le righe di registro che la riguardano.
  assert.equal((await h.request(`/v1/applications/book/open-registration/people/${staff.subject}`,'DELETE')).status,200);
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_identity_functions'))[0].n,0);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='open_registration.functions'"))[0].n,0);
 }finally{await h.close();}
});

test('Stessa app, due clienti: la funzione data in uno non vale nell’altro',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h);await configure(h);
  const customer=(await h.request('/v1/customers','POST',{name:'Seconda chiesa'})).body,domain='https://seconda.example';
  const conn=await h.request('/v1/installations','POST',{customerId:customer.id,appId:'book',domain});assert(conn.status<300,conn.text);
  const installationId=conn.body.id as string;
 assert.equal((await h.request('/v1/licenses','PUT',{customerId:customer.id,appId:'book',state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'})).status,200);
  const second={customer,installationId,domain,appId:'book'};
  const first=await register(h,s,idp),there=await register(h,second,idp);
  assert.equal(first.subject,there.subject);
  assert.equal((await grant(h,s,first.subject,['book.reception'])).status,200);
  assert.equal(await allowed(h,s,first.session,'book.reception'),true);
  assert.equal(await allowed(h,second,there.session,'book.reception'),false);
  assert.equal((await keys(h,second,there.session)).includes('book.reception'),false);
 }finally{await h.close();}
});

test('Chi viene rimosso dal cliente o revocato dalla squadra non ritrova le funzioni rientrando',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h);await configure(h);
  const staff=await register(h,s,idp),count=async()=>(await h.store.query('SELECT count(*)::int AS n FROM open_identity_functions'))[0].n;
  // Rimozione dal cliente (admin): rientrando dal telefono è un Ospite come gli altri.
  await grant(h,s,staff.subject,['book.reception']);
  assert.equal((await h.request(`/v1/memberships/${staff.subject}/${s.customer.id}`,'DELETE')).status,200);
  assert.equal(await count(),0);
  const back=await register(h,s,idp);
  assert.equal(back.subject,staff.subject);assert.equal(await allowed(h,s,back.session,'book.reception'),false);
  // Revoca dalla squadra del cliente.
  await grant(h,s,staff.subject,['book.reception']);assert.equal(await count(),1);
  const owner=randomUUID(),role=randomUUID();
  await h.store.query("INSERT INTO identities VALUES($1,'Titolare',true)",[owner]);await h.store.query('INSERT INTO memberships VALUES($1,$2,true)',[owner,s.customer.id]);
  await h.store.query("INSERT INTO local_links VALUES($1,'capo',$2)",[s.installationId,owner]);
  await h.store.query("INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,'book','Capo')",[role,s.customer.id]);
  await h.store.query("INSERT INTO assignments VALUES($1,$2,'book',$3)",[owner,s.customer.id,role]);
  for(const f of [...OPEN,'team.manage'])await h.store.query("INSERT INTO role_permissions VALUES($1,'book',$2)",[role,f]);
  const revoked=await h.request(`/v1/team/users/${staff.subject}`,'DELETE',undefined,{Authorization:`Bearer ${await h.token(owner,[])}`,'X-Installation-Id':s.installationId,Origin:s.domain});
  assert.equal(revoked.status,200,revoked.text);assert.equal(await count(),0);
  assert.deepEqual((await h.store.query("SELECT detail->>'reason' AS reason,detail->'removed' AS removed FROM audit WHERE action='open_registration.functions' AND detail ? 'reason'")).map((r:any)=>[r.reason,r.removed]),
   [['access_revoked',['book.reception']],['access_revoked',['book.reception']]]);
 }finally{await h.close();}
});
