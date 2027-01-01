import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {ConnectServer} from '../packages/sdk/src/server.js';
// @ts-ignore compilato da `tsc` prima dei test
import {recordMessage} from '../dist/server/apps/runner/src/message-record.js';
// @ts-ignore compilato da `tsc` prima dei test
import {syncHistory} from '../dist/server/apps/runner/src/history-sync.js';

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
const receive=(h:any,session:any,m:any,botCalls:any[]=[],lidPhone?:(lid:string)=>Promise<string|null>)=>recordMessage(h.store,{receive:async(...args:any[])=>{botCalls.push(args);}},session,m,true,undefined,lidPhone);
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
  // Su questo numero la forma del codice non si archivia mai in entrata (EUL-3066): resta il resto.
  assert.deepEqual((await archived(h)).map((r:any)=>r.body.text),['Buongiorno, a che ora è la messa?',made.code],'solo il messaggio normale e quello in uscita');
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
  assert.deepEqual(await next(code=>message(code,'157325323190291@lid',{sender:{id:'157325323190291@lid',pushname:'Maria 333 1234567'}})),{status:'number_hidden',name:'Maria 333 1234567'});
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
  const again=await connect.createInboundVerification();
  await receive(h,session,message(again.code,'157325323190291@lid',{sender:{pushname:'Maria'}}));
  const hidden=await connect.inboundVerificationResult(again.code);
  assert.equal(hidden.status==='number_hidden'&&hidden.name,'Maria');
 }finally{await h.close();}
});

const LID='157325323190291@lid';
const named=(code:string,pushname:unknown,from='393331234567@c.us')=>message(code,from,{sender:{id:from,pushname}});

test('Nome del profilo WhatsApp: restituito col numero e col numero nascosto, assente se WhatsApp non lo dà',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const next=async(m:(code:string)=>any)=>{const code=(await create(h,s)).body.code;await receive(h,session,m(code));return (await result(h,s,code)).body;};
  assert.deepEqual(await next(c=>named(c,'Maria Rossi 🌿')),{status:'received',phone:'+393331234567',name:'Maria Rossi 🌿'});
  assert.deepEqual(await next(c=>named(c,'Maria Rossi',LID)),{status:'number_hidden',name:'Maria Rossi'});
  // Assente, vuoto o non testuale: il campo non c'è.
  for(const pushname of [undefined,null,'','  \n ',42,{}]){
   assert.deepEqual(await next(c=>named(c,pushname)),{status:'received',phone:'+393331234567'},String(pushname));
   assert.deepEqual(await next(c=>named(c,pushname,LID)),{status:'number_hidden'},String(pushname));
  }
  assert.deepEqual(await next(c=>message(c)),{status:'received',phone:'+393331234567'},'senza contatto');
  // Senza caratteri di controllo e al massimo 200 caratteri, senza spezzare le emoji.
  assert.equal((await next(c=>named(c,' Anna\u0000\n\tBianchi '))).name,'Anna Bianchi');
  assert.equal((await next(c=>named(c,'🌿'.repeat(300)))).name,'🌿'.repeat(200));
  // Vale il nome del primo messaggio.
  assert.equal((await next(c=>named(c,'Prima'))).name,'Prima');
  const code=(await create(h,s)).body.code;
  await receive(h,session,named(code,'Prima'));await receive(h,session,named(code,'Seconda','393999999999@c.us'));
  assert.equal((await result(h,s,code)).body.name,'Prima');
 }finally{await h.close();}
});

