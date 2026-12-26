import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';
import {hash} from '../apps/api/src/security.js';
import {CHALLENGE_KEEP_HOURS,CODE_TTL_MS,DEVICE_ROTATION_GRACE_SECONDS,AUDIT_KEEP_DAYS,ACCESS_LOG_KEEP_DAYS,RETENTION_DEFAULT_MONTHS} from '../apps/api/src/open-registration/open-registration.service.js';

// EUL-2353 · conservazione e cancellazione automatica della registrazione aperta, provate con un ORARIO SIMULATO:
// `sweep(at)` riceve l'istante «adesso» dal test, che lo sposta avanti di ore, giorni, mesi senza aspettare.
const PHONE='+39 333 1234567',E164='+393331234567',RECIPIENT='393331234567@c.us',OPEN=['book.create','book.cancel','book.mine'];
const FUNCTIONS=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'}];

async function setup(h:any){
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa'})).body;
 const domain='https://book.example';
 const conn=(await h.request('/v1/application-connections','POST',{id:'book',name:'book',customerId:customer.id,domain,integration:'web'})).body;
 h.setCatalogReader(async()=>structuredClone(defineFunctions({appId:'book',version:1,functions:FUNCTIONS})));
 assert.equal((await h.request('/v1/applications/book/catalog-sync','POST')).body.ok,true);
 const license=(customerId:string)=>({customerId,appId:'book',state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'});
 assert.equal((await h.request('/v1/licenses','PUT',license(customer.id))).status,200);
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:OPEN,dailyCap:50})).status,200);
 return {customer,installationId:conn.installationId as string,secret:conn.secret as string,domain,appId:'book',license};
}
function fakeIdentityProvider(h:any){
 const users=new Map<string,any>();
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  const [pathname,query='']=path.split('?');const user=pathname.match(/^\/users\/([^/]+)$/)?.[1];
  if(pathname==='/users'&&method==='POST'){if([...users.values()].some(u=>u.username===body.username))throw new ConflictException('presente');const id=randomUUID();users.set(id,{id,...body});return {body:null,location:'http://sso/users/'+id};}
  if(pathname==='/users'&&method==='GET'){const username=new URLSearchParams(query).get('username');return {body:[...users.values()].filter(u=>u.username===username)};}
  if(/\/role-mappings\/realm\/composite$/.test(pathname))return {body:[{name:'default-roles-eulab'}]};
  if(user&&method==='GET'){if(!users.has(user))throw new NotFoundException();return {body:users.get(user)};}
  if(user&&method==='PUT'){users.set(user,{...users.get(user),...body});return {body:null};}
  if(user&&method==='DELETE'){if(!users.delete(user))throw new NotFoundException();return {body:null};}
  return {body:null};
 });
 h.setIdentitySession(async(subject:string)=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);return {users,verifier};
}
const json={'Content-Type':'application/json'};
const start=(h:any,s:any,phone=PHONE,name='Maria Rossi')=>h.injectRequest('/v1/open-registration/start','POST',{appId:s.appId,installationId:s.installationId,name,phone},{...json,Origin:s.domain});
async function register(h:any,s:any,idp:any,phone=PHONE,name='Maria Rossi'){
 const started=await start(h,s,phone,name);assert.equal(started.status,200,started.text);
 const done=await h.injectRequest('/v1/open-registration/verify','POST',{challengeId:started.body.challengeId,code:idp.verifier.last(normalizePhone(phone)!)!.code},json);assert.equal(done.status,200,done.text);return done.body;
}
const resume=(h:any,deviceToken:string)=>h.injectRequest('/v1/open-registration/resume','POST',{deviceToken},json);

const HOUR=3_600_000,DAY=24*HOUR,MONTH=30.5*DAY;
const later=(ms:number)=>new Date(Date.now()+ms);
const count=async(h:any,sql:string,args:unknown[]=[])=>(await h.store.query(sql,args)).length;
const traces=async(h:any,subject:string,phoneHash:string)=>({
 open_identities:await count(h,'SELECT 1 FROM open_identities WHERE subject=$1',[subject]),
 identities:await count(h,'SELECT 1 FROM identities WHERE subject=$1',[subject]),
 memberships:await count(h,'SELECT 1 FROM memberships WHERE subject=$1',[subject]),
 assignments:await count(h,'SELECT 1 FROM assignments WHERE subject=$1',[subject]),
 local_links:await count(h,'SELECT 1 FROM local_links WHERE subject=$1',[subject]),
 open_devices:await count(h,'SELECT 1 FROM open_devices WHERE subject=$1',[subject]),
 open_challenges:await count(h,'SELECT 1 FROM open_challenges WHERE phone_hash=$1',[phoneHash]),
 open_send_log:await count(h,'SELECT 1 FROM open_send_log WHERE phone_hash=$1',[phoneHash]),
 audit_su_persona:await count(h,"SELECT 1 FROM audit WHERE target=$1 AND action LIKE 'open_registration.%' AND action NOT LIKE 'open_registration.delete%'",[subject]),
});
const ZERO={open_identities:0,identities:0,memberships:0,assignments:0,local_links:0,open_devices:0,open_challenges:0,open_send_log:0,audit_su_persona:0};

