import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier,createPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone,maskPhone} from '../apps/api/src/open-registration/phone.js';
import {IdentitiesService} from '../apps/api/src/identities.service.js';

const PHONE='+39 333 1234567',E164='+393331234567',OPEN=['book.create','book.cancel','book.mine'];
const FUNCTIONS=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'},{key:'admin.manage',name:'Gestione'},{key:'users.read',name:'Utenti'}];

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

test('Telefono: normalizzazione E.164, mascheratura e provider test solo se esplicito',()=>{
 assert.equal(normalizePhone('+39 333 123-4567'),E164);assert.equal(normalizePhone('0039 333 1234567'),E164);
 assert.equal(normalizePhone('333 1234567'),E164);assert.equal(normalizePhone('393331234567'),E164);assert.equal(normalizePhone('+0123456789'),null);assert.equal(normalizePhone('+39abc'),null);
 assert.equal(maskPhone(E164),'+39•••••••567');
 assert.equal(createPhoneVerifier({}),null);assert(createPhoneVerifier({OPEN_REGISTRATION_PROVIDER:'test'}) instanceof TestPhoneVerifier);
});

test('Spenta di default: start rifiuta e le app già collegate si comportano come prima',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 assert.equal((await h.store.query("SELECT open_registration FROM applications WHERE id='book'"))[0].open_registration,false);
 // Utente collegato in modo tradizionale con un ruolo non aperto.
 const subject=randomUUID(),role=randomUUID();
 await h.store.query('INSERT INTO identities VALUES($1,$2,true)',[subject,'Titolare']);await h.store.query('INSERT INTO memberships VALUES($1,$2,true)',[subject,s.customer.id]);
 await h.store.query('INSERT INTO local_links VALUES($1,$2,$3)',[s.installationId,'1',subject]);
 await h.store.query("INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,'book','Gestore')",[role,s.customer.id]);
 await h.store.query("INSERT INTO assignments VALUES($1,$2,'book',$3)",[subject,s.customer.id,role]);
 for(const f of ['admin.manage','users.read'])await h.store.query("INSERT INTO role_permissions VALUES($1,'book',$2)",[role,f]);
 const headers={Authorization:`Bearer ${await h.token(subject,[])}`,'X-Installation-Id':s.installationId,Origin:s.domain};
 const before=(await h.request('/v1/access','GET',undefined,headers)).body;
 assert.equal(before.canLogin,true);assert.deepEqual(before.functions.map((f:any)=>f.key),['admin.manage','users.read']);
 const refused=await start(h,s);assert.equal(refused.status,403);assert.equal(idp.verifier.sent.length,0);
 assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission:'users.read'},headers)).body.allowed,true);
 await configure(h);
 assert.deepEqual((await h.request('/v1/access','GET',undefined,headers)).body,before);
 }finally{await h.close();}
});

