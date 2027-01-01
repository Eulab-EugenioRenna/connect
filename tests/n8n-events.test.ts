import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import https from 'node:https';
import {EventEmitter} from 'node:events';
import dns from 'node:dns/promises';
// @ts-ignore JavaScript harness
import {automationFixture} from './automation-fixture.mjs';
import {seal} from '../apps/api/src/security.js';
import {AutomationService} from '../apps/api/src/automation.service.js';
import type {IdentitiesService} from '../apps/api/src/identities.service.js';
import {n8nWebhookDenial} from '../apps/api/src/n8n/events.service.js';
import {deliver,webhookEnvelope} from '../apps/runner/src/webhooks.js';
import {recordMessage} from '../apps/runner/src/message-record.js';
import {CODE_TEXT} from '../apps/api/src/open-registration/providers.js';
import {RegistrationCodeFilter} from '../apps/runner/src/registration-ack.js';
import {emitSessionState} from '../apps/runner/src/session-events.js';

const root='/v1/n8n', subscriptions=root+'/subscriptions';
const publicUrl=(i=0)=>`https://93.184.216.34/hooks/${i}`; // Synthetic destination; no real HTTP request.
const kinds=['message.received','message.interactive_response','message.sent','message.ack','bot.step','bot.completed','session.state'];
const incoming={direction:'in',fromMe:false,kind:'chat'};
const migration='infra/postgres/028-n8n-subscriptions.sql';

async function fixture(){
 const h=await automationFixture();
 try{
  await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
  await h.pg.exec(await readFile(migration,'utf8'));
  await h.pg.exec(await readFile('infra/postgres/036-n8n-billing.sql','utf8'));
  const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
  const connect=async()=>{
   const result=await h.request('/v1/admin/n8n-connections','POST',{installationId:h.installation,archiveId:h.archive,consent:true},admin);
   assert.equal(result.status,201,result.text);
   const id=result.body.connection.id;
   const call=(path:string,method='GET',body?:unknown)=>h.request(path,method,body,{Authorization:'Bearer '+result.body.secret,'x-n8n-connection':id});
   const subscribe=(input:unknown={url:publicUrl()})=>call(subscriptions,'POST',input);
   return {id,call,subscribe};
  };
  const connection=await connect();
  // Use exactly the producer's legacy insert; n8n must not change its ordinary fanout.
  const enqueue=(tx:any,id:string,session:string)=>tx.query(`INSERT INTO deliveries(id,event_id,endpoint_id)
   SELECT gen_random_uuid(),$1,id FROM webhook_endpoints WHERE wa_serves($2::uuid,installation_id) AND enabled AND billing_source_id IS NULL`,[id,session]);
  const emit=async(kind:string,payload:unknown,session=h.session,installation=h.installation,repeat=false)=>{
   const id=randomUUID();
   await h.store.transaction(async(tx:any)=>{
    await tx.query("INSERT INTO events VALUES($1,$2,$3,$4,$5,'2000-01-01')",[id,installation,session,kind,JSON.stringify(payload)]);
    await enqueue(tx,id,session);
    if(repeat){
     // A producer can retry the same fanout without queuing a duplicate for n8n.
     await enqueue(tx,id,session);
    }
   });
   return id;
  };
  const queued=(endpoint:string)=>h.q('SELECT event_id,state FROM deliveries WHERE endpoint_id=$1',[endpoint]);
  return {...h,admin,connect,connection,emit,queued};
 }catch(error){await h.close();throw error;}
}

