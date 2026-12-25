import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';
import {checkDestination} from '../apps/api/src/open-registration/phone-rules.js';
import {WhatsAppVerifier,SYSTEM_PURPOSE,isRegistrationCodeText} from '../apps/api/src/open-registration/providers.js';
import {hash,seal} from '../apps/api/src/security.js';
import {IdentitiesService} from '../apps/api/src/identities.service.js';
import {LINK_LIMIT_PER_HOUR,DEVICE_ROTATION_GRACE_SECONDS} from '../apps/api/src/open-registration/open-registration.service.js';
// @ts-ignore compilati da `tsc` prima dei test
import {runOutbox} from '../dist/server/apps/runner/src/outbox.js';
// @ts-ignore compilato da `tsc` prima dei test
import {recordMessage} from '../dist/server/apps/runner/src/message-record.js';
// @ts-ignore compilato da `tsc` prima dei test
import {RegistrationCodeFilter} from '../dist/server/apps/runner/src/registration-ack.js';

// Correzioni EUL-2250 (verdetto di EUL-2248, voci 3, 4, 5, 6, 7, 9, 10, 11, 13): un test per voce.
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
const dumpOf=async(h:any)=>JSON.stringify([await h.store.query('SELECT * FROM outbox'),await h.store.query('SELECT * FROM events'),await h.store.query('SELECT * FROM deliveries')]);

test('Voce 3 · il numero non resta in outbox, events, deliveries né nei webhook dopo l’invio; nessun message.sent; il messaggio non entra nell’archivio',async()=>{
 const h=await harness();try{
 const s=await setup(h);const sessionId=randomUUID();
 await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 await h.store.query("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,'https://hook.example/x','x')",[randomUUID(),s.installationId]);
 const verifier=new WhatsAppVerifier((h.openRegistration() as any).db,sessionId);
 const sent:any[]=[];const effect=async()=>async(payload:any)=>{sent.push(payload);return 'true_x@c.us_ok';};
 await verifier.send(E164,'654321',{appId:'book'});
 const [o]=await h.store.query('SELECT * FROM outbox');assert.equal(o.payload.to,RECIPIENT);
 await runOutbox(h.store,o.id,'r1',effect);
 assert.equal(sent.length,1);assert.equal(sent[0].to,RECIPIENT,'il telefono riceve il codice');
 const after=(await h.store.query('SELECT state,payload FROM outbox WHERE id=$1',[o.id]))[0];
 assert.equal(after.state,'sent');assert.equal(after.payload.to,'[numero rimosso]');assert.equal(after.payload.text,'[codice rimosso]');
 assert.equal((await h.store.query("SELECT count(*)::int n FROM events WHERE kind='message.sent'"))[0].n,0);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM deliveries'))[0].n,0);
 let dump=await dumpOf(h);assert.equal(dump.includes('393331234567'),false);assert.equal(dump.includes('654321'),false);
 // anche un invio annullato (registrazione spenta) non lascia il numero
 await verifier.send(E164,'111111',{appId:'book'});await h.store.query("UPDATE applications SET open_registration=false WHERE id='book'");
 const [off]=await h.store.query("SELECT id FROM outbox WHERE state='queued'");await runOutbox(h.store,off.id,'r1',effect);
 assert.equal((await h.store.query('SELECT state FROM outbox WHERE id=$1',[off.id]))[0].state,'cancelled');
 dump=await dumpOf(h);assert.equal(dump.includes('393331234567'),false);assert.equal(dump.includes('111111'),false);
 // un invio ordinario (non di registrazione) continua a emettere message.sent: la regola vale solo per i codici
 await h.store.query("INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,state,system_purpose) VALUES($1,$2,$3,'k','h',$4,'a','','sent',NULL)",[randomUUID(),s.installationId,sessionId,JSON.stringify({kind:'text',to:'393339999999@c.us',text:'ciao'})]);
 assert.equal((await h.store.query("SELECT payload->>'to' AS to FROM outbox WHERE system_purpose IS NULL"))[0].to,'393339999999@c.us');
 // il messaggio del codice, visto dal telefono, non si archivia né si gira ai webhook
 assert.equal(isRegistrationCodeText('EULAB · il tuo codice di verifica è 123456\nVale 10 minuti.'),true);assert.equal(isRegistrationCodeText('ciao'),false);
 await recordMessage(null as any,null as any,{archive_id:randomUUID()},{id:'m1',chatId:RECIPIENT,fromMe:true,type:'chat',body:'EULAB · il tuo codice di verifica è 123456\nVale 10 minuti.'},true);
 }finally{await h.close();}
});