test('start, verify e resume con il provider test: identità isolata, membro con il solo ruolo Ospite',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 assert.equal((await configure(h)).status,200);
 const started=await start(h,s);assert.equal(started.status,200);assert.deepEqual(Object.keys(started.body),['challengeId']);
 assert.equal(idp.calls.length,0,'start non tocca il provider di identità');
 const sent=idp.verifier.last(E164)!;assert.match(sent.code,/^\d{6}$/);assert.equal(sent.appId,'book');
 const done=await verify(h,started.body.challengeId,sent.code);assert.equal(done.status,200,done.text);
 const person=done.body;
 assert.equal(person.displayName,'Maria Rossi');assert.match(person.localUserId,/^op_[0-9a-f]{24}$/);assert.equal(person.installationId,s.installationId);
 assert(person.deviceToken&&person.session.accessToken);assert.equal(JSON.stringify(person).includes('3331234567'),false);
 // utente SSO: nome opaco, attributo di app, nessuna email né password
 const user=[...idp.users.values()][0];assert.equal(user.username,person.localUserId);assert.deepEqual(user.attributes,{eulab_open_app:['book']});
 assert.equal(user.email,undefined);assert.equal(user.credentials,undefined);
 // dati: membro del cliente con il solo ruolo Ospite, che contiene solo le funzioni apribili
 const assignments=await h.store.query('SELECT a.subject,r.name,r.open_guest FROM assignments a JOIN roles r ON r.id=a.role_id WHERE a.subject=$1',[person.subject]);
 assert.deepEqual(assignments.map((a:any)=>[a.name,a.open_guest]),[['Ospite',true]]);
 assert.deepEqual((await h.store.query("SELECT permission_key FROM role_permissions rp JOIN roles r ON r.id=rp.role_id WHERE r.open_guest ORDER BY 1")).map((r:any)=>r.permission_key),[...OPEN].sort());
 assert.equal((await h.store.query('SELECT enabled FROM memberships WHERE subject=$1 AND customer_id=$2',[person.subject,s.customer.id])).length,1);
 assert.deepEqual((await h.store.query('SELECT installation_id,local_user_id FROM local_links WHERE subject=$1',[person.subject])),[{installation_id:s.installationId,local_user_id:person.localUserId}]);
 // sessione dell'app: access() elenca solo le funzioni apribili
 const access=(await h.request('/v1/access','GET',undefined,asGuest(s,person.session))).body;
 assert.equal(access.canLogin,true);assert.deepEqual(access.functions.map((f:any)=>f.key).sort(),[...OPEN].sort());assert.equal(access.localUserId,person.localUserId);
 for(const [permission,allowed] of [['book.create',true],['book.mine',true],['admin.manage',false],['users.read',false]] as const)
  assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission},asGuest(s,person.session))).body.allowed,allowed,permission);
 // resume: il dispositivo viene riconosciuto senza codice
 const resumed=await h.injectRequest('/v1/open-registration/resume','POST',{deviceToken:person.deviceToken},{'Content-Type':'application/json'});
 assert.equal(resumed.status,200,resumed.text);assert.equal(resumed.body.subject,person.subject);assert.notEqual(resumed.body.deviceToken,person.deviceToken);assert(resumed.body.deviceToken.length>=20);
 assert.equal((await h.injectRequest('/v1/open-registration/resume','POST',{deviceToken:'x'.repeat(43)},{'Content-Type':'application/json'})).status,401);
 // lo stesso numero di nuovo: stessa persona, nessun duplicato
 const again=await register(h,s,idp);assert.equal(again.subject,person.subject);assert.equal(idp.users.size,1);
 assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_identities'))[0].n,1);
 assert.equal((await h.store.query('SELECT count(*)::int AS n FROM roles WHERE open_guest'))[0].n,1);
 }finally{await h.close();}
});

test('Codice: monouso, scade, cinque tentativi, hash e mai in chiaro',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 const a=await start(h,s);const code=idp.verifier.last()!.code,wrong=code==='000000'?'111111':'000000';
 assert.equal((await verify(h,a.body.challengeId,wrong)).status,400);
 assert.equal((await h.store.query('SELECT attempts FROM open_challenges WHERE id=$1',[a.body.challengeId]))[0].attempts,1);
 const row=(await h.store.query('SELECT * FROM open_challenges WHERE id=$1',[a.body.challengeId]))[0];
 assert.notEqual(row.code_hash,code);assert.equal(JSON.stringify(row).includes(code)||JSON.stringify(row).includes('3331234567'),false);
 assert.equal((await verify(h,a.body.challengeId,code)).status,200);
 assert.equal((await verify(h,a.body.challengeId,code)).status,400,'monouso');
 // cinque tentativi sbagliati bloccano anche il codice giusto
 const b=await start(h,s);const good=idp.verifier.last()!.code,bad=good==='000000'?'111111':'000000';
 for(let n=0;n<5;n++)assert.equal((await verify(h,b.body.challengeId,bad)).status,400);
 assert.equal((await verify(h,b.body.challengeId,good)).status,400);
 // scaduto dopo 10 minuti
 const c=await start(h,s);const late=idp.verifier.last()!.code;
 await h.store.query("UPDATE open_challenges SET expires_at=now()-interval '1 second' WHERE id=$1",[c.body.challengeId]);
 assert.equal((await verify(h,c.body.challengeId,late)).status,400);
 const fresh=await start(h,s);assert(Math.abs(new Date((await h.store.query('SELECT expires_at FROM open_challenges WHERE id=$1',[fresh.body.challengeId]))[0].expires_at).getTime()-Date.now()-600_000)<5000);
 assert.equal((await verify(h,randomUUID(),'123456')).status,400);assert.equal((await verify(h,c.body.challengeId,'12345')).status,400);
 }finally{await h.close();}
});

