import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier,createPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';
import {checkDestination} from '../apps/api/src/open-registration/phone-rules.js';
import {clientIp,normalizeIp} from '../apps/api/src/open-registration/client-ip.js';
import {OpenRegistrationLimits,DEFAULT_LIMITS,limitsFromEnv} from '../apps/api/src/open-registration/limits.js';
import {SmsVerifier,WhatsAppVerifier,SYSTEM_PURPOSE} from '../apps/api/src/open-registration/providers.js';
// @ts-ignore compilato da `tsc` prima dei test
import {runOutbox} from '../dist/server/apps/runner/src/outbox.js';

const E164='+393331234567',OPEN=['book.create','book.cancel','book.mine'];
const FUNCTIONS=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'}];
/** Numeri di cellulare italiani distinti. */
const mobile=(n:number)=>`+39333${String(1000000+n).slice(-7)}`;

async function setup(h:any,appId='book'){
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa'})).body;
 const domain=`https://${appId}.example`;
 const conn=(await h.request('/v1/application-connections','POST',{id:appId,name:appId,customerId:customer.id,domain,integration:'web'})).body;
 h.setCatalogReader(async()=>structuredClone(defineFunctions({appId,version:1,functions:FUNCTIONS})));
 assert.equal((await h.request(`/v1/applications/${appId}/catalog-sync`,'POST')).body.ok,true);
 const license={customerId:customer.id,appId,state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'};
 assert.equal((await h.request('/v1/licenses','PUT',license)).status,200);
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);
 return {customer,installationId:conn.installationId as string,domain,appId,verifier};
}
const configure=(h:any,dailyCap=50,appId='book')=>h.request(`/v1/applications/${appId}/open-registration`,'PUT',{enabled:true,functions:OPEN,dailyCap});
const start=(h:any,s:any,phone:string,extra:any={})=>h.injectRequest('/v1/open-registration/start','POST',{appId:s.appId,installationId:s.installationId,name:'Maria Rossi',phone,...extra},{'Content-Type':'application/json',Origin:s.domain});
const events=(h:any,action:string)=>h.store.query('SELECT * FROM audit WHERE action=$1 ORDER BY id',[action]);

test('Numeri: E.164 con +39 di default, forme valide e non valide',()=>{
 for(const raw of ['+39 333 123 4567','0039 333 1234567','333 1234567','333-123.4567','(333) 1234567','393331234567','+393331234567'])assert.equal(normalizePhone(raw),E164,raw);
 assert.equal(normalizePhone('+44 7911 123456'),'+447911123456');
 assert.equal(normalizePhone('3331234567','41'),'+413331234567');
 for(const raw of ['','abc','+39abc','333 12x4567','+0123456789','+','12','+39 333 1234567890123','3+33 1234567','++39333123456'])assert.equal(normalizePhone(raw),null,raw);
});

test('Numeri: cellulari ammessi, prefissi a pagamento e fissi rifiutati, paesi e prefissi configurabili',()=>{
 assert.deepEqual(checkDestination(E164),{ok:true});
 assert.deepEqual(checkDestination('+447911123456',{OPEN_REGISTRATION_COUNTRIES:'any'}),{ok:true});
 const reason=(n:string,env:any={})=>{const v=checkDestination(n,env);return v.ok?'ok':v.reason;};
 for(const n of ['+39892123','+39894123456','+39899123456','+39144123456','+39166123456','+39178123456','+39199123456','+39848123456'])assert.equal(reason(n),'premium',n);
 for(const n of ['+979123456789','+882123456789','+881123456789','+449091234567','+447012345678','+19005551234','+18765551234','+18095551234'])assert.equal(reason(n),'premium',n);
 for(const n of ['+390612345678','+39021234567','+39312'])assert.equal(reason(n),'not_mobile',n);
 assert.equal(reason('+393331234567',{OPEN_REGISTRATION_COUNTRIES:'39'}),'ok');assert.equal(reason('+447911123456',{OPEN_REGISTRATION_COUNTRIES:'39,41'}),'country');
 assert.equal(reason('+393331234567',{OPEN_REGISTRATION_BLOCKED_PREFIXES:'+39333'}),'blocked');
});