test('Voce 3 · remove() cancella anche le righe collegate rimaste in outbox, events e deliveries',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);const other=await register(h,s,idp,'+39 340 1112223','Luca Bianchi');
 const person=await register(h,s,idp);
 const sessionId=randomUUID();await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 const endpoint=randomUUID();await h.store.query("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,'https://hook.example/x','x')",[endpoint,s.installationId]);
 // righe come le scriveva il comportamento precedente (numero in chiaro), per due persone
 for(const [to,key] of [[RECIPIENT,'a'],['393401112223@c.us','b']]){
  const outbox=randomUUID(),event=randomUUID();
  await h.store.query("INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,state,system_purpose) VALUES($1,$2,$3,$4,'h',$5,'open-registration:book','','sent',$6)",[outbox,s.installationId,sessionId,key,JSON.stringify({kind:'text',to,text:'x'}),SYSTEM_PURPOSE]);
  await h.store.query("INSERT INTO events(id,installation_id,session_id,kind,payload) VALUES($1,$2,$3,'message.sent',$4)",[event,s.installationId,sessionId,JSON.stringify({outboxId:outbox,recipientId:to})]);
  await h.store.query('INSERT INTO deliveries(id,event_id,endpoint_id) VALUES($1,$2,$3)',[randomUUID(),event,endpoint]);
 }
 const removed=await h.request(`/v1/applications/book/open-registration/people/${person.subject}`,'DELETE');assert.equal(removed.status,200,JSON.stringify(removed.body));
 const dump=await dumpOf(h);assert.equal(dump.includes('393331234567'),false);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM outbox'))[0].n,1,'resta solo la riga dell’altra persona');
 assert.equal((await h.store.query('SELECT count(*)::int n FROM events'))[0].n,1);assert.equal((await h.store.query('SELECT count(*)::int n FROM deliveries'))[0].n,1);
 assert.equal(dump.includes('393401112223'),true);void other;
 }finally{await h.close();}
});

test('Voce 4 · link vede solo le persone dell’installazione chiamante, con limite per installazione e riga di audit',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const a=await setup(h);
 // secondo cliente della stessa app
 const customerB=(await h.request('/v1/customers','POST',{name:'Altra chiesa'})).body;
 const connB={installationId:randomUUID(),secret:'segreto-della-seconda-chiesa'};
 await h.store.query("INSERT INTO installations(id,customer_id,app_id,domain,secret_hash,description,integration,base_path,fallback_url,secret_cipher) VALUES($1,$2,'book','https://altra.example',$3,'altra','web','','https://altra.example/eulab/connect/functions',$4)",[connB.installationId,customerB.id,hash(connB.secret),seal(connB.secret)]);
 assert.equal((await h.request('/v1/licenses','PUT',a.license(customerB.id))).status,200);
 const person=await register(h,a,idp);
 const link=(installationId:string,secret:string,phones:string[])=>h.injectRequest('/v1/open-registration/link','POST',{phones},{...json,'X-Installation-Id':installationId,'X-Installation-Secret':secret});
 assert.notEqual(connB.installationId,a.installationId);
 const first=await link(a.installationId,a.secret,[PHONE]);assert.equal(first.status,200,first.text);
 assert.deepEqual(first.body.items.map((i:any)=>i.localUserId),[person.localUserId]);
 const foreign=await link(connB.installationId,connB.secret,[PHONE]);assert.equal(foreign.status,200,foreign.text);
 assert.deepEqual(foreign.body.items.map((i:any)=>i.localUserId),[null],'l’altro cliente della stessa app non la vede');
 const audit=await h.store.query("SELECT target,detail FROM audit WHERE action='open_registration.link' ORDER BY id");
 assert.equal(audit.length,2);assert.equal(JSON.stringify(audit).includes('3331234567'),false,'nel registro mai i numeri');assert.equal(audit[0].detail.requested,1);
 for(let i=2;i<=LINK_LIMIT_PER_HOUR;i++)assert.equal((await link(a.installationId,a.secret,[PHONE])).status,200);
 assert.equal((await link(a.installationId,a.secret,[PHONE])).status,429,'oltre il limite orario');
 assert.equal((await link(connB.installationId,connB.secret,[PHONE])).status,200,'il limite è per installazione');
 }finally{await h.close();}
});

