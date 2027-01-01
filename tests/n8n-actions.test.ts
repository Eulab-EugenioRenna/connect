import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {automationFixture} from './automation-fixture.mjs';
import {runOutbox,reconcileOutbox} from '../dist/server/apps/runner/src/outbox.js';
import {saveChatNames} from '../dist/server/apps/runner/src/history-sync.js';
import {Unconfirmed} from '../dist/server/apps/runner/src/openwa.js';

async function actionsFixture(){
 const h=await automationFixture();
 if(!(await h.pg.query("SELECT to_regclass('wa_contacts') AS t")).rows[0].t)await h.pg.exec(await readFile('infra/postgres/009-whatsapp-unlocked.sql','utf8'));
 await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
 const migration=await readFile('infra/postgres/029-n8n-message-commands.sql','utf8');
 await h.pg.exec(migration);
 await h.pg.exec(migration);
 const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
 async function connect(scopes=['n8n.verify']){
  const r=await h.request('/v1/admin/n8n-connections','POST',{
   installationId:h.installation,archiveId:h.archive,consent:true,scopes
  },admin);
  assert.equal(r.status,201,r.text);
  return {id:r.body.connection.id as string,secret:r.body.secret as string};
 }
 function call(c:{id:string;secret:string},path:string,method='GET',body?:unknown,key?:string){
  return h.injectRequest('/v1/n8n'+path,method,body,{
   Authorization:'Bearer '+c.secret,'X-N8n-Connection':c.id,...(body===undefined?{}:{'Content-Type':'application/json'}),
   ...(key===undefined?{}:{'Idempotency-Key':key})
  });
 }
 return {...h,admin,connect,call};
}

test('n8n sessions: returns only open sessions for the connection archive that serve its installation',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect();
  const otherArchive=randomUUID();
  await h.q('INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,$3)',[otherArchive,h.installation,'15550000003']);
  const otherSession=randomUUID(),closed=randomUUID();
  await h.q(`INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,number,state,closed_at,owner_subject) VALUES
   ($1,$3,'synthetic-runner',$4,'15550000003','connected',NULL,'synthetic-other-author'),
   ($2,$3,'synthetic-runner',$5,'15550000001','disconnected',now(),NULL)`,
  [otherSession,closed,h.installation,otherArchive,h.archive]);
  await h.q("INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,'synthetic-other-author')",[otherSession,h.installation]);
  const expected={sessions:[{id:h.session,label:null,number:'15550000001',state:'connected'}]};
  const listed=await h.call(c,'/sessions');
  assert.equal(listed.status,200,listed.text);
  assert.deepEqual(listed.body,expected);

  // A shared session is visible for this installation even if it is not the legacy owner.
  await h.q('UPDATE wa_sessions SET installation_id=$2, owner_subject=$3 WHERE id=$1',[h.session,h.otherInstallation,h.actor]);
  await h.q('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3)',[h.session,h.installation,h.actor]);
  assert.deepEqual((await h.call(c,'/sessions')).body,expected);
  await h.q('UPDATE wa_sessions SET delete_requested=true WHERE id=$1',[h.session]);
  assert.deepEqual((await h.call(c,'/sessions')).body,{sessions:[]});
  const eventsOnly=await h.connect(['n8n.events']);
  assert.equal((await h.call(eventsOnly,'/sessions')).status,403);
 }finally{await h.close();}
});