test('Risposta di start identica per numero nuovo ed esistente; telefono cifrato o in hash; nulla all’altra app',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 const fresh=await start(h,s);
 await register(h,s,idp);
 const known=await start(h,s,PHONE,'Altro Nome');
 assert.equal(fresh.status,known.status);assert.deepEqual(Object.keys(fresh.body),Object.keys(known.body));assert.deepEqual(Object.keys(known.headers).filter(k=>!['date','etag','content-length'].includes(k)).sort(),Object.keys(fresh.headers).filter(k=>!['date','etag','content-length'].includes(k)).sort());
 assert.equal(fresh.text.length,known.text.length);
 assert.equal(idp.verifier.sent.length,3,'il codice parte anche per il numero già registrato');
 // niente numero in chiaro in nessuna tabella nuova né nell'audit
 const dump=JSON.stringify([await h.store.query('SELECT * FROM open_identities'),await h.store.query('SELECT * FROM open_challenges'),await h.store.query('SELECT * FROM open_devices'),await h.store.query('SELECT * FROM audit'),await h.store.query('SELECT * FROM identities'),[...idp.users.values()]]);
 assert.equal(dump.includes('3331234567'),false);assert.equal(dump.includes('333 1234567'),false);
 const person=(await h.store.query('SELECT * FROM open_identities'))[0];assert.match(person.phone_hash,/^[0-9a-f]{64}$/);assert.notEqual(person.phone_cipher,E164);
 // un'altra app: altra identità, altro id, altro hash; niente nel portale della prima
 const t=await setup(h,'chairs','Altra chiesa');await configure(h,'chairs');
 const other=await register(h,t,idp);const first=(await h.store.query("SELECT * FROM open_identities WHERE app_id='book'"))[0];
 assert.notEqual(other.subject,first.subject);assert.notEqual(other.localUserId,first.local_user_id);
 const hashes=(await h.store.query('SELECT phone_hash FROM open_identities')).map((r:any)=>r.phone_hash);assert.equal(new Set(hashes).size,2);
 assert.equal(idp.users.size,2);
 const bookSession=(await register(h,s,idp));
 const portal=await h.request('/v1/me','GET',undefined,{Authorization:`Bearer ${bookSession.session.accessToken}`});
 assert.deepEqual((portal.body.applications||[]).map((a:any)=>a.appId),['book']);
 }finally{await h.close();}
});