test('Voce 5 · resume applica gli stessi controlli di verify (membro, revoca, licenza, flag, blocco) e risponde 401',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);const person=await register(h,s,idp);
 let token=person.deviceToken as string;
 const ok=async()=>{const r=await resume(h,token);assert.equal(r.status,200,r.text);token=r.body.deviceToken;};
 const denied=async(why:string)=>{const r=await resume(h,token);assert.equal(r.status,401,why);};
 await ok();
 // il cliente disattiva la persona
 await h.store.query('UPDATE memberships SET enabled=false WHERE subject=$1',[person.subject]);await denied('membro disattivato');
 await h.store.query('UPDATE memberships SET enabled=true WHERE subject=$1',[person.subject]);await ok();
 // il cliente revoca l'accesso all'app
 await h.store.query("INSERT INTO app_access_revocations(subject,customer_id,app_id,revoked_by) VALUES($1,$2,'book','test')",[person.subject,s.customer.id]);await denied('accesso revocato');
 await h.store.query('DELETE FROM app_access_revocations WHERE subject=$1',[person.subject]);await ok();
 // collegamento all'installazione tolto
 await h.store.query('DELETE FROM local_links WHERE subject=$1',[person.subject]);await denied('senza collegamento');
 await h.store.query('INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,$2,$3)',[s.installationId,person.localUserId,person.subject]);await ok();
 // licenza sospesa o scaduta
 await h.store.query("UPDATE licenses SET state='suspended' WHERE app_id='book'");await denied('licenza sospesa');
 await h.store.query("UPDATE licenses SET state='active',expires_at=now()-interval '1 day' WHERE app_id='book'");await denied('licenza scaduta');
 await h.store.query("UPDATE licenses SET expires_at=NULL WHERE app_id='book'");await ok();
 // flag spento o nessuna funzione apribile
 await h.store.query("UPDATE applications SET open_registration=false WHERE id='book'");await denied('flag spento');
 await h.store.query("UPDATE applications SET open_registration=true,open_registration_functions='[]'::jsonb WHERE id='book'");await denied('nessuna funzione apribile');
 await h.store.query("UPDATE applications SET open_registration_functions=$1::jsonb WHERE id='book'",[JSON.stringify(OPEN)]);await ok();
 // installazione disabilitata
 await h.store.query('UPDATE installations SET enabled=false WHERE id=$1',[s.installationId]);await denied('installazione disabilitata');
 }finally{await h.close();}
});