test('Il nome è cifrato, letto una volta sola, isolato e mai in archivio, webhook, bot o log',async()=>{
 const h=await harness();const lines:string[]=[],original={log:console.log,info:console.info,warn:console.warn,error:console.error,debug:console.debug};
 try{
  const {s,session}=await ready(h),other=await installation(h,'altra');
  assert.equal((await settings(h,other,{enabled:true,sessionId:session.id})).status,200);
  for(const k of Object.keys(original) as (keyof typeof original)[])console[k]=(...a:any[])=>{lines.push(a.map(String).join(' '));};
  const botCalls:any[]=[];
  const direct=(await create(h,s)).body.code,hidden=(await create(h,s)).body.code;
  await receive(h,session,named(direct,'Nomeriservato Uno'),botCalls);
  await receive(h,session,named(hidden,'Nomeriservato Due',LID),botCalls);
  const dump=async()=>JSON.stringify([await h.store.query('SELECT * FROM inbound_verifications'),await h.store.query('SELECT * FROM audit')]);
  assert.equal((await dump()).includes('Nomeriservato'),false,'cifrato');
  for(const code of [direct,hidden])assert.deepEqual((await result(h,other,code)).body,{status:'expired'},'un’altra installazione non lo legge');
  assert.equal((await result(h,s,direct)).body.name,'Nomeriservato Uno');
  assert.deepEqual((await result(h,s,direct)).body,{status:'expired'});
  assert.equal((await result(h,s,hidden)).body.name,'Nomeriservato Due');
  assert.deepEqual((await result(h,s,hidden)).body,{status:'number_hidden'},'il nome una volta sola');
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM inbound_verifications WHERE name_cipher IS NOT NULL OR phone_cipher IS NOT NULL'))[0].n,0);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM audit WHERE action='inbound_verification.delivered'"))[0].n,2);
  assert.equal((await dump()).includes('Nomeriservato'),false);
  assert.equal((await archived(h)).length,0);assert.equal(botCalls.length,0);
  for(const table of ['events','deliveries'])assert.equal((await h.store.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n,0,table);
  assert.equal(lines.join('\n').includes('Nomeriservato'),false,'log');
 }finally{Object.assign(console,original);await h.close();}
});

test('Il nome non letto si cancella alla scadenza e allo spegnimento, come il numero',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  const left=async()=>(await h.store.query('SELECT count(*)::int AS n FROM inbound_verifications WHERE name_cipher IS NOT NULL OR phone_cipher IS NOT NULL'))[0].n;
  const fill=async()=>{const codes=[(await create(h,s)).body.code,(await create(h,s)).body.code];await receive(h,session,named(codes[0],'Maria'));await receive(h,session,named(codes[1],'Maria',LID));assert.equal(await left(),2);return codes;};
  const late=await fill();
  await h.store.query("UPDATE inbound_verifications SET expires_at=now()-interval '1 second'");
  for(const code of late)assert.deepEqual((await result(h,s,code)).body,{status:'expired'});
  assert.equal(await left(),0);
  const off=await fill();
  await settings(h,s,{enabled:false});assert.equal(await left(),0);
  await settings(h,s,{enabled:true});
  for(const code of off)assert.deepEqual((await result(h,s,code)).body,{status:'expired'});
 }finally{await h.close();}
});

test('Mittente @lid senza numero nel contatto: si chiede a WhatsApp Web la corrispondenza, solo per un codice vero',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),asked:string[]=[];
  const next=async(answer:()=>Promise<any>,from=LID,extra:any={})=>{
   const code=(await create(h,s)).body.code;
   await receive(h,session,message(code,from,extra),[],async lid=>{asked.push(lid);return answer();});
   return (await result(h,s,code)).body;
  };
  assert.deepEqual(await next(async()=>'393331234567@c.us'),{status:'received',phone:'+393331234567'});
  assert.deepEqual(asked,[LID]);
  // Il contatto serializzato dal gateway ripete il LID in `id` e `phoneNumber` quando non conosce il numero.
  assert.deepEqual(await next(async()=>'393331234567@c.us',LID,{sender:{id:LID,phoneNumber:LID,pushname:'Maria'}}),{status:'received',phone:'+393331234567',name:'Maria'});
  for(const answer of [null,LID,'157325323190291','ERRORE',undefined])assert.deepEqual(await next(async()=>answer),{status:'number_hidden'},String(answer));
  assert.deepEqual(await next(async()=>{throw new Error('pagina chiusa '+LID);}),{status:'number_hidden'});
  asked.length=0;
  // Numero già noto: nessuna richiesta.
  await next(async()=>null,'393331234567@c.us');
  await next(async()=>null,LID,{sender:{phoneNumber:'393331234567@c.us'}});
  // Codice sconosciuto, già usato o messaggio senza codice: nessuna richiesta.
  await receive(h,session,message('EULAB-ZZZZZZZZ',LID),[],async lid=>{asked.push(lid);return null;});
  await receive(h,session,message('Buongiorno',LID),[],async lid=>{asked.push(lid);return null;});
  assert.deepEqual(asked,[]);
 }finally{await h.close();}
});

// EUL-3066: sul numero usato per la verifica la forma del codice non si archivia mai, neanche rileggendo la cronologia.
const contacts=(h:any)=>h.store.query('SELECT chat_id,profile FROM wa_contacts ORDER BY chat_id');
const leftovers=async(h:any)=>JSON.stringify([await h.store.query('SELECT chat_id,body FROM messages'),await contacts(h),await h.store.query('SELECT payload FROM events')]);
const DAY=86400;
const reread=(h:any,session:any,chats:Array<{id:string;name?:string;messages:any[]}>)=>syncHistory(h.store,session,{
 getAllChats:async()=>chats.map(c=>({id:c.id,name:c.name,t:Math.max(0,...c.messages.map(m=>m.t))})),
 getAllMessagesInChat:async(id:string)=>chats.find(c=>c.id===id)!.messages,
},(m:any)=>recordMessage(h.store,{receive:async()=>{}},session,m,false),()=>true);
/** Lo stesso numero scollegato e ricollegato: sessione nuova, stesso archivio, la verifica punta ancora alla vecchia. */
async function relink(h:any,session:any){
 await h.store.query("UPDATE wa_sessions SET state='disconnected',closed_at=now() WHERE id=$1",[session.id]);
 const id=randomUUID();
 await h.store.query("INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,number,state) VALUES($1,$2,'r1',$3,$4,'connected')",[id,session.installation_id,session.archive_id,NUMBER]);
 return {...session,id};
}