test('n8n recipients: names and IDs of the connection archive only, searchable, groups first, never message content',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect(['n8n.send']),other=randomUUID();
  await h.q('INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,$3)',[other,h.installation,'15550000003']);
  await saveChatNames({query:h.q} as any,h.archive,[{id:'120363000000000001@g.us',name:'Regia 100%'},{id:'15550000011@c.us',name:'Anna'},{id:'status@broadcast',name:'Stato'},{id:'15550000012@c.us'}]);
  await saveChatNames({query:h.q} as any,other,[{id:'120363000000000009@g.us',name:'Altro numero'}]);
  await h.q("INSERT INTO messages(id,session_id,archive_id,provider_id,chat_id,direction,kind,body) VALUES($1,$2,$3,'p1','15550000013@c.us','inbound','chat','{\"text\":\"segreto\"}')",[randomUUID(),h.session,h.archive]);
  const all=await h.call(c,'/recipients');assert.equal(all.status,200,all.text);
  assert.deepEqual(all.body.recipients,[{id:'120363000000000001@g.us',name:'Regia 100%',kind:'group'},{id:'15550000011@c.us',name:'Anna',kind:'contact'},{id:'15550000013@c.us',name:null,kind:'contact'}]);
  assert(!all.text.includes('segreto'));
  const ids=async(q:string)=>(await h.call(c,'/recipients?q='+encodeURIComponent(q))).body.recipients.map((r:any)=>r.id);
  assert.deepEqual(await ids('REGIA'),['120363000000000001@g.us']);assert.deepEqual(await ids('0%'),['120363000000000001@g.us']);assert.deepEqual(await ids('0013'),['15550000013@c.us']);
  // A later refresh changes the name and keeps the rest of the profile.
  await h.q("UPDATE wa_contacts SET profile=profile||'{\"avatar\":\"https://x\"}' WHERE chat_id='15550000011@c.us'");
  await saveChatNames({query:h.q} as any,h.archive,[{id:'15550000011@c.us',name:'Anna B'}]);
  const saved=(await h.q("SELECT profile FROM wa_contacts WHERE chat_id='15550000011@c.us'")) as any;const profile=(saved.rows??saved)[0].profile;
  assert.equal(profile.name,'Anna B');assert.equal(profile.avatar,'https://x');
  assert.equal((await h.call(await h.connect(['n8n.verify']),'/recipients')).status,403);
  assert.equal((await h.call(c,'/recipients?x=1')).status,400);
 }finally{await h.close();}
});

test('n8n verify: checks current author permissions without accepting a subject or an admin override',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect();
  const verify=(body:unknown)=>h.call(c,'/verify','POST',body);
  const result=await verify({function:'whatsapp.send'});
  assert.equal(result.status,200,result.text);
  assert.deepEqual(result.body,{allowed:true,reason:'granted'});
  assert.equal((await verify({function:'whatsapp.send',subject:h.actor,admin:true})).status,400);
  assert.equal((await verify({})).status,400);

  await h.q("DELETE FROM role_permissions WHERE role_id=$1 AND permission_key='whatsapp.send'",[h.role]);
  assert.deepEqual((await verify({function:'whatsapp.send'})).body,{allowed:false,reason:'permission_denied'});
  await h.q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[h.customer]);
  const expired=await verify({function:'whatsapp.send'});
  assert.equal(expired.status,403,expired.text);
  assert.equal(expired.body.message,'license_expired');
 }finally{await h.close();}
});

test('n8n actions: no archive reading without the read scope, and a revoked connection cannot list sessions',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect();
  // Le due rotte di lettura (EUL-2931) negano chi non ha `n8n.read`; non ne esistono altre.
  for(const path of [`/archives/${h.archive}/conversations`,`/archives/${h.archive}/messages`]){
   const r=await h.call(c,path);assert.equal(r.status,403,path);assert.equal(r.body.message,'scope_not_granted',path);
  }
  assert.equal((await h.call(c,`/archives/${h.archive}/conversations/chat/messages`)).status,404);
  const revoked=await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,h.admin);
  assert.equal(revoked.status,200,revoked.text);
  const denied=await h.call(c,'/sessions');
  assert.equal(denied.status,403,denied.text);
  assert.equal(denied.body.message,'connection_revoked');
 }finally{await h.close();}
});

const GROUP='120363000000000001@g.us';
const BODY={chatId:GROUP,text:'Avviso PDG sintetico'};
const RUNNER='synthetic-runner';
const PATH='/messages/by-key/';