test('Voce 6 · sessionFor richiede eulab_open_app e rifiuta un token con ruoli eulab-* o di un altro soggetto',async()=>{
 const h=await harness();const realFetch=globalThis.fetch;try{
 process.env.OIDC_IDENTITY_ADMIN_SECRET='segreto-di-prova';
 const jwt=(claims:object)=>'x.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.y';
 let exchanged=0,claims:object={sub:'sub-1',realm_access:{roles:['default-roles-eulab']}};
 globalThis.fetch=(async(input:any,options:any={})=>{if(String(input).endsWith('/protocol/openid-connect/token')){exchanged++;return Response.json({access_token:jwt(claims),expires_in:300});}return realFetch(input,options);}) as any;
 const as=(attributes:any)=>{const service=new IdentitiesService({} as any);service.request=async()=>({body:{id:'sub-1',enabled:true,attributes},location:null});return service;};
 // utente EULAB qualunque (senza l'attributo): niente scambio
 for(const attributes of [undefined,{},{eulab_open_app:[]},{eulab_open_app:['']}])await assert.rejects(()=>as(attributes).sessionFor('sub-1'),/non consentita/);
 assert.equal(exchanged,0,'senza l’attributo lo scambio non parte nemmeno');
 // l'attributo c'è, ma il token scambiato porta ruoli EULAB
 for(const roles of [['eulab-admin'],['default-roles-eulab','eulab-technician']]){claims={sub:'sub-1',realm_access:{roles}};await assert.rejects(()=>as({eulab_open_app:['book']}).sessionFor('sub-1'),/non consentita/);}
 // token di un altro soggetto
 claims={sub:'altro',realm_access:{roles:[]}};await assert.rejects(()=>as({eulab_open_app:['book']}).sessionFor('sub-1'),/non consentita/);
 // identità aperta regolare
 claims={sub:'sub-1',realm_access:{roles:['default-roles-eulab','offline_access']}};
 assert.equal((await as({eulab_open_app:['book']}).sessionFor('sub-1')).expiresIn,300);
 }finally{globalThis.fetch=realFetch;delete process.env.OIDC_IDENTITY_ADMIN_SECRET;await h.close();}
});

test('Voce 7 · senza OPEN_REGISTRATION_COUNTRIES ammessa solo l’Italia; «any» è una scelta esplicita',()=>{
 const reason=(n:string,env:any={})=>{const v=checkDestination(n,env);return v.ok?'ok':v.reason;};
 assert.equal(reason(E164),'ok');assert.equal(reason(E164,{OPEN_REGISTRATION_COUNTRIES:''}),'ok');
 for(const n of ['+447911123456','+212612345678','+4915112345678','+14155550123'])assert.equal(reason(n),'country',n);
 assert.equal(reason('+4915112345678',{OPEN_REGISTRATION_COUNTRIES:'39,49'}),'ok');
 assert.equal(reason('+4915112345678',{OPEN_REGISTRATION_COUNTRIES:'any'}),'ok');
});

test('Voce 9 · il documento operativo spiega la dipendenza da DATA_ENCRYPTION_KEY: backup, perdita e rotazione',()=>{
 const doc=readFileSync('docs/OPERAZIONI.md','utf8');
 const section=doc.slice(doc.indexOf('## Chiave dei dati della registrazione aperta'));
 assert(section.length>200&&doc.includes('## Chiave dei dati della registrazione aperta'));
 for(const word of ['DATA_ENCRYPTION_KEY','phone_hash','phone_cipher','Backup','Perdita','Rotazione'])assert(section.includes(word),word);
});

const CODE_BODY='EULAB · il tuo codice di verifica è 123456\nVale 10 minuti. Non condividerlo con nessuno.';
const insertCodeOutbox=(h:any,s:any,sessionId:string,o:{to:string,providerId?:string|null,state?:string,key?:string})=>h.store.query("INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,state,provider_id,system_purpose) VALUES($1,$2,$3,$4,'h',$5,'open-registration:book','',$6,$7,$8)",[randomUUID(),s.installationId,sessionId,o.key??randomUUID(),JSON.stringify({kind:'text',to:o.to,text:'x'}),o.state??'sent',o.providerId??null,SYSTEM_PURPOSE]);