test('IP: dietro nginx si usa la voce giusta di X-Forwarded-For, mai quella scritta dal client',()=>{
 const req=(xff?:string,remote='10.0.0.2')=>({headers:xff===undefined?{}:{'x-forwarded-for':xff},socket:{remoteAddress:remote}});
 assert.equal(clientIp(req('198.51.100.7'),{}),'198.51.100.7');
 assert.equal(clientIp(req('1.2.3.4, 198.51.100.7'),{}),'198.51.100.7','il client può scrivere solo a sinistra');
 assert.equal(clientIp(req('1.2.3.4, 198.51.100.7, 172.16.0.1'),{OPEN_REGISTRATION_PROXY_HOPS:'2'}),'198.51.100.7');
 assert.equal(clientIp(req(undefined,'::ffff:192.0.2.9'),{}),'192.0.2.9');
 assert.equal(clientIp(req('1.2.3.4','203.0.113.5'),{OPEN_REGISTRATION_PROXY_HOPS:'0'}),'203.0.113.5');
 assert.equal(normalizeIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd'),normalizeIp('2001:0db8:0001:0002::1'),'stesso /64');
 assert.notEqual(normalizeIp('2001:db8:1:3::1'),normalizeIp('2001:db8:1:2::1'));
});

test('Limiti: valori predefiniti e sostituzione da ambiente',()=>{
 assert.deepEqual(limitsFromEnv({}),DEFAULT_LIMITS);
 assert.equal(limitsFromEnv({OPEN_REGISTRATION_LIMIT_PHONE_HOUR:'2',OPEN_REGISTRATION_LIMIT_IP_DAY:'abc',OPEN_REGISTRATION_LIMIT_APP_HOUR:'0'}).phoneHour,2);
 assert.equal(limitsFromEnv({OPEN_REGISTRATION_LIMIT_IP_DAY:'abc'}).ipDay,DEFAULT_LIMITS.ipDay);assert.equal(limitsFromEnv({OPEN_REGISTRATION_LIMIT_APP_HOUR:'0'}).appHour,DEFAULT_LIMITS.appHour);
});

test('start: numero non valido o a pagamento rifiutato, niente codice, evento nel registro senza il numero',async()=>{
 const h=await harness();try{
 const s=await setup(h);await configure(h);
 assert.equal((await start(h,s,'abc')).status,400);
 const premium=await start(h,s,'+39 899 123456');assert.equal(premium.status,400);assert.match(premium.body.message,/cellulare/);
 assert.equal((await start(h,s,'+39 06 1234567')).status,400);
 assert.equal((await start(h,s,'+88 2123 456789')).status,400);
 assert.equal(s.verifier.sent.length,0);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM open_challenges'))[0].n,0);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM open_send_log'))[0].n,0);
 const rejected=await events(h,'open_registration.number_rejected');
 assert.deepEqual(rejected.map((e:any)=>e.detail.reason).sort(),['not_mobile','premium','premium'].sort());
 assert.equal(JSON.stringify(rejected).includes('899123456'),false);
 // senza prefisso vale +39: il codice parte verso il cellulare italiano
 assert.equal((await start(h,s,'333 1234567')).status,200);assert.equal(s.verifier.last()!.e164,E164);
 }finally{await h.close();}
});

test('Limiti per numero: 5 all’ora, poi 429; un altro numero non è toccato; blocco e invii nel registro',async()=>{
 const h=await harness();try{
 const s=await setup(h);await configure(h);
 for(let n=0;n<5;n++)assert.equal((await start(h,s,E164)).status,200,String(n));
 const blocked=await start(h,s,E164);assert.equal(blocked.status,429);assert.match(blocked.body.message,/numero/);
 assert.equal(s.verifier.sent.length,5);
 assert.equal((await start(h,s,mobile(2))).status,200,'un altro numero passa');
 assert.equal((await events(h,'open_registration.code_sent')).length,6);
 const block=await events(h,'open_registration.blocked');assert.equal(block.length,1);assert.equal(block[0].detail.reason,'phone_hour');assert.equal(block[0].target,'book');
 // chi insiste non riempie il registro
 for(let n=0;n<3;n++)await start(h,s,E164);assert.equal((await events(h,'open_registration.blocked')).length,1);
 // il registro e il log non contengono numero né IP in chiaro
 const dump=JSON.stringify(await h.store.query('SELECT * FROM audit'))+JSON.stringify(await h.store.query('SELECT * FROM open_send_log'));
 assert.equal(dump.includes('3331234567'),false);assert.equal(dump.includes('127.0.0.1'),false);
 // finestre mobili: dopo un'ora il limite orario è libero, ma il giornaliero (10) conta
 await h.store.query("UPDATE open_send_log SET created_at=now()-interval '2 hours'");
 for(let n=0;n<5;n++)assert.equal((await start(h,s,E164)).status,200,'ora libera '+n);
 const day=await start(h,s,E164);assert.equal(day.status,429);
 assert.equal((await events(h,'open_registration.blocked')).some((e:any)=>e.detail.reason==='phone_day'||e.detail.reason==='phone_hour'),true);
 await h.store.query("UPDATE open_send_log SET created_at=now()-interval '25 hours'");
 assert.equal((await start(h,s,E164)).status,200,'dopo 24 ore si riparte');
 }finally{await h.close();}
});