test('Sfide non completate: nome e numero cifrato spariscono a tempo, senza start né verify (orologio simulato)',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);void idp;
 const r=await start(h,s,'+39 340 1000001','Anna Verdi');assert.equal(r.status,200,r.text);
 const sweep=(ms:number)=>h.openRegistration().sweep(later(ms));
 // il codice vale 10 minuti; poi la sfida resta CHALLENGE_KEEP_HOURS ore e sparisce da sola
 const limit=CODE_TTL_MS+CHALLENGE_KEEP_HOURS*HOUR;
 await sweep(limit-60_000);assert.equal(await count(h,'SELECT 1 FROM open_challenges'),1,'poco prima del limite c’è ancora');
 const out=await sweep(limit+60_000);assert.equal(out.challenges,1);
 assert.equal(await count(h,'SELECT 1 FROM open_challenges'),0,'oltre il limite non resta né nome né numero');
 assert(CHALLENGE_KEEP_HOURS<=3,'poche ore');
 }finally{await h.close();}
});

test('Token del dispositivo: ruota a ogni resume, il vecchio vale 5 minuti e poi la pulizia lo toglie',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);const person=await register(h,s,idp);
 const first=await resume(h,person.deviceToken);assert.equal(first.status,200,first.text);
 assert.notEqual(first.body.deviceToken,person.deviceToken,'il token cambia a ogni resume');
 assert.equal(DEVICE_ROTATION_GRACE_SECONDS,300,'il vecchio vale 5 minuti');
 const [old]=await h.store.query('SELECT expires_at FROM open_devices WHERE token_hash=$1',[hash(person.deviceToken)]);
 assert(Date.parse(old.expires_at)-Date.now()<=300_000+2000);
 const [fresh]=await h.store.query('SELECT expires_at FROM open_devices WHERE token_hash=$1',[hash(first.body.deviceToken)]);
 assert(Date.parse(fresh.expires_at)-Date.now()>179*DAY,'il nuovo vale 180 giorni');
 await h.openRegistration().sweep(later(2*HOUR));
 assert.equal(await count(h,'SELECT 1 FROM open_devices WHERE token_hash=$1',[hash(person.deviceToken)]),0,'il vecchio token è cancellato dopo la tolleranza');
 assert.equal(await count(h,'SELECT 1 FROM open_devices WHERE token_hash=$1',[hash(first.body.deviceToken)]),1);
 }finally{await h.close();}
});

test('Scadenza dei dati inattivi: 12 mesi di default, valore del pannello per app; chi è attivo resta (orologio simulato)',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 assert.equal((await h.request('/v1/applications/book/open-registration')).body.retentionMonths,RETENTION_DEFAULT_MONTHS);
 assert.equal(RETENTION_DEFAULT_MONTHS,12);
 const maria=await register(h,s,idp,'+39 333 1234567','Maria Rossi');
 const luca=await register(h,s,idp,'+39 340 1112223','Luca Bianchi');
 const hashes=Object.fromEntries((await h.store.query('SELECT subject,phone_hash FROM open_identities')).map((r:any)=>[r.subject,r.phone_hash]));
 const before=await traces(h,maria.subject,hashes[maria.subject]);assert(before.open_identities===1&&before.open_devices>=1&&before.audit_su_persona>=1);
 // 11 mesi dopo: nessuno è scaduto
 assert.equal((await h.openRegistration().sweep(later(11*MONTH))).inactive,0);
 // Luca torna al decimo mese (ultimo accesso simulato), Maria no
 await h.store.query('UPDATE open_identities SET last_seen_at=$2 WHERE subject=$1',[luca.subject,later(10*MONTH)]);
 const out=await h.openRegistration().sweep(later(13*MONTH));
 assert.equal(out.inactive,1,'solo Maria è inattiva da più di 12 mesi');
 assert.deepEqual(await traces(h,maria.subject,hashes[maria.subject]),ZERO,'di Maria non resta niente');
 assert(!idp.users.has(maria.subject),'cancellata anche dal servizio di accesso');
 assert.equal((await traces(h,luca.subject,hashes[luca.subject])).open_identities,1,'Luca è attivo e resta');
 assert.equal((await resume(h,maria.deviceToken)).status,401);
 assert.equal((await h.store.query("SELECT detail FROM audit WHERE action='open_registration.delete' AND target=$1",[maria.subject]))[0].detail.reason,'inactive');
 // valore del pannello: 6 mesi → Luca (ultimo accesso al decimo mese) scade al sedicesimo
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:OPEN,dailyCap:50,retentionMonths:6})).body.retentionMonths,6);
 assert.equal((await h.openRegistration().sweep(later(15*MONTH))).inactive,0);
 assert.equal((await h.openRegistration().sweep(later(17*MONTH))).inactive,1);
 assert.deepEqual(await traces(h,luca.subject,hashes[luca.subject]),ZERO);
 // valori fuori scala rifiutati
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:OPEN,dailyCap:50,retentionMonths:0})).status,400);
 // il numero può registrarsi di nuovo da zero
 const back=await register(h,s,idp,'+39 333 1234567','Maria Rossi');assert.notEqual(back.subject,maria.subject);
 }finally{await h.close();}
});