test('Voce 3 · message.ack: il runner non emette l’ack di un codice di verifica (id con il numero), né per chiave né per id completo; gli altri messaggi sì',async()=>{
 const h=await harness();try{
 const s=await setup(h);const sessionId=randomUUID();
 await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 const emitted:any[]=[];
 // lo stesso percorso di main.ts: se isCode è vero l'ack non va a events/deliveries/webhook/realtime
 const onAck=async(filter:any,ack:any)=>{if(await filter.isCode(h.store,sessionId,ack))return;emitted.push(ack);};
 // 1 · il messaggio del codice è visto dal telefono, poi arriva l'ack: id completo (oggetto) e chiave nuda
 const f=new RegistrationCodeFilter();
 f.note({id:{_serialized:`true_${RECIPIENT}_3EB0CODE0000000001`},fromMe:true,type:'chat',body:CODE_BODY});
 await onAck(f,{id:{_serialized:`true_${RECIPIENT}_3EB0CODE0000000001`},ack:2,to:RECIPIENT});
 await onAck(f,{id:'3EB0CODE0000000001',ack:3});
 assert.equal(emitted.length,0,'nessun ack del codice');
 // un messaggio ordinario (stesso numero) resta com’è
 await onAck(f,{id:`true_${RECIPIENT}_3EB0PLAIN000000009`,ack:2});
 assert.equal(emitted.length,1);
 // 2 · dopo un riavvio la memoria è vuota: vale l'id dell'invio in outbox (anche per la chiave nuda)
 await insertCodeOutbox(h,s,sessionId,{to:'[numero rimosso]',providerId:`true_${RECIPIENT}_3EB0CODE0000000002`});
 const restarted=new RegistrationCodeFilter();
 await onAck(restarted,{id:'3EB0CODE0000000002',ack:3});await onAck(restarted,{id:`true_${RECIPIENT}_3EB0CODE0000000002`,ack:1});
 assert.equal(emitted.length,1);
 // 3 · l'ack arriva prima che l'invio abbia registrato l'id: un codice in invio ora trattiene gli ack sconosciuti
 await insertCodeOutbox(h,s,sessionId,{to:RECIPIENT,state:'sending'});
 await onAck(new RegistrationCodeFilter(),{id:`true_${RECIPIENT}_3EB0CODE0000000003`,ack:1});
 assert.equal(emitted.length,1);
 await h.store.query("UPDATE outbox SET state='sent' WHERE state='sending'");
 await onAck(new RegistrationCodeFilter(),{id:`true_${RECIPIENT}_3EB0PLAIN000000010`,ack:1});
 assert.equal(emitted.length,2,'finito l’invio, gli altri ack tornano a passare');
 // 4 · un errore del database non fa passare l'ack
 await assert.rejects(new RegistrationCodeFilter().isCode({query:async()=>{throw new Error('db');}} as any,sessionId,{id:'3EB0CODE0000000004',ack:1}));
 // un ack senza id non porta alcun messaggio
 assert.equal(await new RegistrationCodeFilter().isCode(h.store,sessionId,{ack:1}),false);
 // il runner usa davvero il filtro: ogni message.ack passa da isCode, e i messaggi visti dal telefono da note
 const main=readFileSync(new URL('../apps/runner/src/main.ts',import.meta.url),'utf8');
 assert.match(main,/onAck\([^\n]*codes\.isCode\(db,id,ack\)[^\n]*'message\.ack'/);assert.match(main,/onAnyMessage\(m=>\{codes\.note\(m\)/);
 assert.equal((main.match(/'message\.ack'/g)||[]).length,1,'un solo punto emette message.ack');
 // un messaggio ricevuto con lo stesso testo non è un nostro codice
 const g=new RegistrationCodeFilter();g.note({id:'3EB0SPOOF000000005',fromMe:false,type:'chat',body:CODE_BODY});
 assert.equal(await g.isCode(h.store,sessionId,{id:'3EB0SPOOF000000005',ack:1}),false);
 }finally{await h.close();}
});

test('Voce 3 · message.ack: remove() cancella gli ack (e le deliveries) dei codici di quella persona e la chiave in outbox con il numero',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);await register(h,s,idp,'+39 340 1112223','Luca Bianchi');
 const person=await register(h,s,idp);
 const sessionId=randomUUID();await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 const endpoint=randomUUID();await h.store.query("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,'https://hook.example/x','x')",[endpoint,s.installationId]);
 const OTHER='393401112223@c.us';
 // codice della persona (riga già ripulita, ma con l'id del provider), codice dell'altra persona, messaggio ordinario alla stessa persona
 await insertCodeOutbox(h,s,sessionId,{to:'[numero rimosso]',providerId:`true_${RECIPIENT}_3EB0CODE0000000001`});
 await insertCodeOutbox(h,s,sessionId,{to:'[numero rimosso]',providerId:`true_${OTHER}_3EB0CODE0000000002`});
 const ack=async(id:string,extra:object={})=>{const e=randomUUID();await h.store.query("INSERT INTO events(id,installation_id,session_id,kind,payload) VALUES($1,$2,$3,'message.ack',$4)",[e,s.installationId,sessionId,JSON.stringify({id,ack:2,...extra})]);await h.store.query('INSERT INTO deliveries(id,event_id,endpoint_id) VALUES($1,$2,$3)',[randomUUID(),e,endpoint]);};
 await ack(`true_${RECIPIENT}_3EB0CODE0000000001`);await ack('3EB0CODE0000000001',{to:RECIPIENT}); // ack del codice, completo e con la sola chiave + numero
 await ack(`true_${OTHER}_3EB0CODE0000000002`);                                                      // codice dell'altra persona
 await ack(`true_${RECIPIENT}_3EB0PLAIN000000009`);                                                  // messaggio ordinario, non è un codice
 const removed=await h.request(`/v1/applications/book/open-registration/people/${person.subject}`,'DELETE');assert.equal(removed.status,200,JSON.stringify(removed.body));
 const acks=(await h.store.query("SELECT payload->>'id' AS id FROM events WHERE kind='message.ack' ORDER BY 1")).map((r:any)=>r.id);
 assert.deepEqual(acks,[`true_${OTHER}_3EB0CODE0000000002`,`true_${RECIPIENT}_3EB0PLAIN000000009`].sort(),'restano l’altra persona e il messaggio ordinario');
 assert.equal((await h.store.query('SELECT count(*)::int n FROM deliveries'))[0].n,2);
 const outboxIds=(await h.store.query('SELECT provider_id FROM outbox')).map((r:any)=>r.provider_id);
 assert.deepEqual(outboxIds,[`true_${OTHER}_3EB0CODE0000000002`]);
 }finally{await h.close();}
});

