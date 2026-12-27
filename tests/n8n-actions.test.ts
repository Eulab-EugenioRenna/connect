import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {automationFixture} from './automation-fixture.mjs';

async function actionsFixture(){
 const h=await automationFixture();
 await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
 const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
 async function connect(scopes=['n8n.verify']){
  const r=await h.request('/v1/admin/n8n-connections','POST',{
   installationId:h.installation,archiveId:h.archive,consent:true,scopes
  },admin);
  assert.equal(r.status,201,r.text);
  return {id:r.body.connection.id as string,secret:r.body.secret as string};
 }
 function call(c:{id:string;secret:string},path:string,method='GET',body?:unknown){
  return h.injectRequest('/v1/n8n'+path,method,body,{
   Authorization:'Bearer '+c.secret,'X-N8n-Connection':c.id,'Content-Type':'application/json'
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

test('n8n actions: no archive reading route, and a revoked connection cannot list sessions',async()=>{
 const h=await actionsFixture();try{
  const c=await h.connect();
  for(const path of [`/archives/${h.archive}/conversations`,`/archives/${h.archive}/conversations/chat/messages`, `/archives/${h.archive}/messages`]){
   assert.equal((await h.call(c,path)).status,404,path);
  }
  const revoked=await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,h.admin);
  assert.equal(revoked.status,200,revoked.text);
  const denied=await h.call(c,'/sessions');
  assert.equal(denied.status,403,denied.text);
  assert.equal(denied.body.message,'connection_revoked');
 }finally{await h.close();}
});