test('Non-escalation: nessun ruolo admin/technician, nessun accesso ad altre app, installazioni o funzioni',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 const t=await setup(h,'chairs','Altra chiesa');await configure(h,'chairs');
 const person=await register(h,s,idp);
 // 1. mai ruoli EULAB: il token non porta ruoli e le pagine admin sono vietate
 const adminCall=await h.request('/v1/overview','GET',undefined,{Authorization:`Bearer ${person.session.accessToken}`});assert.equal(adminCall.status,403);
 assert.equal((await h.request('/v1/applications/book/open-registration','GET',undefined,{Authorization:`Bearer ${person.session.accessToken}`})).status,403);
 // 2. un provider che assegnasse ruoli EULAB per default: registrazione rifiutata e utente cancellato
 const victim=await start(h,s,'+39 340 0000001','Intruso');const evil=idp.verifier.last('+393400000001')!.code;
 const realRequest=idp.calls.length;h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  if(path==='/users'&&method==='POST'){return {body:null,location:'http://sso/users/'+randomUUID()};}
  if(path.endsWith('/role-mappings/realm/composite'))return {body:[{name:'eulab-admin'}]};
  idp.calls.push({path,method});return {body:null};
 });
 assert.equal((await verify(h,victim.body.challengeId,evil)).status,403);assert(idp.calls.length>realRequest&&idp.calls.some(c=>c.method==='DELETE'));
 assert.equal((await h.store.query("SELECT count(*)::int AS n FROM open_identities"))[0].n,1,'nessuna identità creata');
 // 3. altra app e altra installazione: nessun accesso
 const other=await h.request('/v1/access','GET',undefined,asGuest(t,person.session));assert.equal(other.body.canLogin,false);assert.equal(other.body.reason,'membership_disabled');assert.deepEqual(other.body.functions,[]);
 assert.equal((await h.request('/v1/authorize','POST',{installationId:t.installationId,permission:'book.create'},asGuest(t,person.session))).body.allowed,false);
 assert.equal((await h.store.query('SELECT 1 FROM local_links WHERE installation_id=$1',[t.installationId])).length,0);
 // 4. anche se qualcuno gli assegnasse a mano permessi non apribili o un collegamento ad altra app, access() nega
 const role=(await h.store.query('SELECT id FROM roles WHERE open_guest AND app_id=$1',['book']))[0].id;
 await h.store.query("INSERT INTO role_permissions VALUES($1,'book','admin.manage'),($1,'book','users.read')",[role]);
 const tampered=(await h.request('/v1/access','GET',undefined,asGuest(s,person.session))).body;
 assert.deepEqual(tampered.functions.map((f:any)=>f.key).sort(),[...OPEN].sort());
 for(const permission of ['admin.manage','users.read'])assert.deepEqual((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission},asGuest(s,person.session))).body,{allowed:false,reason:'open_registration_scope'});
 assert.equal((await h.request('/v1/users','GET',undefined,asGuest(s,person.session))).status,403);
 const foreignRole=randomUUID();
 await h.store.query("INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,'chairs','Gestore')",[foreignRole,t.customer.id]);
 await h.store.query("INSERT INTO role_permissions VALUES($1,'chairs','book.create')",[foreignRole]).catch(()=>{});
 await h.store.query('INSERT INTO memberships VALUES($1,$2,true)',[person.subject,t.customer.id]);await h.store.query('INSERT INTO assignments VALUES($1,$2,\'chairs\',$3)',[person.subject,t.customer.id,foreignRole]);
 await h.store.query('INSERT INTO local_links VALUES($1,$2,$3)',[t.installationId,'forzato',person.subject]);
 await h.store.query("INSERT INTO role_permissions VALUES($1,'chairs','admin.manage')",[foreignRole]);
 const forced=(await h.request('/v1/access','GET',undefined,asGuest(t,person.session))).body;assert.equal(forced.canLogin,false);assert.deepEqual(forced.functions,[]);
 assert.equal((await h.request('/v1/authorize','POST',{installationId:t.installationId,permission:'admin.manage'},asGuest(t,person.session))).body.allowed,false);
 // 5. con la registrazione spenta anche chi è già dentro perde l'accesso; le sessioni non si riprendono
 await configure(h,'book',OPEN,false);
 const off=(await h.request('/v1/access','GET',undefined,asGuest(s,person.session))).body;assert.equal(off.canLogin,false);assert.equal(off.reason,'open_registration_inactive');
 assert.equal((await h.injectRequest('/v1/open-registration/resume','POST',{deviceToken:person.deviceToken},{'Content-Type':'application/json'})).status,401);
 assert.equal((await start(h,s)).status,403);
 }finally{await h.close();}
});

test('Funzioni apribili: solo permessi attivi del catalogo, ruolo Ospite riallineato',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 const cfg=(await h.request('/v1/applications/book/open-registration')).body;assert.deepEqual([cfg.enabled,cfg.functions,cfg.dailyCap],[false,[],50]);assert.equal(cfg.available.length,5);
 assert.equal((await configure(h,'book',['book.create','nope'])).status,400);
 assert.equal((await configure(h,'book',[],true)).status,400);
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:OPEN,dailyCap:-1})).status,400);
 assert.equal((await h.request('/v1/applications/ghost/open-registration','PUT',{enabled:false,functions:[],dailyCap:1})).status,404);
 await configure(h);const person=await register(h,s,idp);
 await configure(h,'book',['book.mine']);
 assert.deepEqual((await h.store.query('SELECT permission_key FROM role_permissions rp JOIN roles r ON r.id=rp.role_id WHERE r.open_guest')).map((r:any)=>r.permission_key),['book.mine']);
 assert.deepEqual((await h.request('/v1/access','GET',undefined,asGuest(s,person.session))).body.functions.map((f:any)=>f.key),['book.mine']);
 assert((await h.store.query("SELECT 1 FROM audit WHERE action='open_registration.config'")).length>=2);
 }finally{await h.close();}
});