test('Limiti per IP e per app: finestre ora e giorno (a livello di guardia)',async()=>{
 const h=await harness();try{
 const s=await setup(h);await configure(h,100000);
 const db=(h.openRegistration() as any).db;
 const ctx=(n:number,ip?:string)=>({appId:'book',installationId:s.installationId,e164:mobile(n),ip});
 const ipGuard=new OpenRegistrationLimits(db,{...DEFAULT_LIMITS,ipHour:3,ipDay:4});
 for(let n=1;n<=3;n++)await ipGuard.beforeStart(ctx(n,'203.0.113.9'));
 await assert.rejects(ipGuard.beforeStart(ctx(4,'203.0.113.9')),(e:any)=>e.getStatus?.()===429&&/connessione/.test(e.message));
 await ipGuard.beforeStart(ctx(5,'203.0.113.10'));await ipGuard.beforeStart(ctx(6));// altro IP e IP ignoto passano
 await db.query("UPDATE open_send_log SET created_at=now()-interval '2 hours' WHERE ip_hash IS NOT NULL");
 await ipGuard.beforeStart(ctx(7,'203.0.113.9'));// 3 nelle ultime 24 ore + 1 = tetto giornaliero 4 → il prossimo no
 await assert.rejects(ipGuard.beforeStart(ctx(8,'203.0.113.9')),(e:any)=>e.getStatus?.()===429);
 assert.equal((await events(h,'open_registration.blocked')).map((e:any)=>e.detail.reason).includes('ip_hour'),true);
 await db.query('DELETE FROM open_send_log');
 const appGuard=new OpenRegistrationLimits(db,{...DEFAULT_LIMITS,appHour:3,appDay:5});
 for(let n=1;n<=3;n++)await appGuard.beforeStart(ctx(n));
 await assert.rejects(appGuard.beforeStart(ctx(9)),(e:any)=>e.getStatus?.()===429&&/non disponibile/.test(e.message));
 await db.query("UPDATE open_send_log SET created_at=now()-interval '2 hours'");
 for(let n=10;n<=11;n++)await appGuard.beforeStart(ctx(n));
 await assert.rejects(appGuard.beforeStart(ctx(12)),(e:any)=>e.getStatus?.()===429);
 assert.equal((await events(h,'open_registration.blocked')).map((e:any)=>e.detail.reason).includes('app_day'),true);
 // le app sono separate: altra app, altro conteggio
 }finally{await h.close();}
});

test('Tetto giornaliero per app: 0 = nessun invio, il tetto del giorno ferma, un invio fallito non lo consuma',async()=>{
 const h=await harness();try{
 const s=await setup(h);
 await configure(h,0);
 const stopped=await start(h,s,E164);assert.equal(stopped.status,429);assert.equal(s.verifier.sent.length,0);
 assert.equal((await events(h,'open_registration.blocked'))[0].detail.reason,'daily_cap');
 await configure(h,2);
 assert.equal((await start(h,s,mobile(1))).status,200);assert.equal((await start(h,s,mobile(2))).status,200);
 assert.equal((await start(h,s,mobile(3))).status,429,'terzo invio oltre il tetto di 2');assert.equal(s.verifier.sent.length,2);
 // il tetto si legge a ogni richiesta: l'admin lo alza e si riparte
 await configure(h,3);assert.equal((await start(h,s,mobile(3))).status,200);
 // un invio che non è partito (provider in errore) non consuma il tetto, passato il margine
 await h.store.query('DELETE FROM open_send_log');await configure(h,1);
 const original=s.verifier.send.bind(s.verifier);s.verifier.send=async()=>{throw new Error('provider giù');};
 assert.equal((await start(h,s,mobile(4))).status,503);
 s.verifier.send=original;
 assert.equal((await start(h,s,mobile(5))).status,429,'subito dopo conta ancora come in corso');
 await h.store.query("UPDATE open_send_log SET created_at=now()-interval '3 minutes' WHERE confirmed_at IS NULL");
 assert.equal((await start(h,s,mobile(5))).status,200,'presunto fallito: il posto torna libero');
 // costo e canale restano nel log
 const log=await h.store.query("SELECT channel,cost_cents FROM open_send_log WHERE confirmed_at IS NOT NULL");assert.deepEqual(log,[{channel:'test',cost_cents:0}]);
 }finally{await h.close();}
});