test('Rilettura della cronologia dopo la pulizia: del messaggio col codice non restano testo, numero né nome',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),now=Math.floor(Date.now()/1000);
  const old=message('Buongiorno','393330000001@c.us',{t:now-3*DAY});
  await receive(h,session,old);await h.store.query('UPDATE wa_archives SET history_synced_at=now()');
  const codes:any[]=[];
  for(let i=0;i<5;i++){
   const code=(await create(h,s)).body.code,m=message('Prenotazione posto\nCodice: '+code,`39333000010${i}@c.us`,{t:now-DAY,sender:{pushname:'Maria Rossi'}});
   codes.push(m);await receive(h,session,m);await result(h,s,code);
  }
  // Una chat vecchia che l'aggiornamento salta senza leggerla, e una persona che scrive anche altro.
  const skipped=message((await create(h,s)).body.code,'393330000200@c.us',{t:now-10*DAY});
  await receive(h,session,skipped);
  const chatting=message('A che ora è la messa?','393330000100@c.us',{t:now-DAY});
  await h.store.query("UPDATE inbound_verifications SET created_at=now()-interval '1 day',expires_at=now()-interval '23 hours'");
  await create(h,s);
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM inbound_verifications'))[0].n,1,'le righe dei codici non ci sono più');
  const chats=[
   {id:old.from,name:'Carlo Bianchi',messages:[old]},
   ...codes.map((m,i)=>({id:m.from,name:'Maria Rossi '+i,messages:i?[m]:[m,chatting]})),
   {id:skipped.from,name:'Maria Saltata',messages:[skipped]},
   {id:'120363000000000000@g.us',name:'Coro',messages:[]},
  ];
  const check=async(current:any,why:string)=>{
   const r=await reread(h,current,chats);assert.equal(r.complete,true);
   const left=await leftovers(h);
   for(const trace of ['EULAB-','393330000101','393330000102','393330000103','393330000104','393330000200','Maria Saltata','Maria Rossi 1'])assert.equal(left.includes(trace),false,why+': '+trace);
   assert.deepEqual((await contacts(h)).map((c:any)=>[c.chat_id,c.profile.name]),
    [['120363000000000000@g.us','Coro'],[old.from,'Carlo Bianchi'],[chatting.from,'Maria Rossi 0']],why+': nomi solo dei gruppi e delle chat con messaggi in archivio');
  };
  await check(session,'stessa sessione (riavvio del runner)');
  const relinked=await relink(h,session);
  await check(relinked,'numero ricollegato: sessione nuova');
  // Primo collegamento completo: lo stesso numero passa a un'altra installazione, con un archivio suo.
  await h.store.query("UPDATE wa_sessions SET state='disconnected',closed_at=now() WHERE id=$1",[relinked.id]);
  const elsewhere=await whatsapp(h,(await installation(h,'altra')).installationId);
  const full=await reread(h,elsewhere,chats);assert.equal(full.mode,'full');
  const left=await leftovers(h);
  assert.equal(left.includes('EULAB-'),false,left);assert.equal(left.includes('393330000101'),false);assert.equal(left.includes('Maria Saltata'),false);
 }finally{await h.close();}
});

test('La forma del codice non si archivia in nessun modo in entrata, anche a verifica spenta o spostata su un altro numero',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),FAKE='EULAB-ZZZZZZZZ';
  const shapes=()=>[
   message(FAKE),message('Codice: '+FAKE.toLowerCase()),message(FAKE+' '+'x'.repeat(1200)),
   message(FAKE,'157325323190291@lid'),message(FAKE,'120363000000000000@g.us',{isGroupMsg:true,author:'393331234567@c.us'}),
   message('',undefined,{type:'image',body:undefined,caption:FAKE}),message(FAKE,undefined,{type:'extended'}),message(FAKE,undefined,{fromMe:undefined}),
  ];
  const nothing=async(why:string)=>{for(const m of shapes())await receive(h,session,m);assert.equal((await archived(h)).length,0,why);assert.equal((await h.store.query('SELECT count(*)::int AS n FROM events'))[0].n,0,why);};
  await nothing('verifica accesa');
  await settings(h,s,{enabled:false});await nothing('verifica spenta');
  const other=await whatsapp(h,(await installation(h,'altra')).installationId,'390300000000');
  assert.equal((await settings(h,s,{enabled:true,sessionId:other.id})).status,200);await nothing('verifica spostata su un altro numero');
  // Una risposta che cita il messaggio col codice resta, senza la citazione.
  await receive(h,session,message('Ecco fatto',undefined,{fromMe:true,quotedMsg:{body:'Prenotazione posto '+FAKE}}));
  assert.deepEqual((await archived(h)).map((r:any)=>[r.body.text,r.body.quotedText]),[['Ecco fatto',null]]);
 }finally{await h.close();}
});

