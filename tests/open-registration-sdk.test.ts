import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {ConnectOpenRegistration,OpenRegistrationError} from '../packages/sdk/src/open-registration.js';
import {TestPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';

const PHONE='333 1234567',E164=normalizePhone(PHONE)!,OPEN=['book.create','book.cancel','book.mine'];
const FUNCTIONS=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'},{key:'admin.manage',name:'Gestione'}];
class MemoryStorage{private data=new Map<string,string>();getItem(k:string){return this.data.get(k)??null;}setItem(k:string,v:string){this.data.set(k,v);}removeItem(k:string){this.data.delete(k);}}

/** App «book» con registrazione aperta accesa, provider `test` e identità SSO finta; l'SDK parla con l'API vera via HTTP. */
async function setup(h:any){
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa'})).body,domain='https://book.example';
 const conn=(await h.request('/v1/application-connections','POST',{id:'book',name:'book',customerId:customer.id,domain,integration:'web'})).body;
 h.setCatalogReader(async()=>structuredClone(defineFunctions({appId:'book',version:1,functions:FUNCTIONS})));
 assert.equal((await h.request('/v1/applications/book/catalog-sync','POST')).body.ok,true);
 assert.equal((await h.request('/v1/licenses','PUT',{customerId:customer.id,appId:'book',state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'})).status,200);
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:OPEN,dailyCap:50})).status,200);
 const users=new Map<string,any>();
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  const [pathname,query='']=path.split('?');const user=pathname.match(/^\/users\/([^/]+)$/)?.[1];
  if(pathname==='/users'&&method==='POST'){if([...users.values()].some(u=>u.username===body.username))throw new ConflictException('presente');const id=randomUUID();users.set(id,{id,...body});return {body:null,location:'http://sso/users/'+id};}
  if(pathname==='/users'&&method==='GET'){const username=new URLSearchParams(query).get('username');return {body:[...users.values()].filter(u=>u.username===username)};}
  if(pathname.endsWith('/role-mappings/realm/composite'))return {body:[{name:'default-roles-eulab'}]};
  if(user&&method==='GET'){if(!users.has(user))throw new NotFoundException();return {body:users.get(user)};}
  if(user&&method==='DELETE'){users.delete(user);return {body:null};}
  return {body:null};
 });
 h.setIdentitySession(async(subject:string)=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);
 const apiUrl=await h.listen();
 const client=(storage:any=new MemoryStorage(),extra:any={})=>new ConnectOpenRegistration({apiUrl,appId:'book',installationId:conn.installationId,storage,...extra});
 return {client,verifier,domain,installationId:conn.installationId as string,secret:conn.secret as string,customerId:customer.id as string,apiUrl};
}

test('SDK registrazione aperta: nome + telefono → codice → sessione, poi resume senza codice, tempi misurati',async()=>{
 const h=await harness();try{
 const s=await setup(h),storage=new MemoryStorage(),sent=()=>s.verifier.sent.length;
 // Prima registrazione: tempo del software (invio, codice, verifica, prima chiamata autenticata). Il tempo umano e il recapito del codice si aggiungono.
 const first=s.client(storage),t0=performance.now();
 await first.start({name:' Maria Rossi ',phone:PHONE});assert.equal(sent(),1);
 const person=await first.verify(` ${s.verifier.last(E164)!.code.slice(0,3)} ${s.verifier.last(E164)!.code.slice(3)} `);
 const access=await first.request('/v1/access','GET',undefined,{Origin:s.domain});
 const elapsed=performance.now()-t0;
 assert(elapsed<60000,`prima registrazione ${elapsed} ms`);console.log(`[misura] prima registrazione (software): ${Math.round(elapsed)} ms`);
 assert.equal(person.displayName,'Maria Rossi');assert.equal(person.appId,'book');assert.equal(JSON.stringify(person).includes('3331234567'),false);assert.equal(first.person?.localUserId,person.localUserId);
 assert.equal(access.canLogin,true);assert.deepEqual(access.functions.map((f:any)=>f.key).sort(),[...OPEN].sort());
 const saved=JSON.parse(storage.getItem(`connect.open:${s.apiUrl}:${s.installationId}`)!);
 assert(saved.deviceToken.length>=20);assert.equal(JSON.stringify(saved).includes('3331234567'),false);
 const days=(Date.parse(saved.deviceTokenExpiresAt)-Date.now())/86400000;assert(days>179&&days<=180,`scadenza ${days}`);
 // Pagina ricaricata: stessa persona, nessun nuovo codice, tempo di resume
 const again=s.client(storage);assert.equal(again.hasDevice,true);assert.equal(again.person?.localUserId,person.localUserId);
 const t1=performance.now();const resumed=await again.resume();const resumeMs=performance.now()-t1;
 assert.equal(resumed?.localUserId,person.localUserId);assert.equal(sent(),1,'nessun codice alla seconda volta');console.log(`[misura] resume senza codice: ${Math.round(resumeMs)} ms`);
 assert.equal((await again.request('/v1/access','GET',undefined,{Origin:s.domain})).canLogin,true);
 }finally{await h.close();}
});