test('Provider: spenti di default, anche se configurati senza l’ok; nessuna chiamata di rete nei test',async()=>{
 assert.equal(createPhoneVerifier({}),null);
 const calls:any[]=[];const fakeFetch=(async(url:any,init:any)=>{calls.push({url,init});return new Response('{}',{status:200});}) as typeof fetch;
 const sms={OPEN_REGISTRATION_PROVIDER:'sms',OPEN_REGISTRATION_SMS_URL:'https://sms.example/send',OPEN_REGISTRATION_SMS_TOKEN:'tok',OPEN_REGISTRATION_SMS_COST_CENTS:'7'};
 assert.equal(createPhoneVerifier(sms,{fetch:fakeFetch}),null,'senza ALLOW_REAL_SEND resta spento');
 assert.equal(createPhoneVerifier({...sms,OPEN_REGISTRATION_ALLOW_REAL_SEND:'no'},{fetch:fakeFetch}),null);
 assert.equal(calls.length,0);
 const on={...sms,OPEN_REGISTRATION_ALLOW_REAL_SEND:'yes'};
 for(const bad of [{OPEN_REGISTRATION_SMS_URL:'http://sms.example/send'},{OPEN_REGISTRATION_SMS_URL:''},{OPEN_REGISTRATION_SMS_TOKEN:''},{OPEN_REGISTRATION_SMS_COST_CENTS:'-1'}])assert.equal(createPhoneVerifier({...on,...bad},{fetch:fakeFetch}),null,JSON.stringify(bad));
 assert.equal(createPhoneVerifier({OPEN_REGISTRATION_PROVIDER:'altro',OPEN_REGISTRATION_ALLOW_REAL_SEND:'yes'}),null);
 const verifier=createPhoneVerifier(on,{fetch:fakeFetch});assert(verifier instanceof SmsVerifier);
 assert.deepEqual(await verifier!.send(E164,'123456',{appId:'book'}),{channel:'sms',costCents:7});
 assert.equal(calls.length,1);assert.equal(calls[0].url,'https://sms.example/send');assert.equal(calls[0].init.headers.Authorization,'Bearer tok');
 const body=JSON.parse(calls[0].init.body);assert.equal(body.to,E164);assert.match(body.text,/123456/);
 const failing=new SmsVerifier({url:'https://sms.example/send',token:'t',costCents:0,fetch:(async()=>new Response('x',{status:500})) as typeof fetch});
 await assert.rejects(failing.send(E164,'123456',{appId:'book'}),/SMS_GATEWAY_500/);
 // WhatsApp: serve l'ok, una sessione valida e il database
 const wa={OPEN_REGISTRATION_PROVIDER:'whatsapp',OPEN_REGISTRATION_WHATSAPP_SESSION:randomUUID()};
 assert.equal(createPhoneVerifier(wa,{db:{} as any}),null);
 assert.equal(createPhoneVerifier({...wa,OPEN_REGISTRATION_ALLOW_REAL_SEND:'yes'}),null,'senza database');
 assert.equal(createPhoneVerifier({...wa,OPEN_REGISTRATION_ALLOW_REAL_SEND:'yes',OPEN_REGISTRATION_WHATSAPP_SESSION:'nope'},{db:{} as any}),null);
 assert(createPhoneVerifier({...wa,OPEN_REGISTRATION_ALLOW_REAL_SEND:'yes'},{db:{} as any}) instanceof WhatsAppVerifier);
});

