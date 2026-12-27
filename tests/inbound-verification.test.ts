import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {ConnectServer} from '../packages/sdk/src/server.js';
// @ts-ignore compilato da `tsc` prima dei test
import {recordMessage} from '../dist/server/apps/runner/src/message-record.js';

// EUL-2478: verifica in entrata. La persona scrive al numero WhatsApp un codice monouso; il backend dell'app viene a sapere
// da quale numero è arrivato, e nient'altro. Nessun messaggio reale: i messaggi sono passati a mano a `recordMessage`.
const NUMBER='390200000000';

async function installation(h:any,appId:string){
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa '+appId})).body,domain=`https://${appId}.example`;
 const conn=(await h.request('/v1/application-connections','POST',{id:appId,name:appId,customerId:customer.id,domain,integration:'web'})).body;
 assert.equal((await h.request('/v1/licenses','PUT',{customerId:customer.id,appId,state:'active',expiresAt:null,features:[],reason:'Collaudo'})).status,200);
 return {customer,installationId:conn.installationId as string,secret:conn.secret as string,domain,appId};
}
async function whatsapp(h:any,installationId:string,number=NUMBER){
 const id=randomUUID(),archive=randomUUID();
 await h.store.query("INSERT INTO runners(id,capacity) VALUES('r1',5) ON CONFLICT DO NOTHING");
 await h.store.query('INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,$3)',[archive,installationId,number]);
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,number,state) VALUES($1,$2,'r1',$3,$4,'connected')",[id,installationId,archive,number]);
 return {id,archive_id:archive,installation_id:installationId,bot_ready_at:0};
}
const settings=(h:any,s:any,body:any)=>h.request(`/v1/installations/${s.installationId}/inbound-verification`,'PUT',body);
const server=(s:any,extra:any={})=>({'Content-Type':'application/json','X-Installation-Id':s.installationId,'X-Installation-Secret':s.secret,...extra});
const create=(h:any,s:any,extra:any={})=>h.injectRequest('/v1/inbound-verification','POST',{},server(s,extra));
const result=(h:any,s:any,code:string)=>h.injectRequest('/v1/inbound-verification/result','POST',{code},server(s));
let sequence=0;
const message=(body:string,from='393331234567@c.us',extra:any={})=>({id:`false_${from}_${++sequence}`,type:'chat',fromMe:false,from,to:NUMBER+'@c.us',chatId:from,body,t:Math.floor(Date.now()/1000),...extra});
const receive=(h:any,session:any,m:any,botCalls:any[]=[])=>recordMessage(h.store,{receive:async(...args:any[])=>{botCalls.push(args);}},session,m,true);
const archived=(h:any)=>h.store.query('SELECT body FROM messages ORDER BY occurred_at');

/** Un'installazione accesa con il suo numero e un webhook (per controllare che i codici non ne escano). */
async function ready(h:any,appId='book'){
 const s=await installation(h,appId),session=await whatsapp(h,s.installationId);
 await h.store.query("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,'https://hook.example/x','x')",[randomUUID(),s.installationId]);
 const on=await settings(h,s,{enabled:true,sessionId:session.id});assert.equal(on.status,200,on.text);
 return {s,session};
}

test('Spenta di default: nessuna installazione la usa finché l’admin non la accende, e spegnendola si ferma',async()=>{
 const h=await harness();try{
  const s=await installation(h,'book'),session=await whatsapp(h,s.installationId);
  const state=await h.request(`/v1/installations/${s.installationId}/inbound-verification`);
  assert.deepEqual([state.status,state.body.enabled,state.body.sessionId],[200,false,null]);
  assert.equal((await create(h,s)).status,403);assert.equal((await result(h,s,'EULAB-ABCDEFGH')).status,403);
  assert.equal((await settings(h,s,{enabled:true})).status,400,'serve il numero');
  assert.equal((await settings(h,s,{enabled:true,sessionId:randomUUID()})).status,400);
  assert.equal((await settings(h,s,{enabled:true,sessionId:session.id})).status,200);
  const made=await create(h,s);assert.equal(made.status,200,made.text);
  assert.equal((await settings(h,s,{enabled:false})).status,200);
  assert.equal((await create(h,s)).status,403);
  // Un codice creato prima non raccoglie più numeri, nemmeno riaccendendo.
  await receive(h,session,message(made.body.code));
  await settings(h,s,{enabled:true,sessionId:session.id});
  assert.deepEqual((await result(h,s,made.body.code)).body,{status:'expired'});
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='inbound_verification.config' AND target=$1",[s.installationId]))[0].n,3);
 }finally{await h.close();}
});