test('«Cancella i miei dati»: un tocco dal dispositivo, tutto sparisce, anche le tracce nel registro tecnico',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 const maria=await register(h,s,idp);const luca=await register(h,s,idp,'+39 340 1112223','Luca Bianchi');
 const hashes=Object.fromEntries((await h.store.query('SELECT subject,phone_hash FROM open_identities')).map((r:any)=>[r.subject,r.phone_hash]));
 assert.equal((await h.injectRequest('/v1/open-registration/forget','POST',{deviceToken:'x'.repeat(40)},json)).status,401,'token sconosciuto');
 // dopo un resume il token corrente è quello nuovo
 const current=(await resume(h,maria.deviceToken)).body.deviceToken;
 const done=await h.injectRequest('/v1/open-registration/forget','POST',{deviceToken:current},json);
 assert.equal(done.status,200,done.text);assert.deepEqual(done.body,{removed:true});
 assert.deepEqual(await traces(h,maria.subject,hashes[maria.subject]),ZERO);
 assert(!idp.users.has(maria.subject));
 for(const token of [current,maria.deviceToken])assert.equal((await resume(h,token)).status,401);
 assert.equal((await h.injectRequest('/v1/open-registration/forget','POST',{deviceToken:current},json)).status,401,'una seconda volta non c’è più niente');
 // la riga di cancellazione resta (senza numero né nome); Luca non è toccato
 assert.equal(await count(h,"SELECT 1 FROM audit WHERE action='open_registration.delete' AND target=$1",[maria.subject]),1);
 assert.equal(JSON.stringify(await h.store.query('SELECT * FROM audit')).includes('3331234567'),false);
 assert.equal((await traces(h,luca.subject,hashes[luca.subject])).open_identities,1);
 }finally{await h.close();}
});

test('Registro tecnico: iscrizioni e accessi 90 giorni, ricerche dei nomi un anno, cancellazioni restano',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 const maria=await register(h,s,idp);
 // chi cerca un nome lascia una riga: chi, cosa, quanti nomi ha visto; mai nomi né numeri
 const view=await h.request('/v1/applications/book/open-registration/people?search=maria');assert.equal(view.status,200);
 const [row]=await h.store.query("SELECT actor,target,detail FROM audit WHERE action='open_registration.people.view'");
 assert(row.actor&&row.actor!=='unknown');assert.equal(row.target,'book');assert.equal(row.detail.search,'maria');assert.equal(row.detail.shown,1);
 assert.equal(JSON.stringify(row).includes('Maria Rossi'),false);assert.equal(JSON.stringify(row).includes('3331234567'),false);
 const sweep=(ms:number)=>h.openRegistration().sweep(later(ms));
 const signins=()=>count(h,"SELECT 1 FROM audit WHERE action IN ('open_registration.signin','open_registration.create')");
 assert(await signins()>=1);
 await sweep((AUDIT_KEEP_DAYS-1)*DAY);assert(await signins()>=1,'a 89 giorni c’è ancora');
 await sweep((AUDIT_KEEP_DAYS+1)*DAY);assert.equal(await signins(),0,'a 91 giorni non resta traccia di quando la persona è entrata');
 assert.equal(await count(h,"SELECT 1 FROM audit WHERE action='open_registration.people.view'"),1,'la ricerca dei nomi si conserva più a lungo');
 await sweep((ACCESS_LOG_KEEP_DAYS+1)*DAY);assert.equal(await count(h,"SELECT 1 FROM audit WHERE action='open_registration.people.view'"),0);
 void maria;
 }finally{await h.close();}
});
