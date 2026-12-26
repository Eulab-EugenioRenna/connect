import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {emitSessionState,SESSION_EVENT} from '../apps/runner/src/session-events.js';
import {webhookEnvelope} from '../apps/runner/src/webhooks.js';

const C='00000000-0000-4000-a000-000000000001',I='00000000-0000-4000-a000-000000000002',A='00000000-0000-4000-a000-000000000003',S='00000000-0000-4000-a000-000000000004',E1='00000000-0000-4000-a000-000000000005',E2='00000000-0000-4000-a000-000000000006',E3='00000000-0000-4000-a000-000000000007';
const NUMBER='15550000001';

const opened:PGlite[]=[];
after(async()=>{await Promise.all(opened.map(p=>p.close()));});
async function fixture(){
 const pg=new PGlite();opened.push(pg);
 for(const f of (await readdir('infra/postgres')).filter(f=>/^\d+.*\.sql$/.test(f)).sort())await pg.exec(await readFile('infra/postgres/'+f,'utf8'));
 await pg.query("INSERT INTO customers(id,name) VALUES($1,'Synthetic customer')",[C]);
 await pg.query("INSERT INTO applications(id,name) VALUES('synthetic-app','Synthetic app')");
 await pg.query("INSERT INTO installations(id,customer_id,app_id,domain,fallback_url,secret_hash) VALUES($1,$2,'synthetic-app','https://synthetic.example.test','https://synthetic.example.test/functions','synthetic-hash')",[I,C]);
 await pg.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'synthetic-runner','pairing')",[S,I]);
 await pg.query("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher,enabled) VALUES($1,$2,'https://synthetic.example.test/a','synthetic-cipher',true),($3,$2,'https://synthetic.example.test/b','synthetic-cipher',true),($4,$2,'https://synthetic.example.test/off','synthetic-cipher',false)",[E1,I,E2,E3]);
 const emit=(state:any,at?:Date)=>pg.transaction(tx=>emitSessionState(tx as any,S,state,at));
 const events=async(kind=SESSION_EVENT)=>(await pg.query("SELECT id,kind,payload,created_at FROM events WHERE session_id=$1 AND kind=$2 ORDER BY created_at,id",[S,kind])).rows as any[];
 return {pg,emit,events};
}

test('session.state: connected, qr, disconnected, closed con payload {sessionId,archiveId,state,observedAt} e nessun duplicato per lo stesso stato',async()=>{
 const {pg,emit,events}=await fixture();
 const at=new Date('2026-12-26T10:00:00.000Z');
 assert.equal(await emit('qr',at),true);
 assert.equal(await emit('qr'),false,'il QR che ruota non genera un nuovo evento');
 await pg.query("INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,$3)",[A,I,NUMBER]);
 await pg.query("UPDATE wa_sessions SET state='connected',number=$2,archive_id=$3,qr=null WHERE id=$1",[S,NUMBER,A]);
 assert.equal(await emit('connected'),true);
 assert.equal(await emit('connected'),false);
 await pg.query("UPDATE wa_sessions SET state='failed' WHERE id=$1",[S]);
 assert.equal(await emit('disconnected'),true);
 assert.equal(await emit('disconnected'),false);
 await pg.query("UPDATE wa_sessions SET state='pairing' WHERE id=$1",[S]);
 assert.equal(await emit('qr'),true,'dopo un altro stato, il QR torna a essere un cambio di stato');
 await pg.query("UPDATE wa_sessions SET state='disconnected',closed_at=now() WHERE id=$1",[S]);
 assert.equal(await emit('closed'),true);
 assert.equal(await emit('closed'),false);
 const rows=await events();
 assert.deepEqual(rows.map(r=>r.payload.state),['qr','connected','disconnected','qr','closed']);
 for(const r of rows)assert.deepEqual(Object.keys(r.payload).sort(),['archiveId','observedAt','sessionId','state']);
 assert.deepEqual(rows[0].payload,{sessionId:S,archiveId:null,state:'qr',observedAt:at.toISOString()},'prima del collegamento l\'archivio non c\'è');
 assert.equal(rows[1].payload.archiveId,A);assert.ok(!Number.isNaN(Date.parse(rows[1].payload.observedAt)));
 assert.ok(!JSON.stringify(rows).includes(NUMBER),'nessun numero in chiaro');
 assert.ok(!JSON.stringify(rows).includes('qr":"'),'il contenuto del QR non viene mai inviato');
});

