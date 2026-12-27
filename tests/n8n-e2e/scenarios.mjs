// Fase 2: gli scenari di accettazione. Ognuno è indipendente nell'esito: un fallimento non ferma gli altri.
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {unseal} from '../../dist/server/apps/api/src/security.js';
import {PRIVATE_CHAT,GROUP_CHAT} from './shared.mjs';
import * as c from './client.mjs';
const {q,until,sleep,state,provider,proxy,rest,admin,call}=c;

const REPLY='Risposta di prova',REPLY_FLOW='eulabMsgReply001',EVENT_FLOW='eulabEventSend02',ACK_FLOW='eulabAckSheet003';
const results=[],only=process.env.E2E_ONLY?.split(',');
async function scenario(id,title,fn){
 if(only&&!only.includes(id))return;
 await proxy.reset();await provider.hold(false);
 const started=Date.now();
 try{const note=await fn();results.push({id,title,ok:true,note});}
 catch(error){results.push({id,title,ok:false,note:String(error.message||error).slice(0,900)});}
 const last=results.at(-1);console.log(`${last.ok?'OK  ':'FAIL'} ${id} ${title} (${Math.round((Date.now()-started)/1000)}s)${last.note?' — '+last.note:''}`);
}
const count=async()=>(await provider.sent()).length;
const newSends=async before=>(await provider.sent()).slice(before);
/** Aspetta gli invii attesi e poi un giro abbondante del runner: non ne devono arrivare altri. */
async function exactly(before,n,label){
 await until(label,async()=>(await count())>=before+n);await sleep(9000);
 const sends=await newSends(before);assert.equal(sends.length,n,`${label}: ${sends.length} invii invece di ${n}`);return sends;
}
async function quiet(before,ms=12000){await sleep(ms);assert.deepEqual((await newSends(before)).map(s=>s.text),[],'è partito un invio che non doveva partire');}
const subscriptions=()=>q(`SELECT w.id,w.url,w.secret_cipher,w.enabled,s.event_kinds FROM n8n_subscriptions s JOIN webhook_endpoints w ON w.id=s.endpoint_id WHERE s.connection_id=$1 AND s.deleted_at IS NULL`,[state.connection]);
const lastDelivery=async()=>(await q(`SELECT d.state,d.attempts,d.last_status,d.last_error,d.event_id FROM deliveries d JOIN events e ON e.id=d.event_id JOIN n8n_subscriptions s ON s.endpoint_id=d.endpoint_id WHERE e.kind='message.received' AND e.payload->>'direction'='in' ORDER BY e.created_at DESC LIMIT 1`))[0];
const hook=(path,body,headers={'x-prova':'solo-di-prova'})=>c.webhook(path,{method:'POST',body,headers});
const EVENT_PATH='prova-invio';
const operationText=result=>JSON.stringify(result);
/** Chiama il template 2 quando Connect deve rifiutare: cosa vede il sistema esterno e perché l'esecuzione fallisce. */
async function refused(ordine){
 const runs=(await c.executions(EVENT_FLOW)).length;
 const response=await hook(EVENT_PATH,{ordine,telefono:PRIVATE_CHAT});
 const run=await until('esecuzione del template 2',async()=>{const all=await c.executions(EVENT_FLOW);return all.length>runs&&all[0].stoppedAt&&all[0];});
 const {status,result}=await c.executionData(run.id);
 assert.equal(status,'error','il template 2 non risulta fallito');
 return {seen:`HTTP ${response.status}${response.body===''?' vuoto':' '+JSON.stringify(response.body)}`,message:result.error.message};
}

await scenario('S01','Template 1: attivazione registra il webhook; messaggio in ingresso → workflow → una risposta',async()=>{
 const wf=c.withCredential(await c.workflow(REPLY_FLOW));
 wf.nodes.find(n=>n.name==='Rispondi').parameters.text=REPLY;
 await c.save(wf);await c.activate(REPLY_FLOW);
 const [sub,...more]=await subscriptions();assert(sub&&!more.length,'attesa una sola sottoscrizione');
 assert(sub.url.startsWith('https://n8n.e2e.test/webhook/'),sub.url);
 const before=await count();await provider.inbound(PRIVATE_CHAT);
 const [reply]=await exactly(before,1,'risposta');
 assert.deepEqual([reply.to,reply.text],[PRIVATE_CHAT,REPLY]);
 const delivery=await lastDelivery();assert.deepEqual([delivery.state,delivery.attempts],['delivered',1]);
 return 'sottoscrizione creata, 1 consegna, 1 risposta alla stessa chat';
});