test('Voce 3 · i codici rimasti in coda oltre un’ora perdono il numero anche su verify, non solo al prossimo invio',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);const sessionId=randomUUID();
 await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 const r=await start(h,s,'+39 340 5550001');assert.equal(r.status,200,r.text);
 await insertCodeOutbox(h,s,sessionId,{to:RECIPIENT,state:'queued'});await insertCodeOutbox(h,s,sessionId,{to:'393401112223@c.us',state:'queued'});
 await h.store.query("UPDATE outbox SET created_at=now()-interval '2 hours' WHERE payload->>'to'=$1",[RECIPIENT]);
 const bad=await h.injectRequest('/v1/open-registration/verify','POST',{challengeId:r.body.challengeId,code:'000000'},json);assert.equal(bad.status,400);
 const rows=await h.store.query('SELECT payload->>\'to\' AS "to",created_at<now()-interval \'1 hour\' AS old FROM outbox');
 assert.equal(rows.some((x:any)=>x.to===RECIPIENT),false,'la riga vecchia non tiene più il numero');
 assert.equal(rows.some((x:any)=>x.to==='393401112223@c.us'),true,'quella recente resta com’è (può ancora partire)');void idp;
 }finally{await h.close();}
});

test('Voce 10 · le sfide non completate si cancellano dopo poche ore, anche su verify',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);
 const abandoned=async(phone:string)=>{const r=await start(h,s,phone);assert.equal(r.status,200,r.text);return r.body.challengeId as string;};
 const old=await abandoned('+39 340 1000001');
 await h.store.query("UPDATE open_challenges SET expires_at=now()-interval '4 hours' WHERE id=$1",[old]);
 const recent=await abandoned('+39 340 1000002');
 await h.store.query("UPDATE open_challenges SET expires_at=now()-interval '1 hour' WHERE id=$1",[recent]);
 // start: la sfida scaduta da 4 ore sparisce (nome e numero cifrato compresi), quella di un'ora fa no
 const fresh=await abandoned('+39 340 1000003');
 const ids=(await h.store.query('SELECT id FROM open_challenges')).map((r:any)=>r.id);
 assert.equal(ids.includes(old),false);assert.equal(ids.includes(recent),true);assert.equal(ids.includes(fresh),true);
 // verify: anche con un codice sbagliato pulisce
 await h.store.query("UPDATE open_challenges SET expires_at=now()-interval '5 hours' WHERE id=$1",[recent]);
 assert.equal((await h.injectRequest('/v1/open-registration/verify','POST',{challengeId:fresh,code:'000000'},json)).status,400);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM open_challenges WHERE id=$1',[recent]))[0].n,0);
 void idp;
 }finally{await h.close();}
});