test('Origine, installazione e licenza: start rifiuta ciò che non è dell’app',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 const bad=await h.injectRequest('/v1/open-registration/start','POST',{appId:'book',installationId:s.installationId,name:'Maria',phone:PHONE},{'Content-Type':'application/json',Origin:'https://evil.example'});assert.equal(bad.status,403);
 assert.equal((await start(h,{...s,installationId:randomUUID()})).status,403);
 assert.equal((await start(h,{...s,appId:'chairs'})).status,403);
 assert.equal((await start(h,s,'12345')).status,400);assert.equal((await start(h,s,PHONE,' ')).status,400);assert.equal((await start(h,s,PHONE,'Maria',{extra:1})).status,400);
 await h.request('/v1/licenses','PUT',{customerId:s.customer.id,appId:'book',state:'suspended',expiresAt:null,features:[],reason:'Stop'});
 assert.equal((await start(h,s)).status,403);assert.equal(idp.verifier.sent.length,0);
 }finally{await h.close();}
});

test('Senza verificatore configurato o con invio fallito nessun codice resta in giro',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 h.setPhoneVerifier(null);assert.equal((await start(h,s)).status,503);
 h.setPhoneVerifier({send:async()=>{throw new Error('rete');}});assert.equal((await start(h,s)).status,503);
 assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_challenges'))[0].n,0);
 void idp;
 }finally{await h.close();}
});

test('Se la sessione non si ottiene il codice resta valido e non nasce nulla di incompleto',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 h.setIdentitySession(async()=>{throw new Error('SSO giù');});
 const a=await start(h,s);const code=idp.verifier.last()!.code;
 assert.equal((await verify(h,a.body.challengeId,code)).status,500);
 assert.equal((await h.store.query('SELECT count(*)::int AS n FROM open_identities'))[0].n,0);assert.equal((await h.store.query('SELECT consumed_at FROM open_challenges'))[0].consumed_at,null);
 h.setIdentitySession(async(subject:string)=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 assert.equal((await verify(h,a.body.challengeId,code)).status,200);assert.equal(idp.users.size,1,'utente SSO recuperato, non duplicato');
 }finally{await h.close();}
});

test('Amministrazione: elenco con numero mascherato, blocca e cancella (identità e numero)',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await configure(h);
 const maria=await register(h,s,idp);const luca=await register(h,s,idp,'+39 340 1112223','Luca Bianchi');
 const list=(await h.request('/v1/applications/book/open-registration/people')).body;
 assert.equal(list.total,2);assert.deepEqual(list.items.map((p:any)=>p.displayName),['Luca Bianchi','Maria Rossi']);
 assert.equal(list.items[1].phoneMasked,'+39•••••••567');assert.equal(JSON.stringify(list).includes('3331234567'),false);assert.equal(list.items[1].installationId,s.installationId);
 assert.equal((await h.request('/v1/applications/book/open-registration/people?search=luca')).body.total,1);
 assert.equal((await h.request('/v1/applications/chairs/open-registration/people')).status,404);
 // blocca: accesso, ripresa e nuova registrazione negati; sblocca: tutto torna
 assert.equal((await h.request(`/v1/applications/book/open-registration/people/${maria.subject}`,'PUT',{blocked:true})).status,200);
 assert.equal(idp.users.get(maria.subject).enabled,false);assert(idp.calls.some(c=>c.path===`/users/${maria.subject}/logout`));
 assert.equal((await h.request('/v1/access','GET',undefined,asGuest(s,maria.session))).body.canLogin,false);
 assert.equal((await h.injectRequest('/v1/open-registration/resume','POST',{deviceToken:maria.deviceToken},{'Content-Type':'application/json'})).status,401);
 const sentBefore=idp.verifier.sent.length;const again=await start(h,s);assert.equal(again.status,200,'start non rivela il blocco');assert.equal(idp.verifier.sent.length,sentBefore+1);
 assert.equal((await verify(h,again.body.challengeId,idp.verifier.last()!.code)).status,400);
 assert.equal((await h.request(`/v1/applications/book/open-registration/people/${maria.subject}`,'PUT',{blocked:false})).status,200);
 assert.equal((await h.request('/v1/access','GET',undefined,asGuest(s,luca.session))).body.canLogin,true);
 // cancella: sparisce ovunque, compreso il provider; il numero può registrarsi di nuovo da zero
 const dropped=await h.request(`/v1/applications/book/open-registration/people/${luca.subject}`,'DELETE');assert.equal(dropped.status,200);
 assert(!idp.users.has(luca.subject));
 for(const table of ['open_identities','identities','memberships','assignments','local_links','open_devices'])assert.equal((await h.store.query(`SELECT 1 FROM ${table} WHERE subject=$1`,[luca.subject])).length,0,table);
 assert.equal((await h.request(`/v1/applications/book/open-registration/people/${luca.subject}`,'DELETE')).status,404);
 assert.equal((await h.request('/v1/applications/book/open-registration/people')).body.total,1);
 const back=await register(h,s,idp,'+39 340 1112223','Luca Bianchi');assert.notEqual(back.subject,luca.subject);
 assert((await h.store.query("SELECT 1 FROM audit WHERE action='open_registration.delete'")).length===1);
 }finally{await h.close();}
});