await scenario('S02','Risposta di n8n persa: Connect riconsegna lo stesso evento, nessun secondo invio',async()=>{
 await proxy.loseNextAnswer('n8n.e2e.test','/webhook/');
 const before=await count();await provider.inbound(PRIVATE_CHAT);
 const delivery=await until('riconsegna',async()=>{const d=await lastDelivery();return d.state==='delivered'&&d.attempts>=1&&(await proxy.log()).filter(l=>l.eventId===d.event_id).length>=2&&d;},120000);
 await exactly(before,1,'risposta unica');
 const tries=(await proxy.log()).filter(l=>l.eventId===delivery.event_id);
 assert(tries[0].lost,'la prima risposta doveva andare persa');
 assert.match(tries.at(-1).answer??'',/"duplicate":true/);
 return `${tries.length} consegne dello stesso evento, l'ultima «duplicate», 1 invio`;
});

await scenario('S03','Risposta di Connect persa: il nodo ritenta con la stessa chiave, un solo messaggio',async()=>{
 const wf=await c.workflow(REPLY_FLOW);await c.deactivate(REPLY_FLOW);
 Object.assign(wf.nodes.find(n=>n.name==='Rispondi'),{retryOnFail:true,maxTries:3,waitBetweenTries:1000});
 await c.save(await c.workflow(REPLY_FLOW).then(now=>({...now,nodes:wf.nodes})));await c.activate(REPLY_FLOW);
 await proxy.loseNextAnswer('connect.e2e.test','/v1/n8n/messages');
 const before=await count();await provider.inbound(PRIVATE_CHAT);
 await exactly(before,1,'un solo invio');
 const posts=(await proxy.log()).filter(l=>l.host==='connect.e2e.test'&&l.method==='POST'&&l.path==='/v1/n8n/messages');
 assert(posts.length>=2,`atteso un secondo tentativo, viste ${posts.length} richieste`);
 assert.equal(new Set(posts.map(p=>p.keyHash)).size,1,'le chiavi di idempotenza differiscono');
 assert(posts[0].lost);
 return `${posts.length} POST con la stessa chiave, 1 invio`;
});

await scenario('S04','Firma errata, assente o scaduta: richiesta scartata (401), nessuna esecuzione',async()=>{
 const [sub]=await subscriptions();assert(sub,'nessuna sottoscrizione attiva');
 const secret=unseal(sub.secret_cipher),id=randomUUID();
 const body=JSON.stringify({id,kind:'message.received',createdAt:new Date().toISOString(),installationId:state.installation,sessionId:state.session,payload:{chatId:GROUP_CHAT,direction:'in',fromMe:false,body:{text:'falso'}}});
 const headers=(age=0,key=secret,eventId=id)=>{const ts=String(Math.floor(Date.now()/1000)-age);return {'x-eulab-event-id':eventId,'x-eulab-timestamp':ts,'x-eulab-signature':createHmac('sha256',key).update(ts+'.'+body).digest('hex')};};
 const post=h=>call(sub.url,{method:'POST',body,headers:h});
 const before=await count(),runs=(await c.executions(REPLY_FLOW)).length;
 const forged={'senza firma':{},'segreto sbagliato':headers(0,'segreto-sbagliato'),'timestamp di 10 minuti fa':headers(600),'id dell’intestazione diverso':headers(0,secret,randomUUID())};
 for(const [name,h] of Object.entries(forged))assert.equal((await post(h)).status,401,name);
 assert.equal((await call(sub.url,{method:'POST',body:body.replace('falso','alterato'),headers:headers()})).status,401,'corpo alterato');
 // Controllo: la stessa richiesta firmata bene passa (ed è ignorata perché di un gruppo).
 const good=await post(headers());assert.equal(good.status,200);assert.equal(good.body.ignored,true);
 await quiet(before,8000);assert.equal((await c.executions(REPLY_FLOW)).length,runs,'è partita un’esecuzione');
 return '5 richieste false → 401; la stessa firmata bene → 200';
});