test('Codice monouso: il backend riceve solo il numero di chi l’ha mandato, una volta',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const made=await create(h,s);assert.equal(made.status,200,made.text);
  assert.deepEqual(Object.keys(made.body).sort(),['code','expiresAt','whatsappNumber']);
  assert.match(made.body.code,/^EULAB-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);assert.equal(made.body.whatsappNumber,'+'+NUMBER);
  const ttl=new Date(made.body.expiresAt).getTime()-Date.now();assert(ttl>9*60_000&&ttl<=10*60_000);
  assert.deepEqual((await result(h,s,made.body.code)).body,{status:'pending'});
  const botCalls:any[]=[];
  await receive(h,session,message(`Accedo a Prenotazione posti: ${made.body.code.toLowerCase()} `),botCalls);
  // Un secondo mittente con lo stesso codice non sostituisce il primo.
  await receive(h,session,message(made.body.code,'393999999999@c.us'),botCalls);
  const got=await result(h,s,made.body.code.toLowerCase());
  assert.deepEqual(got.body,{status:'received',phone:'+393331234567'});
  assert.deepEqual((await result(h,s,made.body.code)).body,{status:'expired'},'monouso');
  // Il messaggio con il codice non entra in archivio, eventi, webhook né nei bot; numero e codice non restano in chiaro.
  assert.equal((await archived(h)).length,0);assert.equal(botCalls.length,0);
  for(const table of ['events','deliveries'])assert.equal((await h.store.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n,0,table);
  const rows=JSON.stringify([await h.store.query('SELECT * FROM inbound_verifications'),await h.store.query('SELECT * FROM audit')]);
  assert.equal(rows.includes('3331234567'),false);assert.equal(rows.includes(made.body.code.slice(6)),false);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='inbound_verification.delivered'"))[0].n,1);
 }finally{await h.close();}
});

test('Gli altri messaggi seguono la strada di sempre e non si leggono da qui',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),made=(await create(h,s)).body;
  await receive(h,session,message('Buongiorno, a che ora è la messa?'));
  await receive(h,session,message('EULAB-ZZZZZZZZ'),[]);
  await receive(h,session,message(made.code,'393331234567@c.us',{fromMe:true}));
  await receive(h,session,message(made.code,'120363000000000000@g.us',{isGroupMsg:true,author:'393331234567@c.us'}));
  await receive(h,session,message(made.code,'status@broadcast'));
  assert.deepEqual((await result(h,s,made.code)).body,{status:'pending'});
  assert.equal((await archived(h)).length,5,'archivio invariato rispetto a prima');
  assert.deepEqual((await result(h,s,'EULAB-ZZZZZZZZ')).body,{status:'expired'});
  // Le chiamate accettano solo il codice: niente testo, niente elenco, niente altri parametri.
  for(const body of [{},{code:'messa'},{code:made.code,text:true}])assert.equal((await h.injectRequest('/v1/inbound-verification/result','POST',body,server(s))).status,400,JSON.stringify(body));
  assert.equal((await h.injectRequest('/v1/inbound-verification','POST',{code:'EULAB-CIAOCIAO'},server(s))).status,400,'il codice lo sceglie solo Connect');
  assert.equal((await h.injectRequest('/v1/inbound-verification','GET',undefined,server(s))).status,404);
 }finally{await h.close();}
});

test('Solo il backend: browser, admin e persone non creano né leggono codici',async()=>{
 const h=await harness();try{
  const {s}=await ready(h),made=(await create(h,s)).body;
  assert.equal((await create(h,s,{Origin:s.domain})).status,403);
  const browser={'Content-Type':'application/json','X-Installation-Id':s.installationId,Origin:s.domain,Authorization:`Bearer ${await h.token('someone',[])}`};
  assert.equal((await h.injectRequest('/v1/inbound-verification','POST',{},browser)).status,403);
  assert.equal((await h.injectRequest('/v1/inbound-verification/result','POST',{code:made.code},browser)).status,403);
  assert.equal((await h.request('/v1/inbound-verification','POST',{})).status,403);
  assert.equal((await h.injectRequest('/v1/inbound-verification','POST',{},{...server(s),'X-Installation-Secret':'sbagliato'})).status,401);
  assert.equal((await h.injectRequest('/v1/inbound-verification','POST',{},{'Content-Type':'application/json'})).status,401);
  // La configurazione è solo dell'admin.
  assert.equal((await h.injectRequest(`/v1/installations/${s.installationId}/inbound-verification`,'PUT',{enabled:false},server(s))).status,403);
 }finally{await h.close();}
});