test('Le identità aperte non compaiono nell’elenco delle identità gestite a mano',async()=>{
 const h=await harness();try{
 const service=new IdentitiesService({} as any);
 service.request=async(path:string)=>{
  if(path.startsWith('/users?'))return {body:[{id:'1',username:'mario',enabled:true,attributes:{}},{id:'2',username:'op_abc',enabled:true,attributes:{eulab_open_app:['book']}}],location:null};
  return {body:[],location:null};
 };
 assert.deepEqual((await service.list()).map(u=>u.username),['mario']);
 }finally{await h.close();}
});

test('Sessione senza password: scambio di token del client server, audience connect-api',async()=>{
 const h=await harness();const realFetch=globalThis.fetch;try{
 process.env.OIDC_IDENTITY_ADMIN_SECRET='segreto-di-prova';
 let seen:URLSearchParams|undefined;
 const jwt=(claims:object)=>'x.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.y';
 const tok=jwt({sub:'sub-1',realm_access:{roles:['default-roles-eulab']}});
 globalThis.fetch=(async(input:any,options:any={})=>{if(String(input).endsWith('/protocol/openid-connect/token')){seen=new URLSearchParams(options.body);return Response.json({access_token:tok,expires_in:300});}return realFetch(input,options);}) as any;
 const identities=(enabled:boolean)=>{const service=new IdentitiesService({} as any);service.request=async()=>({body:{id:'sub-1',enabled,attributes:{eulab_open_app:['book']}},location:null});return service;};
 const session=await identities(true).sessionFor('sub-1');
 assert.deepEqual(session,{accessToken:tok,expiresIn:300});
 assert.equal(seen!.get('grant_type'),'urn:ietf:params:oauth:grant-type:token-exchange');assert.equal(seen!.get('requested_subject'),'sub-1');assert.equal(seen!.get('audience'),'connect-api');assert.equal(seen!.get('client_id'),'connect-identity-admin');
 globalThis.fetch=(async()=>new Response('no',{status:403})) as any;
 await assert.rejects(()=>identities(true).sessionFor('sub-1'),/Sessione non disponibile/);
 // Keycloak concede lo scambio anche a un utente disabilitato: lo si ferma prima, senza chiamare lo scambio.
 let exchanged=false;globalThis.fetch=(async()=>{exchanged=true;return Response.json({access_token:'tok'});}) as any;
 await assert.rejects(()=>identities(false).sessionFor('sub-1'),/Identità disabilitata/);assert.equal(exchanged,false);
 }finally{globalThis.fetch=realFetch;delete process.env.OIDC_IDENTITY_ADMIN_SECRET;await h.close();}
});