await scenario('S05','Messaggio da un gruppo: ignorato con «Private Chats Only»; spegnendolo risponde al gruppo',async()=>{
 let before=await count();await provider.inbound(GROUP_CHAT);
 await until('consegna al nodo',async()=>(await proxy.log()).some(l=>/"ignored":true/.test(l.answer??'')),60000);
 await quiet(before,8000);
 await c.deactivate(REPLY_FLOW);
 const wf=await c.workflow(REPLY_FLOW);wf.nodes.find(n=>n.name==='EULAB Connect Trigger').parameters.options={privateChatsOnly:false};
 await c.save(wf);await c.activate(REPLY_FLOW);
 before=await count();await provider.inbound(GROUP_CHAT);
 const [reply]=await exactly(before,1,'risposta al gruppo');assert.equal(reply.to,GROUP_CHAT);
 await c.deactivate(REPLY_FLOW);
 assert.equal((await subscriptions()).length,0,'la disattivazione deve togliere la sottoscrizione');
 return 'ignorato, poi risposta a …@g.us (18 cifre); disattivando, sottoscrizione rimossa';
});

await scenario('S06','Template 2: evento esterno → invio; stesso ordine due volte = un messaggio; numero e gruppo',async()=>{
 const wf=c.withCredential(await c.workflow(EVENT_FLOW));
 const entry=wf.nodes.find(n=>n.name==='Evento esterno');
 entry.parameters.path=EVENT_PATH;entry.credentials={httpHeaderAuth:{id:state.headerCredential,name:'Header prova'}};
 await c.save(wf);await c.activate(EVENT_FLOW);
 assert.equal((await hook(EVENT_PATH,{ordine:'X',telefono:PRIVATE_CHAT},{})).status,403,'senza intestazione');
 assert.equal((await hook(EVENT_PATH,{ordine:'X'})).status,400,'dati mancanti');
 let before=await count();
 const first=await hook(EVENT_PATH,{ordine:'A-0001',telefono:PRIVATE_CHAT});assert.equal(first.status,200,operationText(first.body));
 const again=await hook(EVENT_PATH,{ordine:'A-0001',telefono:PRIVATE_CHAT});assert.equal(again.status,200,operationText(again.body));
 assert.equal(first.body.id,again.body.id);
 await exactly(before,1,'un solo invio per ordine');
 before=await count();
 const group=await hook(EVENT_PATH,{ordine:'G-0001',telefono:GROUP_CHAT});assert.equal(group.status,200,operationText(group.body));
 const [sent]=await exactly(before,1,'invio al gruppo');assert.equal(sent.to,GROUP_CHAT);
 return '403 senza intestazione, 400 senza dati, doppione → stesso messaggio; gruppo di 18 cifre recapitato';
});

await scenario('S07','Operazioni del nodo: sessioni, verifica permesso, stato, ritiro',async()=>{
 const sessions=await c.operation([{resource:'session',operation:'getAll'}]);
 assert.equal(sessions.length,1);assert.equal(sessions[0].state,'connected');
 const [verify]=await c.operation([{resource:'permission',operation:'verify',permission:'whatsapp.send'}]);assert.equal(verify.allowed,true,operationText(verify));
 const [denied]=await c.operation([{resource:'permission',operation:'verify',permission:'billing.manage'}]);assert.equal(denied.allowed,false,operationText(denied));
 let before=await count();
 const [status]=await c.operation([c.send(PRIVATE_CHAT,'stato',{idempotencyKey:'prova-stato-01'})]);assert.equal(status.state,'queued',operationText(status));
 await exactly(before,1,'invio');
 const [read]=await c.operation([{resource:'message',operation:'getStatus',idempotencyKey:'prova-stato-01'}]);assert.equal(read.state,'sent',operationText(read));
 before=await count();
 const [withdrawn]=await c.operation([c.send(PRIVATE_CHAT,'da ritirare',{idempotencyKey:'prova-ritiro-01'}),{resource:'message',operation:'withdraw',idempotencyKey:'={{ $json.idempotencyKey }}'}]);
 assert.deepEqual([withdrawn.outcome,withdrawn.message?.state],['withdrawn','cancelled'],operationText(withdrawn));await quiet(before);
 return 'Get Many, Verify (sì e no), Get Delivery Status «sent», Withdraw «cancelled» senza invio';
});