test('SDK registrazione aperta: il token di accesso si rinnova da solo, un 401 provoca un solo rinnovo',async()=>{
 const h=await harness();try{
 const s=await setup(h);let now=Date.now();let resumes=0;
 const counting:typeof fetch=async(input:any,init?:any)=>{if(String(input).endsWith('/resume'))resumes++;return fetch(input,init);};
 const c=s.client(new MemoryStorage(),{now:()=>now,fetch:counting});
 await c.start({name:'Maria',phone:PHONE});await c.verify(s.verifier.last(E164)!.code);
 const first=await c.accessToken();assert.equal(await c.accessToken(),first);assert.equal(resumes,0);
 now+=290_000; // mancano meno di 30 s alla scadenza dei 300 s
 const renewed=await c.accessToken();assert.equal(resumes,1);assert(renewed);
 // richieste in parallelo condividono un solo rinnovo
 now+=290_000;await Promise.all([c.accessToken(),c.accessToken(),c.accessToken()]);assert.equal(resumes,2);
 // 401 dal server: un rinnovo e un nuovo tentativo
 let calls=0;const flaky:typeof fetch=async(input:any,init?:any)=>{if(String(input).endsWith('/v1/access')&&calls++===0)return new Response('{"message":"scaduto"}',{status:401});if(String(input).endsWith('/resume'))resumes++;return fetch(input,init);};
 const d=s.client(new MemoryStorage(),{fetch:flaky,storage:undefined});
 await d.start({name:'Maria',phone:PHONE});await d.verify(s.verifier.last(E164)!.code);const before=resumes;
 assert.equal((await d.request('/v1/access','GET',undefined,{Origin:s.domain})).canLogin,true);assert.equal(resumes,before+1);
 }finally{await h.close();}
});

test('SDK registrazione aperta: nuovo dispositivo = stesso numero e nuovo codice, stessa identità; l’uscita revoca il dispositivo',async()=>{
 const h=await harness();try{
 const s=await setup(h);
 const phoneA=new MemoryStorage(),a=s.client(phoneA);await a.start({name:'Maria',phone:PHONE});const person=await a.verify(s.verifier.last(E164)!.code);
 // telefono nuovo: storage vuoto, resume non può nulla, si rifà start sullo stesso numero
 const b=s.client(new MemoryStorage());assert.equal(b.hasDevice,false);assert.equal(await b.resume(),null);
 await b.start({name:'Maria R.',phone:'+39 333 123 4567'});assert.equal(s.verifier.sent.length,2);
 const recovered=await b.verify(s.verifier.last(E164)!.code);
 assert.equal(recovered.subject,person.subject);assert.equal(recovered.localUserId,person.localUserId);
 // i due dispositivi convivono; uscire dal secondo non tocca il primo
 await b.signOut();assert.equal(b.hasDevice,false);assert.equal(b.person,null);
 assert.equal((await s.client(phoneA).resume())?.localUserId,person.localUserId);
 // dopo signOut il token del secondo dispositivo non vale più
 const c=s.client(new MemoryStorage());await c.start({name:'Maria',phone:PHONE});await c.verify(s.verifier.last(E164)!.code);
 const token=(c as any).memoryDevice.deviceToken;await c.signOut();
 const raw=await fetch(s.apiUrl+'/v1/open-registration/resume',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({deviceToken:token})});assert.equal(raw.status,401);
 }finally{await h.close();}
});