test('n8n: automatic group send, stable replay after relink, and scoped status',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect(['n8n.send']),other=await h.connect(['n8n.send']);
  const send=(key:string,body:unknown=BODY)=>h.call(c,'/messages','POST',body,key);
  assert.equal((await h.call(c,'/messages','POST',BODY)).status,400);
  assert.equal((await send('short')).status,400);
  assert.equal((await send('x'.repeat(129))).status,400);
  assert.equal((await send('group-key',{...BODY,subject:h.actor,admin:true})).status,400);
  assert.equal((await send('group-key',{...BODY,sessionId:randomUUID()})).body.message,'session_scope_mismatch');
  const first=await send('group-key');assert.equal(first.status,201,first.text);
  assert.equal(first.body.sessionId,h.session);assert.equal(first.body.state,'queued');
  assert.equal((await h.call(other,PATH+'group-key')).status,404);
  assert.equal((await h.call(other,PATH+'group-key/withdraw','POST',{})).status,404);
  assert.equal((await send('group-key',{...BODY,text:'diverso'})).status,409);
  const exact=await send('explicit-key',{...BODY,sessionId:h.session});assert.equal(exact.status,201,exact.text);assert.equal(exact.body.sessionId,h.session);
  const isolated=await h.call(other,'/messages','POST',BODY,'group-key');assert.equal(isolated.status,201,isolated.text);assert.notEqual(isolated.body.id,first.body.id);
  let sends=0;
  await runOutbox(h.store,first.body.id,RUNNER,async()=>async payload=>{
   assert.deepEqual(payload,{kind:'text',to:GROUP,text:BODY.text});sends++;return 'synthetic-group-provider-id';
  });
  assert.equal(sends,1);
  const status=await h.call(c,PATH+'group-key');assert.equal(status.status,200,status.text);
  assert.equal(status.body.providerId,'synthetic-group-provider-id');assert.equal(status.body.state,'sent');
  assert.equal((await h.q("SELECT payload->>'recipientId' AS recipient FROM events WHERE kind='message.sent'"))[0].recipient,GROUP);
  const newer=randomUUID();
  await h.q("UPDATE wa_sessions SET state='disconnected',closed_at=now() WHERE id=$1",[h.session]);
  await h.q(`INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,number,state,owner_subject)
   VALUES($1,$2,$3,$4,'15550000001','connected',$5)`,[newer,h.otherInstallation,RUNNER,h.archive,h.actor]);
  await h.q('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3)',[newer,h.installation,h.actor]);
  assert.deepEqual((await send('group-key')).body,status.body);
  const relinked=await send('relinked-key');assert.equal(relinked.status,201,relinked.text);assert.equal(relinked.body.sessionId,newer);
  await h.q('UPDATE wa_sessions SET delete_requested=true WHERE id=$1',[newer]);
  const unavailable=await send('no-session-key');assert.equal(unavailable.status,409,unavailable.text);assert.equal(unavailable.body.message,'no_connected_session');
 }finally{await h.close();}
});

test('n8n: daily quota is per connection, serialized, configurable, and replays are free',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect(['n8n.send']),other=await h.connect(['n8n.send']);
  assert.equal((await h.q('SELECT daily_send_limit FROM n8n_connections WHERE id=$1',[c.id]))[0].daily_send_limit,200);
  await h.q('UPDATE n8n_connections SET daily_send_limit=1 WHERE id=$1',[c.id]);
  const send=(key:string)=>h.call(c,'/messages','POST',BODY,key);
  const keys=['quota-key-one','quota-key-two'];
  const results=await Promise.all(keys.map(send));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,429],JSON.stringify(results.map(r=>r.body)));
  const accepted=results.findIndex(r=>r.status===201),rejected=1-accepted;
  assert.equal(results[rejected].body.message,'n8n_daily_send_limit_reached');
  assert.deepEqual((await send(keys[accepted])).body,results[accepted].body);
  assert.equal((await h.call(other,'/messages','POST',BODY,keys[accepted])).status,201);
  await h.q("UPDATE n8n_message_commands SET created_at=now()-interval '1 day' WHERE connection_id=$1",[c.id]);
  assert.equal((await send(keys[rejected])).status,201);
 }finally{await h.close();}
});