test('Voce 11 · il token del dispositivo cambia a ogni resume; il vecchio vale pochi minuti, poi non più',async()=>{
 const h=await harness();try{
 const idp=fakeIdentityProvider(h);const s=await setup(h);const person=await register(h,s,idp);
 const first=await resume(h,person.deviceToken);assert.equal(first.status,200,first.text);
 const t1=first.body.deviceToken as string;assert.notEqual(t1,person.deviceToken);
 assert(Date.parse(first.body.deviceTokenExpiresAt)-Date.now()>170*86_400_000,'il nuovo token vale altri 180 giorni');
 // il vecchio è limitato a pochi minuti (due schede, risposta persa), non più 180 giorni
 const [oldRow]=await h.store.query("SELECT expires_at FROM open_devices WHERE token_hash=$1",[hash(person.deviceToken)]);
 assert(Date.parse(oldRow.expires_at)-Date.now()<=DEVICE_ROTATION_GRACE_SECONDS*1000+2000);
 const second=await resume(h,person.deviceToken);assert.equal(second.status,200,'ancora dentro la tolleranza');
 // passata la tolleranza il vecchio non vale più (un furto è rilevabile: chi usa un token ruotato riceve 401)
 await h.store.query("UPDATE open_devices SET expires_at=now()-interval '1 second' WHERE token_hash=$1",[hash(person.deviceToken)]);
 assert.equal((await resume(h,person.deviceToken)).status,401);
 assert.equal((await resume(h,t1)).status,200,'l’ultimo token ricevuto continua a valere');
 // logout revoca il token corrente
 const t2=(await resume(h,second.body.deviceToken)).body.deviceToken;
 assert.equal((await h.injectRequest('/v1/open-registration/logout','POST',{deviceToken:t2},json)).status,200);assert.equal((await resume(h,t2)).status,401);
 }finally{await h.close();}
});

test('Voce 13 · l’informativa: il testo da pubblicare è in docs/REGISTRAZIONE-APERTA.md',()=>{
 const doc=readFileSync('docs/REGISTRAZIONE-APERTA.md','utf8');
 const section=doc.slice(doc.indexOf("## Testo per l'informativa"));
 assert(doc.includes("## Testo per l'informativa"));
 for(const word of ['telefono','WhatsApp','10 minuti','180 giorni','cancell','cronologia'])assert(section.includes(word),word);
});