test('n8n subscriptions: strict validation, DNS controls, ownership, secrets, replacement and quota',async t=>{
 const h=await fixture();try{
  const c=h.connection,other=await h.connect();
  const lookup=t.mock.method(dns,'lookup',async()=>[{address:'93.184.216.34',family:4},{address:'10.0.0.1',family:4}]);
  assert.equal((await c.subscribe({url:'https://synthetic.example.test'})).status,400);
  assert.equal(lookup.mock.callCount(),1);
  lookup.mock.restore();
  for(const url of ['http://93.184.216.34','https://93.184.216.34:444','https://user@93.184.216.34','https://127.0.0.1','https://[::1]','https://93.184.216.34/#fragment'])
   assert.equal((await c.subscribe({url})).status,400,url);
  assert.equal((await c.subscribe({url:publicUrl(),events:['billing.unknown']})).status,400);
  assert.equal((await c.subscribe({url:publicUrl(),events:['billing.subscription.updated']})).status,403,'serve n8n.billing');
  assert.equal((await c.subscribe({url:publicUrl(),events:[]})).status,400);
  assert.equal((await c.subscribe({url:publicUrl(),archiveId:randomUUID()})).status,403);
  const first=await c.subscribe({url:publicUrl(),archiveId:h.archive});assert.equal(first.status,201,first.text);
  assert.deepEqual(Object.keys(first.body).sort(),['id','secret']);
  const {id,secret}=first.body;
  const path=subscriptions+'/'+id;
  const found=await c.call(path);assert.equal(found.status,200,found.text);
  assert.equal(found.body.enabled,true);assert.equal(found.body.archiveId,h.archive);
  assert.deepEqual(found.body.events,['message.received']);assert(!found.text.includes(secret));
  assert.equal((await other.call(path)).status,404);assert.equal((await other.call(path,'DELETE')).status,404);
  for(let i=1;i<5;i++)assert.equal((await c.subscribe({url:publicUrl(i)})).status,201);
  assert.equal((await c.subscribe({url:publicUrl(5)})).status,409);
  const replacement=await c.subscribe();assert.equal(replacement.status,201,replacement.text);
  assert.notEqual(replacement.body.id,id);assert.notEqual(replacement.body.secret,secret);
  assert.equal((await c.call(path)).status,404);
  assert.equal((await c.call(subscriptions+'/'+replacement.body.id,'DELETE')).status,204);
  assert.equal((await c.call(subscriptions+'/'+replacement.body.id,'DELETE')).status,404);
  assert.equal((await c.subscribe({url:publicUrl(5)})).status,201);
  await h.pg.exec(await readFile(migration,'utf8'));
  const stored=await h.q('SELECT secret_cipher FROM webhook_endpoints');
  assert(!JSON.stringify(stored).includes(secret));
  assert(!JSON.stringify(await h.q('SELECT detail FROM audit')).includes(secret));
 }finally{await h.close();}
});