test('n8n: withdraw and uncertain receipts survive outbox cleanup without reenqueuing',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect(['n8n.send']);
  const send=(key:string)=>h.call(c,'/messages','POST',BODY,key);
  const withdraw=(key:string)=>h.call(c,PATH+key+'/withdraw','POST',{});
  assert.equal((await withdraw('missing-command')).status,404);
  const queued=await send('withdraw-key');assert.equal(queued.status,201,queued.text);
  const withdrawn=await withdraw('withdraw-key');assert.equal(withdrawn.status,200,withdrawn.text);
  assert.equal(withdrawn.body.outcome,'withdrawn');assert.equal(withdrawn.body.message.state,'cancelled');
  let effects=0;
  const mustNotSend=async()=>async()=>{effects++;return 'unexpected';};
  await runOutbox(h.store,queued.body.id,RUNNER,mustNotSend);
  await h.q('DELETE FROM outbox WHERE id=$1',[queued.body.id]);
  assert.deepEqual((await withdraw('withdraw-key')).body,withdrawn.body);
  assert.deepEqual((await send('withdraw-key')).body,withdrawn.body.message);
  const unclear=await send('uncertain-key');assert.equal(unclear.status,201,unclear.text);
  await runOutbox(h.store,unclear.body.id,RUNNER,async()=>async()=>{effects++;throw new Unconfirmed('WHATSAPP_NO_ACK','synthetic-unconfirmed');});
  const uncertain=await h.call(c,PATH+'uncertain-key');assert.equal(uncertain.body.state,'uncertain');
  assert.equal((await withdraw('uncertain-key')).body.outcome,'effect_started');
  await runOutbox(h.store,unclear.body.id,RUNNER,mustNotSend);
  await reconcileOutbox(h.store,RUNNER,async()=>-1);
  const failed=await h.call(c,PATH+'uncertain-key');assert.equal(failed.body.state,'failed');
  await h.q('DELETE FROM outbox WHERE id=$1',[unclear.body.id]);
  assert.deepEqual((await send('uncertain-key')).body,failed.body);
  assert.equal((await withdraw('uncertain-key')).body.outcome,'already_terminal');
  assert.equal(effects,1);assert.equal((await h.q('SELECT count(*)::int AS n FROM outbox'))[0].n,0);
 }finally{await h.close();}
});

test('n8n runner rechecks revocation, expired licence, and rotation before provider dispatch',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect(['n8n.send']),d=await h.connect(['n8n.send']);
  const send=(connection:typeof c,key:string)=>h.call(connection,'/messages','POST',BODY,key);
  let effects=0;
  const noEffect=async()=>async()=>{effects++;return 'unexpected';};
  const first=await send(c,'revoked-key');assert.equal(first.status,201,first.text);
  assert.equal((await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,h.admin)).status,200);
  await runOutbox(h.store,first.body.id,RUNNER,async()=>undefined);
  const denied=await send(c,'revoked-after');assert.equal(denied.status,403,denied.text);assert.equal(denied.body.message,'connection_revoked');
  async function expectCancelled(id:string,reason:string){
   assert.deepEqual((await h.q('SELECT state,error FROM outbox WHERE id=$1',[id]))[0],{state:'cancelled',error:reason});
  }
  await expectCancelled(first.body.id,'connection_revoked');
  const next=await send(d,'expired-key');assert.equal(next.status,201,next.text);
  await h.q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[h.customer]);
  await runOutbox(h.store,next.body.id,RUNNER,noEffect);
  await expectCancelled(next.body.id,'license_expired');
  assert.equal((await send(d,'expired-after')).body.message,'license_expired');
  await h.q('UPDATE licenses SET expires_at=NULL WHERE customer_id=$1',[h.customer]);
  const last=await send(d,'rotate-key');assert.equal(last.status,201,last.text);
  let lookups=0;
  await runOutbox(h.store,last.body.id,RUNNER,async()=>{
   if(++lookups===2)assert.equal((await h.request('/v1/admin/n8n-connections/'+d.id+'/rotate','POST',{},h.admin)).status,201);
   return noEffect();
  });
  assert.equal(lookups,2);assert.equal(effects,0);
  await expectCancelled(last.body.id,'connection_rotated');
 }finally{await h.close();}
});