test('SDK registrazione aperta: blocco dell’admin → resume dimentica il dispositivo; errori leggibili',async()=>{
 const h=await harness();try{
 const s=await setup(h),storage=new MemoryStorage(),c=s.client(storage);
 await assert.rejects(()=>c.verify('123456'),(e:any)=>e instanceof OpenRegistrationError&&e.code==='no_pending_registration');
 await assert.rejects(()=>c.start({name:'Maria',phone:'abc'}),(e:any)=>e.code==='invalid_input');
 await c.start({name:'Maria',phone:PHONE});
 await assert.rejects(()=>c.verify('12 34'),(e:any)=>e.code==='invalid_code'&&e.status===0);
 const wrong=s.verifier.last(E164)!.code==='000000'?'111111':'000000';
 await assert.rejects(()=>c.verify(wrong),(e:any)=>e.code==='invalid_code'&&/Codice non valido/.test(e.message));
 const person=await c.verify(s.verifier.last(E164)!.code);
 assert.equal((await h.request(`/v1/applications/book/open-registration/people/${person.subject}`,'PUT',{blocked:true})).status,200);
 assert.equal(await s.client(storage).resume(),null);assert.equal(storage.getItem(`connect.open:${s.apiUrl}:${s.installationId}`),null);
 // registrazione spenta per l'app → inactive
 assert.equal((await h.request('/v1/applications/book/open-registration','PUT',{enabled:false,functions:OPEN,dailyCap:50})).status,200);
 await assert.rejects(()=>s.client().start({name:'Maria',phone:PHONE}),(e:any)=>e.code==='inactive'&&e.status===403);
 }finally{await h.close();}
});

test('SDK registrazione aperta: errori di rete e del server non cancellano il dispositivo',async()=>{
 const calls:string[]=[];let mode:'ok'|'down'|'429'|'500'|'401'='ok';
 const fake:typeof fetch=async(input:any)=>{calls.push(String(input));if(mode==='down')throw new TypeError('offline');
  if(mode==='429')return new Response('{"message":"Troppe richieste"}',{status:429});if(mode==='500')return new Response('<html>502</html>',{status:502});if(mode==='401')return new Response('{"message":"x"}',{status:401});
  return Response.json({subject:'s',localUserId:'op_1',displayName:'Maria',appId:'book',installationId:'i',session:{accessToken:'tok',tokenType:'Bearer',expiresIn:300},deviceToken:'d'.repeat(40),deviceTokenExpiresAt:new Date(Date.now()+86400000).toISOString()});};
 const storage=new MemoryStorage(),c=new ConnectOpenRegistration({apiUrl:'https://connect.example/',appId:'book',installationId:'i',storage,fetch:fake});
 await c.start({name:'M',phone:'1'}).catch(()=>{});mode='ok';(c as any).pending={challengeId:'x',startedAt:0};await c.verify('123456');assert(c.hasDevice);
 assert(calls.every(u=>u.startsWith('https://connect.example/v1/open-registration/')),'nessuna doppia barra');
 const reload=()=>new ConnectOpenRegistration({apiUrl:'https://connect.example/',appId:'book',installationId:'i',storage,fetch:fake});
 for(const [m,code] of [['down','network'],['429','too_many_requests'],['500','unavailable']] as const){mode=m;await assert.rejects(()=>reload().resume(),(e:any)=>e.code===code);assert(reload().hasDevice,`${m}: dispositivo conservato`);}
 mode='401';assert.equal(await reload().resume(),null);assert.equal(reload().hasDevice,false);
 // dispositivo scaduto in locale: non si chiama nemmeno il server
 mode='ok';storage.setItem('connect.open:https://connect.example/:i',JSON.stringify({deviceToken:'d'.repeat(40),deviceTokenExpiresAt:new Date(Date.now()-1000).toISOString(),person:{localUserId:'op_1'}}));
 const n=calls.length;assert.equal(await reload().resume(),null);assert.equal(calls.length,n);
 // senza storage (solo memoria)
 const mem=new ConnectOpenRegistration({apiUrl:'https://connect.example',appId:'book',installationId:'i',storage:null,fetch:fake});(mem as any).pending={challengeId:'x',startedAt:0};await mem.verify('123456');assert.equal(mem.hasDevice,true);assert.equal((await mem.resume())?.localUserId,'op_1');
});