test('session.state: stessa transazione del cambio di stato (rollback annulla evento e consegne), più cambi nella stessa transazione restano ordinati',async()=>{
 const {pg,emit,events}=await fixture();
 await assert.rejects(pg.transaction(async tx=>{await tx.query("UPDATE wa_sessions SET state='failed' WHERE id=$1",[S]);await emitSessionState(tx as any,S,'disconnected');throw new Error('rollback');}),/rollback/);
 assert.equal((await events()).length,0);assert.equal((await pg.query('SELECT 1 FROM deliveries')).rows.length,0);
 assert.equal((await pg.query('SELECT state FROM wa_sessions WHERE id=$1',[S])).rows[0].state,'pairing');
 // Chiusura esplicita: disconnected poi closed nella stessa transazione.
 await pg.transaction(async tx=>{await tx.query("UPDATE wa_sessions SET state='disconnected',closed_at=now() WHERE id=$1",[S]);await emitSessionState(tx as any,S,'disconnected');await emitSessionState(tx as any,S,'closed');});
 assert.deepEqual((await events()).map(r=>r.payload.state),['disconnected','closed']);
 assert.equal(await emit('closed'),false);
});

test('session.state: consegne agli stessi endpoint degli altri eventi (attivi), stessa busta e stessa firma',async()=>{
 const {pg,emit,events}=await fixture();
 await emit('qr');
 const [e]=await events();
 const deliveries=(await pg.query('SELECT endpoint_id,state,attempts FROM deliveries WHERE event_id=$1 ORDER BY endpoint_id',[e.id])).rows as any[];
 assert.deepEqual(deliveries.map(d=>d.endpoint_id),[E1,E2],'solo gli endpoint abilitati dell\'installazione');
 assert.deepEqual(deliveries.map(d=>[d.state,d.attempts]),[['queued',0],['queued',0]],'stesso stato iniziale e stessi tentativi degli altri eventi (il retry è del worker webhooks)');
 const envelope=webhookEnvelope({...e,installation_id:I,session_id:S});
 assert.deepEqual(Object.keys(envelope),['id','kind','createdAt','installationId','sessionId','payload']);
 assert.equal(envelope.kind,'session.state');assert.equal(envelope.installationId,I);assert.equal(envelope.payload.state,'qr');
 // Stessa forma di consegna di un evento esistente: stesse colonne e stesso SQL degli INSERT di main.ts.
 const main=await readFile('apps/runner/src/main.ts','utf8'),mine=await readFile('apps/runner/src/session-events.ts','utf8');
 const deliverySql="INSERT INTO deliveries(id,event_id,endpoint_id) SELECT gen_random_uuid(),$1,id FROM webhook_endpoints WHERE wa_serves($2::uuid,installation_id) AND enabled=true AND billing_source_id IS NULL";
 assert.ok(main.includes(deliverySql)&&mine.includes(deliverySql));
});

test('session.state: gli eventi esistenti non cambiano',async()=>{
 const {pg,emit}=await fixture();
 const before=await pg.query("INSERT INTO events(id,installation_id,session_id,kind,payload) VALUES($1,$2,$3,'connection.state','{\"state\":\"CONNECTED\"}'),($4,$2,$3,'message.received','{\"providerId\":\"p\"}') RETURNING *",['00000000-0000-4000-a000-0000000000a1',I,S,'00000000-0000-4000-a000-0000000000a2']);
 await emit('connected');await emit('disconnected');
 const after=await pg.query("SELECT * FROM events WHERE kind<>$1 ORDER BY id",[SESSION_EVENT]);
 assert.deepEqual(after.rows,before.rows.sort((a:any,b:any)=>a.id<b.id?-1:1),'righe esistenti identiche');
 assert.equal((await pg.query("SELECT 1 FROM events WHERE kind='connection.state'")).rows.length,1,'un evento di altro tipo non conta come ultimo session.state');
 // La funzione event() e i punti emessi di main.ts sono rimasti invariati.
 const main=await readFile('apps/runner/src/main.ts','utf8');
 assert.ok(main.includes("await tx.query('INSERT INTO events VALUES($1,COALESCE((SELECT installation_id FROM wa_sessions WHERE id=$3),$2),$3,$4,$5,now())',[id,session.installation_id,session.id,kind,JSON.stringify(payload)]);"));
 for(const kind of ["'connection.state'","'connection.connected'","'connection.disconnected'","'message.ack'","'call.incoming'","'call.state'"])assert.ok(main.includes(kind),kind);
 assert.ok(main.includes('await emitSessionState(tx,id,\'connected\')')&&main.includes("emitSessionState(tx,s.id,'closed')"));
});