test('n8n webhook: filters, deduplication, legacy fanout, signing and revocation',async t=>{
 const h=await fixture();try{
  const c=h.connection;
  const primary=await c.subscribe({url:publicUrl(),events:kinds});assert.equal(primary.status,201,primary.text);
  const optIn=await c.subscribe({url:publicUrl(1),includeOwnMessages:true});assert.equal(optIn.status,201,optIn.text);
  const primaryId=primary.body.id;
  const event=await h.emit('message.received',{...incoming,archiveId:h.archive},h.session,h.installation,true);
  const legacy=randomUUID();
  await h.q('INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,$3,$4)',[legacy,h.installation,publicUrl(2),seal('legacy-synthetic')]);
  const own=await h.emit('message.received',{direction:'out',fromMe:true});
  const duplicatePayload={...incoming,kind:'interactive_response',body:{selectedButtonId:'confirm'}};
  const redundant=await h.emit('message.received',duplicatePayload);
  const selection=await h.emit('message.interactive_response',duplicatePayload);
  const mismatch=await h.emit('message.received',{...incoming,archiveId:randomUUID()});
  const unsupported=await h.emit('synthetic.unsupported',{});
  const unknown=await h.emit('message.received',{direction:'unknown',fromMe:null});
  const noArchive=randomUUID();
  await h.q("INSERT INTO wa_sessions(id,installation_id,runner_id,state,closed_at) VALUES($1,$2,'synthetic-runner','disconnected',now())",[noArchive,h.installation]);
  await h.store.transaction((tx:any)=>emitSessionState(tx,noArchive,'qr'));
  const otherArchive=randomUUID(),otherSession=randomUUID();
  await h.q("INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,'15550000003')",[otherArchive,h.installation]);
  await h.q("INSERT INTO wa_sessions(id,installation_id,runner_id,archive_id,number,state,closed_at) VALUES($1,$2,'synthetic-runner',$3,'15550000003','disconnected',now())",[otherSession,h.installation,otherArchive]);
  const foreign=await h.emit('message.received',{...incoming,archiveId:otherArchive},otherSession);
  const ids=[event,selection];
  for(const kind of ['message.sent','message.ack','bot.step','bot.completed'])ids.push(await h.emit(kind,{}));
  await h.store.transaction((tx:any)=>emitSessionState(tx,h.session,'connected'));
  ids.push((await h.q("SELECT id FROM events WHERE kind='session.state' AND session_id=$1",[h.session]))[0].id);
  assert.deepEqual((await h.queued(primaryId)).map((r:any)=>r.event_id).sort(),ids.sort());
  const included=(await h.queued(optIn.body.id)).map((r:any)=>r.event_id);
  assert(included.includes(own));assert(included.includes(redundant));assert(!included.includes(unknown));
  const unchanged=(await h.queued(legacy)).map((r:any)=>r.event_id);
  assert(unchanged.includes(own)&&unchanged.includes(mismatch)&&unchanged.includes(unsupported)&&unchanged.includes(foreign));

  const [delivery]=await h.q(`SELECT d.event_id,e.kind,e.payload,e.created_at,e.session_id,w.installation_id,w.url,w.secret_cipher,w.enabled
   FROM deliveries d JOIN events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id WHERE d.endpoint_id=$1 AND d.event_id=$2`,[primaryId,event]);
  const requests:{headers:Record<string,string>,body:string}[]=[];
  t.mock.method(https,'request',(_url:any,options:any,onResponse:any)=>{
   const req=new EventEmitter() as EventEmitter & {end:(body:string)=>void};
   req.end=body=>{requests.push({headers:options.headers,body});onResponse({resume(){},statusCode:requests.length===1?503:204});};
   return req;
  });
  const envelope=webhookEnvelope({...delivery,id:event});
  for(const status of [503,204])assert.equal(await deliver(delivery.url,delivery.secret_cipher,envelope,event),status);
  for(const {headers,body} of requests){
   assert.equal(headers['x-eulab-event-id'],event);assert.equal(JSON.parse(body).id,event);
   assert.equal(headers['x-eulab-signature'],createHmac('sha256',primary.body.secret).update(headers['x-eulab-timestamp']+'.'+body).digest('hex'));
  }
  assert.equal(requests[0].body,requests[1].body);
  const revoked=await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,h.admin);
  assert.equal(revoked.status,200,revoked.text);
  const after=await h.emit('message.received',incoming);
  assert.equal((await h.q('SELECT enabled FROM webhook_endpoints WHERE id=$1',[primaryId]))[0].enabled,false);
  assert((await h.queued(primaryId)).every((r:any)=>r.state==='cancelled'&&r.event_id!==after));
  assert((await h.queued(legacy)).some((r:any)=>r.event_id===after));
  assert.equal((await c.call(root+'/events')).status,403);
 }finally{await h.close();}
});

test('n8n webhook rechecks expiry, scope, archive, identity and rights before a retry',async()=>{
 const h=await fixture();try{
  const posted=await h.connection.subscribe();assert.equal(posted.status,201,posted.text);
  const id=posted.body.id,connection=h.connection.id;
  const event=await h.emit('message.received',incoming);
  await h.q("UPDATE deliveries SET state='retrying',attempts=1 WHERE endpoint_id=$1",[id]);
  const identities={user:async(actor:string)=>h.providerUsers.get(actor)} as IdentitiesService;
  const automations=new AutomationService(h.store,identities);
  const check=()=>n8nWebhookDenial(h.store,automations,id,event);
  assert.equal(await check(),null);
  await h.q("UPDATE n8n_connections SET expires_at=now()-interval '1 second' WHERE id=$1",[connection]);
  assert.equal(await check(),'n8n_subscription_inactive');
  await h.q("UPDATE n8n_connections SET expires_at=now()+interval '1 day',scopes='[\"n8n.send\"]' WHERE id=$1",[connection]);
  assert.equal(await check(),'n8n_subscription_inactive');
  await h.q("UPDATE n8n_connections SET scopes='[\"n8n.events\"]' WHERE id=$1",[connection]);
  await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.otherInstallation]);
  assert.equal(await check(),'n8n_subscription_inactive');
  await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.installation]);
  h.providerUsers.get(h.actor).enabled=false;
  assert.equal(await check(),'identity_provider_disabled');
  h.providerUsers.get(h.actor).enabled=true;
  await h.q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[h.customer]);
  assert.equal(await check(),'license_expired');
  await h.q('UPDATE licenses SET expires_at=NULL WHERE customer_id=$1',[h.customer]);
  assert.equal(await check(),null);
  // Revocation during the identity check cancels even a previously scheduled retry.
  const revoked=await n8nWebhookDenial(h.store,{current:async()=>{
   const response=await h.request('/v1/admin/n8n-connections/'+connection,'DELETE',undefined,h.admin);
   assert.equal(response.status,200,response.text);
   return {allowed:true,reason:'granted'};
  }},id,event);
  assert.equal(revoked,'n8n_subscription_inactive');
  assert.deepEqual(await h.queued(id),[{event_id:event,state:'cancelled'}]);
 }finally{await h.close();}
});