test('Un’installazione non vede i codici di un’altra, anche sullo stesso numero',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),other=await installation(h,'altra');
  // Lo stesso numero EULAB per due installazioni.
  assert.equal((await settings(h,other,{enabled:true,sessionId:session.id})).status,200);
  const made=(await create(h,s)).body;
  assert.deepEqual((await result(h,other,made.code)).body,{status:'expired'});
  await receive(h,session,message(made.code));
  assert.deepEqual((await result(h,other,made.code)).body,{status:'expired'},'nemmeno dopo l’arrivo');
  assert.equal((await result(h,s,made.code)).body.phone,'+393331234567');
 }finally{await h.close();}
});

test('Il codice vale solo sul numero a cui è legato; un numero personale altrui non si può scegliere',async()=>{
 const h=await harness();try{
  const {s}=await ready(h),other=await installation(h,'altra'),elsewhere=await whatsapp(h,other.installationId,'390300000000');
  const made=(await create(h,s)).body;
  await receive(h,elsewhere,message(made.code));
  assert.deepEqual((await result(h,s,made.code)).body,{status:'pending'});
  assert.equal((await archived(h)).length,1,'su un altro numero è un messaggio qualsiasi');
  await h.store.query("INSERT INTO identities VALUES('persona','Persona',true)");
  await h.store.query("UPDATE wa_sessions SET owner_subject='persona' WHERE id=$1",[elsewhere.id]);
  assert.equal((await settings(h,s,{enabled:true,sessionId:elsewhere.id})).status,400);
  // Numero scollegato: niente codici.
  await h.store.query("UPDATE wa_sessions SET state='failed' WHERE id=(SELECT session_id FROM inbound_verification_settings WHERE installation_id=$1)",[s.installationId]);
  assert.equal((await create(h,s)).status,503);
 }finally{await h.close();}
});

test('Identificativo nascosto (LID): il numero solo se WhatsApp lo allega al mittente, mai indovinato',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const next=async(m:(code:string)=>any)=>{const code=(await create(h,s)).body.code;await receive(h,session,m(code));return (await result(h,s,code)).body;};
  assert.deepEqual(await next(code=>message(code,'157325323190291@lid')),{status:'number_hidden'});
  assert.deepEqual(await next(code=>message(code,'157325323190291@lid',{sender:{id:'157325323190291@lid',pushname:'Maria 333 1234567'}})),{status:'number_hidden'});
  assert.deepEqual(await next(code=>message(code,'157325323190291@lid',{sender:{id:'157325323190291@lid',phoneNumber:'393331234567@c.us'}})),{status:'received',phone:'+393331234567'});
  assert.deepEqual(await next(code=>message(code,'157325323190291@lid',{sender:{id:'157325323190291@lid',phoneNumber:{user:'393331234567',server:'c.us',_serialized:'393331234567@c.us'}}})),{status:'received',phone:'+393331234567'});
  // Numero con suffisso del dispositivo.
  assert.deepEqual(await next(code=>message(code,'393331234567:12@c.us')),{status:'received',phone:'+393331234567'});
  assert.equal((await archived(h)).length,0);
 }finally{await h.close();}
});

test('Scadenza e limiti: dieci minuti, tetto orario per installazione, pulizia di numeri e righe',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const late=(await create(h,s)).body;
  await h.store.query("UPDATE inbound_verifications SET expires_at=now()-interval '1 second'");
  await receive(h,session,message(late.code));
  assert.deepEqual((await result(h,s,late.code)).body,{status:'expired'});
  // Arrivato in tempo ma letto tardi: scaduto, e il numero si cancella.
  const unread=(await create(h,s)).body;await receive(h,session,message(unread.code));
  await h.store.query("UPDATE inbound_verifications SET expires_at=now()-interval '1 second'");
  assert.deepEqual((await result(h,s,unread.code)).body,{status:'expired'});
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM inbound_verifications WHERE phone_cipher IS NOT NULL'))[0].n,0);
  assert.equal((await settings(h,s,{enabled:true,hourlyLimit:3})).status,200);
  assert.equal((await create(h,s)).status,200);
  const blocked=await create(h,s);assert.equal(blocked.status,429,blocked.text);
  // Passata l'ora le righe scadute spariscono e si ricomincia.
  await h.store.query("UPDATE inbound_verifications SET created_at=now()-interval '2 hours',expires_at=now()-interval '110 minutes'");
  assert.equal((await create(h,s)).status,200);
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM inbound_verifications'))[0].n,1);
 }finally{await h.close();}
});

test('SDK del backend: crea il codice e chiede il risultato con le credenziali dell’installazione',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const connect=new ConnectServer({apiUrl:await h.listen(),installationId:s.installationId,secret:s.secret});
  const made=await connect.createInboundVerification();
  assert.deepEqual(await connect.inboundVerificationResult(made.code),{status:'pending'});
  await receive(h,session,message(made.code));
  assert.deepEqual(await connect.inboundVerificationResult(made.code),{status:'received',phone:'+393331234567'});
 }finally{await h.close();}
});