test('Un numero mai usato per la verifica archivia come prima, nomi compresi',async()=>{
 const h=await harness();try{
  const s=await installation(h,'book'),session=await whatsapp(h,s.installationId),m=message('EULAB-ZZZZZZZZ');
  await reread(h,session,[{id:m.from,name:'Maria',messages:[m]},{id:'393330000009@c.us',name:'Senza messaggi',messages:[]}]);
  assert.equal((await archived(h)).length,1);assert.equal((await contacts(h)).length,2);
 }finally{await h.close();}
});

test('La migrazione 035 segna i numeri già usati per la verifica, anche se poi spenta o spostata',async()=>{
 const h=await harness();try{
  const {s}=await ready(h),other=await whatsapp(h,(await installation(h,'altra')).installationId,'390300000000');
  await settings(h,s,{enabled:true,sessionId:other.id});await settings(h,s,{enabled:false});
  await h.store.query('DELETE FROM inbound_verification_numbers');
  await h.pg.exec(await readFile('infra/postgres/035-verifica-in-entrata-numeri.sql','utf8'));
  assert.deepEqual((await h.store.query('SELECT number FROM inbound_verification_numbers ORDER BY number')).map((r:any)=>r.number),[NUMBER,'390300000000']);
 }finally{await h.close();}
});

/** Una ricerca del numero che risponde solo quando lo dice la prova. */
function slowLookup(answer='393331234567@c.us'){
 const asked:string[]=[];let release=()=>{},started=()=>{};
 const gate=new Promise<void>(r=>release=r),running=new Promise<void>(r=>started=r);
 return {asked,release:()=>release(),running,lidPhone:async(lid:string)=>{asked.push(lid);started();await gate;return answer;}};
}
const stored=async(h:any)=>(await h.store.query('SELECT state,phone_cipher,name_cipher FROM inbound_verifications'))[0];

test('Ricerca @lid lenta: intanto l’esito si legge e resta in attesa, poi arriva il numero',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),code=(await create(h,s)).body.code,slow=slowLookup();
  const arrival=receive(h,session,message(code,LID),[],slow.lidPhone);await slow.running;
  let answered=false;const early=result(h,s,code).then((r:any)=>{answered=true;return r;});
  await Promise.race([early,new Promise(r=>setTimeout(r,1000))]);
  const whileLooking=answered;slow.release();await arrival;
  assert.equal(whileLooking,true,'la richiesta dell’esito non aspetta la ricerca');
  assert.deepEqual((await early).body,{status:'pending'});
  assert.deepEqual((await result(h,s,code)).body,{status:'received',phone:'+393331234567'});
 }finally{await h.close();}
});

test('Codice scaduto o verifica spenta durante la ricerca @lid: non si scrive niente',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h);
  for(const meanwhile of [
   ()=>h.store.query("UPDATE inbound_verifications SET expires_at=now()-interval '1 second'"),
   ()=>settings(h,s,{enabled:false}),
  ]){
   await h.store.query('DELETE FROM inbound_verifications');await settings(h,s,{enabled:true,sessionId:session.id});
   const code=(await create(h,s)).body.code,slow=slowLookup();
   const arrival=receive(h,session,message(code,LID,{sender:{pushname:'Maria'}}),[],slow.lidPhone);await slow.running;
   await meanwhile();slow.release();await arrival;
   const row=await stored(h);
   assert.deepEqual([row.phone_cipher,row.name_cipher],[null,null]);assert.notEqual(row.state,'received');
   assert.equal((await archived(h)).length,0);
  }
 }finally{await h.close();}
});

test('Due arrivi dello stesso codice: vale il primo anche se la sua ricerca è lenta',async()=>{
 const h=await harness();try{
  const {s,session}=await ready(h),code=(await create(h,s)).body.code,slow=slowLookup(),second=slowLookup('393999999999@c.us');second.release();
  const first=receive(h,session,message(code,LID),[],slow.lidPhone);await slow.running;
  await receive(h,session,message(code,'393999999999@c.us'));
  await receive(h,session,message(code,'111111111111@lid'),[],second.lidPhone);
  slow.release();await first;
  assert.deepEqual(second.asked,[],'una sola ricerca');
  assert.deepEqual((await result(h,s,code)).body,{status:'received',phone:'+393331234567'});
  assert.equal((await archived(h)).length,0);
 }finally{await h.close();}
});
