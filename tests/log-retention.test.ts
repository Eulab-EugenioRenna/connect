import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {harness} from './harness.mjs';
import {pruneLogs} from '../apps/api/src/log-retention.js';

test('Pulizia log: gli errori risolti spariscono, i dati recenti e le conversazioni restano', async()=>{
 const h=await harness();try{
 const q=(sql:string,args:unknown[]=[])=>h.store.query(sql,args);
 const customer=randomUUID(),inst=randomUUID(),session=randomUUID(),archive=randomUUID(),okHook=randomUUID(),deadHook=randomUUID();
 await q("INSERT INTO customers(id,name) VALUES($1,'C')",[customer]);
 await q("INSERT INTO applications(id,name) VALUES('lr','LR')");
 await q("INSERT INTO installations(id,customer_id,app_id,domain,base_path,fallback_url,secret_hash) VALUES($1,$2,'lr','https://lr.test','/','https://lr.test','h')",[inst,customer]);
 await q("INSERT INTO runners(id,capacity) VALUES('r',1)");
 await q("INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,'39')",[archive,inst]);
 await q("INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,state) VALUES($1,$2,'r',$3,'connected')",[session,inst,archive]);
 await q("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$3,'https://ok.test','x'),($2,$3,'https://dead.test','x')",[okHook,deadHook,inst]);
 const event=async(ago:string)=>{const id=randomUUID();await q(`INSERT INTO events(id,installation_id,session_id,kind,payload,created_at) VALUES($1,$2,$3,'message.received','{}',now()-$4::interval)`,[id,inst,session,ago]);return id;};
 const delivery=async(e:string,endpoint:string,state:string)=>q('INSERT INTO deliveries(id,event_id,endpoint_id,state) VALUES($1,$2,$3,$4)',[randomUUID(),e,endpoint,state]);
 // ok.test: errori di ieri, poi una consegna riuscita oggi → errori spazzatura.
 await delivery(await event('1 day'),okHook,'failed');await delivery(await event('2 hours'),okHook,'delivered');
 // dead.test: errore recente senza nessun successo dopo → resta (serve a vedere il problema); errore di 40 giorni fa → via.
 await delivery(await event('1 hour'),deadHook,'failed');await delivery(await event('40 days'),deadHook,'failed');
 // In coda: non si tocca mai.
 await delivery(await event('20 days'),deadHook,'queued');
 const outbox=(state:string,ago:string)=>q(`INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,state,created_at) VALUES($1,$2,$3,$4,'h','{}','a','',$5,now()-$6::interval)`,[randomUUID(),inst,session,randomUUID(),state,ago]);
 await outbox('failed','3 hours');await outbox('uncertain','2 hours');await outbox('sent','1 hour');await outbox('failed','10 minutes');
 await q(`INSERT INTO messages(id,session_id,archive_id,provider_id,chat_id,direction,kind,body,occurred_at) VALUES($1,$2,$3,'p','c','in','text','{}',now()-interval '90 days')`,[randomUUID(),session,archive]);

 const r=await pruneLogs(h.store);
 assert.deepEqual(r,{deliveriesRecovered:1,deliveriesOld:1,outboxRecovered:2,outboxOld:0,events:1});
 assert.deepEqual((await q("SELECT w.url,d.state FROM deliveries d JOIN webhook_endpoints w ON w.id=d.endpoint_id ORDER BY w.url,d.state")).map((x:any)=>x.url+' '+x.state),
  ['https://dead.test failed','https://dead.test queued','https://ok.test delivered']);
 assert.deepEqual((await q("SELECT state FROM outbox ORDER BY created_at")).map((x:any)=>x.state),['sent','failed'],'resta solo l\'errore dopo l\'ultimo invio riuscito');
 assert.equal((await q('SELECT count(*)::int AS n FROM messages'))[0].n,1,'le conversazioni non si toccano');
 assert.equal((await q('SELECT count(*)::int AS n FROM events'))[0].n,4,'si toglie solo il vecchio senza consegne in corso');
 // Seconda volta: niente da fare.
 assert.deepEqual(await pruneLogs(h.store),{deliveriesRecovered:0,deliveriesOld:0,outboxRecovered:0,outboxOld:0,events:0});
 }finally{await h.close();}
});