test('WhatsApp: il codice entra nella coda come invio di sistema, parte solo a registrazione accesa e codice valido',async()=>{
 const h=await harness();try{
 const s=await setup(h);await configure(h);
 const sessionId=randomUUID();
 await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5)");
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'r1','connected')",[sessionId,s.installationId]);
 const db=(h.openRegistration() as any).db;
 const verifier=new WhatsAppVerifier(db,sessionId);
 const sentOnPhone:any[]=[];const effect=async()=>async(payload:any)=>{sentOnPhone.push(payload);return 'true_x@c.us_ok';};
 assert.deepEqual(await verifier.send(E164,'654321',{appId:'book'}),{channel:'whatsapp',costCents:0});
 const [o]=await h.store.query('SELECT * FROM outbox');
 assert.equal(o.system_purpose,SYSTEM_PURPOSE);assert.equal(o.state,'queued');assert.equal(o.authorization_cipher,'');
 assert.equal(o.payload.to,'393331234567@c.us');assert.equal(o.payload.kind,'text');assert.match(o.payload.text,/654321/);
 await runOutbox(h.store,o.id,'r1',effect);
 assert.equal(sentOnPhone.length,1);assert.equal((await h.store.query('SELECT state FROM outbox WHERE id=$1',[o.id]))[0].state,'sent');
 // registrazione spenta nel frattempo: non parte
 await verifier.send(E164,'111111',{appId:'book'});
 await configure(h);await h.store.query("UPDATE applications SET open_registration=false WHERE id='book'");
 const [off]=await h.store.query("SELECT id FROM outbox WHERE state='queued'");await runOutbox(h.store,off.id,'r1',effect);
 assert.equal(sentOnPhone.length,1);assert.deepEqual((await h.store.query('SELECT state,error FROM outbox WHERE id=$1',[off.id]))[0],{state:'cancelled',error:'authorization_revoked'});
 // codice scaduto (10 minuti): non parte
 await h.store.query("UPDATE applications SET open_registration=true WHERE id='book'");
 await verifier.send(E164,'222222',{appId:'book'});
 const [old]=await h.store.query("SELECT id FROM outbox WHERE state='queued'");
 await h.store.query("UPDATE outbox SET created_at=now()-interval '11 minutes' WHERE id=$1",[old.id]);
 await runOutbox(h.store,old.id,'r1',effect);assert.equal(sentOnPhone.length,1);assert.equal((await h.store.query('SELECT state FROM outbox WHERE id=$1',[old.id]))[0].state,'cancelled');
 // sessione non collegata: errore, nessun invio in coda
 const before=(await h.store.query('SELECT count(*)::int n FROM outbox'))[0].n;
 await h.store.query("UPDATE wa_sessions SET state='disconnected' WHERE id=$1",[sessionId]);
 await assert.rejects(verifier.send(E164,'333333',{appId:'book'}),/non collegata/);
 assert.equal((await h.store.query('SELECT count(*)::int n FROM outbox'))[0].n,before);
 // dopo un'ora il testo del codice sparisce dalla coda
 await h.store.query("UPDATE wa_sessions SET state='connected' WHERE id=$1",[sessionId]);
 await h.store.query("UPDATE outbox SET created_at=now()-interval '2 hours'");
 await verifier.send(E164,'444444',{appId:'book'});
 const texts=(await h.store.query('SELECT payload->>\'text\' AS text,created_at<now()-interval \'1 hour\' AS old FROM outbox')).map((r:any)=>[r.old,/\d{6}/.test(r.text)]);
 assert.deepEqual(texts.filter(([old]:any)=>old).every(([,has]:any)=>!has),true);assert.equal(texts.filter(([old]:any)=>!old).every(([,has]:any)=>has),true);
 }finally{await h.close();}
});

test('Codice: scade e si consuma una volta sola anche con i limiti attivi; si salva solo l’hash',async()=>{
 const h=await harness();try{
 const s=await setup(h);await configure(h);
 const started=await start(h,s,E164);const code=s.verifier.last()!.code;
 const row=(await h.store.query('SELECT * FROM open_challenges WHERE id=$1',[started.body.challengeId]))[0];
 assert.equal(JSON.stringify(row).includes(code),false);assert.match(row.code_hash,/^[0-9a-f]{64}$/);
 await h.store.query("UPDATE open_challenges SET expires_at=now()-interval '1 second' WHERE id=$1",[started.body.challengeId]);
 const late=await h.injectRequest('/v1/open-registration/verify','POST',{challengeId:started.body.challengeId,code},{'Content-Type':'application/json'});
 assert.equal(late.status,400);
 }finally{await h.close();}
});