test('n8n poll: same envelope and filters, stable cursor with backdated timestamps, scoped to the connection',async()=>{
 const h=await fixture();try{
  const c=h.connection,other=await h.connect();
  const first=await h.emit('message.received',incoming);
  await h.emit('message.received',{direction:'out',fromMe:true});
  await h.emit('message.received',{...incoming,archiveId:randomUUID()});
  const second=await h.emit('message.received',incoming);
  const poll=(after?:string)=>c.call(root+'/events?limit=1'+(after?'&after='+encodeURIComponent(after):''));
  const a=await poll();assert.equal(a.status,200,a.text);assert.deepEqual(a.body.events.map((e:any)=>e.id),[first]);
  const b=await poll(a.body.cursor);assert.deepEqual(b.body.events.map((e:any)=>e.id),[second]);
  const c0=await poll(b.body.cursor);assert.deepEqual(c0.body,{events:[],cursor:b.body.cursor});
  const third=await h.emit('message.received',incoming);
  assert.deepEqual((await poll(b.body.cursor)).body.events.map((e:any)=>e.id),[third]);
  assert.equal((await other.call(root+'/events?after='+encodeURIComponent(b.body.cursor))).status,400);
  const late=await h.connect();
  assert.deepEqual((await late.call(root+'/events')).body,{events:[],cursor:null});
  const fourth=await h.emit('message.received',incoming);
  assert.deepEqual((await late.call(root+'/events')).body.events.map((e:any)=>e.id),[fourth]);
  assert.equal((await c.call(root+'/events?limit=101')).status,400);
  assert.equal((await c.call(root+'/events?after=junk')).status,400);
 }finally{await h.close();}
});

test('n8n disables orphaned endpoints when their connection is removed',async()=>{
 const h=await fixture();try{
  const posted=await h.connection.subscribe();assert.equal(posted.status,201,posted.text);
  const {id}=posted.body;
  const before=await h.emit('message.received',incoming);
  await h.q('DELETE FROM n8n_connections WHERE id=$1',[h.connection.id]);
  // The retired endpoint must not become an ordinary unfiltered webhook even if its flag is changed.
  await h.q('UPDATE webhook_endpoints SET enabled=true WHERE id=$1',[id]);
  assert.equal((await h.q('SELECT enabled FROM webhook_endpoints WHERE id=$1',[id]))[0].enabled,false);
  await h.emit('message.received',incoming);
  assert.deepEqual(await h.queued(id),[{event_id:before,state:'cancelled'}]);
  await h.q('DELETE FROM deliveries WHERE endpoint_id=$1',[id]);
  await h.q('DELETE FROM webhook_endpoints WHERE id=$1',[id]);
  assert.deepEqual(await h.q('SELECT 1 FROM n8n_subscriptions WHERE endpoint_id=$1',[id]),[]);
 }finally{await h.close();}
});

test('n8n cannot receive open-registration codes: the producers discard the message and its ack',async()=>{
 const h=await fixture();try{
  const posted=await h.connection.subscribe({url:publicUrl(),events:kinds,includeOwnMessages:true});assert.equal(posted.status,201,posted.text);
  const message={id:'true_15550000002@c.us_TESTCODE',fromMe:true,body:CODE_TEXT('123456'),chatId:'15550000002@c.us'};
  const session=(await h.q('SELECT * FROM wa_sessions WHERE id=$1',[h.session]))[0];
  await recordMessage(h.store,{} as any,session,message,true);
  const codes=new RegistrationCodeFilter();codes.note(message);
  assert.equal(await codes.isCode(h.store,h.session,{id:'TESTCODE'}),true);
  assert.deepEqual(await h.queued(posted.body.id),[]);
  assert.deepEqual((await h.connection.call(root+'/events')).body.events,[]);
 }finally{await h.close();}
});