await scenario('S08','Template 3: esito invio (message.sent, message.ack) fino alla riga del foglio',async()=>{
 const wf=c.withCredential(await c.workflow(ACK_FLOW));
 // Google non è raggiungibile: il nodo foglio resta spento e si controlla la riga che riceverebbe.
 wf.nodes.find(n=>n.name==='Scrivi sul foglio').disabled=true;
 await c.save(wf);await c.activate(ACK_FLOW);
 try{
  const before=await count();await c.operation([c.send(PRIVATE_CHAT,'esito',{idempotencyKey:'prova-esito-01'})]);
  const [sent]=await exactly(before,1,'invio');
  await until('riga «inviato»',async()=>(await c.outputs(ACK_FLOW,'Prepara riga')).some(r=>r.stato==='inviato'&&r.providerId===sent.id&&r.chat===PRIVATE_CHAT));
  await provider.ack(sent.id,PRIVATE_CHAT,2);
  await until('riga «delivered»',async()=>(await c.outputs(ACK_FLOW,'Prepara riga')).some(r=>r.stato==='delivered'&&r.providerId===sent.id));
 }finally{await c.deactivate(ACK_FLOW);}
 return 'righe «inviato» e «delivered» con lo stesso providerId';
});

await scenario('S09','Tetto giornaliero della connessione: oltre il limite nessun invio',async()=>{
 const [{n}]=await q(`SELECT count(*)::int AS n FROM n8n_message_commands WHERE connection_id=$1 AND created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,[state.connection]);
 const [{daily_send_limit:original}]=await q('SELECT daily_send_limit FROM n8n_connections WHERE id=$1',[state.connection]);
 await q('UPDATE n8n_connections SET daily_send_limit=$2 WHERE id=$1',[state.connection,n+1]);
 try{
  let before=await count();
  const [last]=await c.operation([c.send(PRIVATE_CHAT,'ultimo consentito')]);assert.equal(last.state,'queued',operationText(last));await exactly(before,1,'ultimo consentito');
  before=await count();
  const [over]=await c.operation([c.send(PRIVATE_CHAT,'oltre il tetto')]);assert.match(operationText(over),/n8n_daily_send_limit_reached|daily sending limit/);await quiet(before);
  return `limite predefinito ${original}, abbassato a ${n+1} per la prova; il nodo mostra: «${over.error}»`;
 }finally{await q('UPDATE n8n_connections SET daily_send_limit=$2 WHERE id=$1',[state.connection,original]);}
});

await scenario('S10','Polling (GET /v1/n8n/events): cursore, solo gli eventi nuovi',async()=>{
 const headers={authorization:'Bearer '+state.secret,'x-n8n-connection':state.connection};
 const read=async after=>{const r=await call('https://connect.e2e.test/v1/n8n/events?limit=100'+(after?'&after='+encodeURIComponent(after):''),{headers});assert.equal(r.status,200,operationText(r.body));return r.body;};
 let page=await read(),pages=1;while(page.events.length===100&&pages<10){page=await read(page.cursor);pages++;}
 assert(page.cursor,'nessun cursore');
 assert.equal((await read(page.cursor)).events.length,0);
 const text='evento per il polling';await provider.inbound(PRIVATE_CHAT,text);
 const fresh=await until('evento nuovo',async()=>{const r=await read(page.cursor);return r.events.length&&r;});
 assert.equal(fresh.events.length,1);assert.equal(fresh.events[0].kind,'message.received');
 return 'implementato in Connect (cursore per connessione); il nodo Trigger non lo usa (solo webhook)';
});

await scenario('S11','Flussi PDG importati: nodi riconosciuti, esecuzione manuale con Notion simulato → invio al gruppo, restano spenti',async()=>{
 const files=(await readdir('/flows/pdg')).filter(f=>f.endsWith('.json')).sort();
 assert.equal(files.length,3,`attesi 3 flussi, trovati ${files.length}`);
 const done=[];
 for(const file of files){
  const original=JSON.parse(await readFile('/flows/pdg/'+file,'utf8'));
  const wf=c.withCredential(await c.workflow(original.id));
  assert.equal(wf.active,false,file+' è attivo');
  const notion=wf.nodes.find(n=>n.type==='n8n-nodes-base.notion'),filter=wf.nodes.find(n=>n.type==='n8n-nodes-base.filter');
  const trigger=wf.nodes.find(n=>n.type==='n8n-nodes-base.scheduleTrigger'),eulab=wf.nodes.find(n=>n.type==='n8n-nodes-eulab-connect.eulabConnect');
  const [byName,from]=filter.parameters.conditions.conditions,name=byName.rightValue;
  // Due flussi vogliono un evento della settimana in corso, uno (regia) un evento dei prossimi 7 giorni.
  const start=new Date(Date.now()+(/startOf/.test(from.rightValue)?0:3600000)).toISOString();
  wf.pinData={[notion.name]:[{json:{name,property_date:{start},property_unione:'Riga sintetica di prova'}}]};
  await c.save(wf);
  const before=await count();
  await c.manualRun(original.id,trigger.name);
  const [sent]=await exactly(before,1,file);
  const expected=original.nodes.find(n=>n.name===eulab.name).parameters.chatId;
  assert(sent.to===expected,file+': destinatario diverso dal gruppo del flusso');
  assert.match(sent.to,/^\d{18}@g\.us$/);
  assert.equal(sent.text,`${name} - ${start}\n\nRiga sintetica di prova`);
  assert.equal((await c.workflow(original.id)).active,false,file+' risulta attivo dopo la prova');
  done.push(file.replace('.json',''));
 }
 return `${done.join(', ')}: gruppo di 18 cifre e testo corretti; spenti`;
});

await scenario('S12','Licenza scaduta: nessun evento a n8n e nessun invio',async()=>{
 const reply=await c.workflow(REPLY_FLOW);if(!reply.active)await c.activate(REPLY_FLOW);
 await q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[state.customer]);
 try{
  const before=await count(),runs=(await c.executions(REPLY_FLOW)).length;
  await provider.inbound(PRIVATE_CHAT);
  const delivery=await until('consegna annullata',async()=>{const d=await lastDelivery();return d.state==='cancelled'&&d;});
  assert.equal(delivery.last_error,'license_expired');
  const external=await refused('L-0001');assert.match(external.message,/licen/i);
  const [node]=await c.operation([c.send(PRIVATE_CHAT,'licenza scaduta')]);
  assert.match(operationText(node),/licen/i);
  await quiet(before);
  assert.equal((await c.executions(REPLY_FLOW)).length,runs);
  return `consegna annullata (license_expired); invio rifiutato: «${node.error}»; template 2: esecuzione in errore, il chiamante riceve ${external.seen}`;
 }finally{await q('UPDATE licenses SET expires_at=NULL WHERE customer_id=$1',[state.customer]);}
});

await scenario('S13','Connessione revocata: messaggio in fila annullato, nessun evento né invio, «Test» fallisce',async()=>{
 const reply=await c.workflow(REPLY_FLOW);if(!reply.active)await c.activate(REPLY_FLOW);
 const before=await count();
 await provider.hold(true);
 const [first]=await c.operation([c.send(PRIVATE_CHAT,'già in consegna',{idempotencyKey:'prova-revoca-01'})]);assert.equal(first.state,'queued');
 await until('primo al provider',async()=>(await count())===before+1);
 const [second]=await c.operation([c.send(PRIVATE_CHAT,'ancora in fila',{idempotencyKey:'prova-revoca-02'})]);assert.equal(second.state,'queued');
 await sleep(7000);
 await admin('DELETE','/v1/admin/n8n-connections/'+state.connection);
 await provider.hold(false);
 const row=await until('secondo annullato',async()=>{const [r]=await q('SELECT o.state,o.error FROM n8n_message_commands m JOIN outbox o ON o.id=m.outbox_id WHERE m.connection_id=$1 AND m.command_key=$2',[state.connection,'prova-revoca-02']);return r?.state==='cancelled'&&r;});
 assert.equal(row.error,'connection_revoked');
 assert.equal((await subscriptions()).every(s=>!s.enabled),true,'il webhook resta acceso');
 await provider.inbound(PRIVATE_CHAT);
 const external=await refused('R-0001');assert.match(external.message,/revoked/i);
 await quiet(before+1);
 const test=await rest('POST','/rest/credentials/test',{credentials:{id:state.credential,name:'EULAB Connect (prova)',type:'eulabConnectApi',data:{connectionString:state.connectionString}}});
 assert.notEqual(test.status,'OK');
 const poll=await call('https://connect.e2e.test/v1/n8n/events',{headers:{authorization:'Bearer '+state.secret,'x-n8n-connection':state.connection}});
 assert.equal(poll.status,403);assert.equal(poll.body.message,'connection_revoked');
 return `in fila → cancelled (connection_revoked); template 2: esecuzione in errore, il chiamante riceve ${external.seen}; «Test»: «${test.message}»`;
});

const failed=results.filter(r=>!r.ok).length;
console.log(`\nESITO ${results.length-failed}/${results.length} scenari riusciti`);
console.log('RISULTATI '+JSON.stringify(results));
await c.closeDb();
process.exit(failed?1:0);