test('Passaggio dalla riserva: solo il backend dell’app ritrova gli identificativi opachi dei numeri che già conosce',async()=>{
 const h=await harness();try{
 const s=await setup(h);const c=s.client(new MemoryStorage());await c.start({name:'Maria',phone:PHONE});const person=await c.verify(s.verifier.last(E164)!.code);
 const server=(installationId:string,secret:string,body:any,extra:any={})=>h.injectRequest('/v1/open-registration/link','POST',body,{'Content-Type':'application/json','X-Installation-Id':installationId,'X-Installation-Secret':secret,...extra});
 const conn={installationId:s.installationId},secret=s.secret;assert(secret,'segreto dell’installazione');
 const ok=await server(conn.installationId,secret,{phones:['+39 333 1234567','333 7654321','non-un-numero']});
 assert.equal(ok.status,200,ok.text);
 assert.deepEqual(ok.body.items.map((i:any)=>i.localUserId),[person.localUserId,null,null]);assert.deepEqual(ok.body.items.map((i:any)=>i.phone),['+39 333 1234567','333 7654321','non-un-numero']);
 // dal browser (Origin) o con la sessione di un ospite: negato
 assert.equal((await server(conn.installationId,secret,{phones:[PHONE]},{Origin:'https://book.example'})).status,403);
 const guest=await h.injectRequest('/v1/open-registration/link','POST',{phones:[PHONE]},{'Content-Type':'application/json',Authorization:`Bearer ${await c.accessToken()}`,'X-Installation-Id':s.installationId,Origin:s.domain});assert.equal(guest.status,403);
 assert.equal((await h.injectRequest('/v1/open-registration/link','POST',{phones:[PHONE]},{'Content-Type':'application/json'})).status,401);
 assert.equal((await server(conn.installationId,secret,{phones:[]})).status,400);
 // un'altra app non vede le registrazioni di questa
 const other=(await h.request('/v1/application-connections','POST',{id:'altra',name:'altra',customerId:s.customerId,domain:'https://altra.example',integration:'web'})).body;
 assert.deepEqual((await server(other.installationId,other.secret,{phones:[PHONE]})).body.items.map((i:any)=>i.localUserId),[null]);
 }finally{await h.close();}
});

test('SDK registrazione aperta: storage che non scrive (modalità privata) → il dispositivo resta in memoria; storage svuotato altrove → dimenticato',async()=>{
 const fake:typeof fetch=async()=>Response.json({subject:'s',localUserId:'op_1',displayName:'Maria',appId:'book',installationId:'i',session:{accessToken:'tok',tokenType:'Bearer',expiresIn:300},deviceToken:'d'.repeat(40),deviceTokenExpiresAt:new Date(Date.now()+86400000).toISOString()});
 const broken={getItem(){throw new Error('SecurityError');},setItem(){throw new Error('QuotaExceededError');},removeItem(){throw new Error('SecurityError');}};
 const c=new ConnectOpenRegistration({apiUrl:'https://connect.example',appId:'book',installationId:'i',storage:broken,fetch:fake});
 (c as any).pending={challengeId:'x',startedAt:0};await c.verify('123456');assert.equal(c.hasDevice,true);assert.equal((await c.resume())?.localUserId,'op_1');
 // uscita da un'altra scheda: lo storage non ha più il dispositivo → resume non lo ritrova
 const storage=new MemoryStorage(),d=new ConnectOpenRegistration({apiUrl:'https://connect.example',appId:'book',installationId:'i',storage,fetch:fake});
 (d as any).pending={challengeId:'x',startedAt:0};await d.verify('123456');assert.equal(d.hasDevice,true);
 storage.removeItem('connect.open:https://connect.example:i');assert.equal(d.hasDevice,false);assert.equal(await d.resume(),null);
});
