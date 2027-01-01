import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {automationFixture} from './automation-fixture.mjs';
import {syncGroups} from '../dist/server/apps/runner/src/group-sync.js';

test('Gruppi: legge i membri, risolve i codici privati, non perde dati se un gruppo non si legge, toglie quelli lasciati',async()=>{
 const h=await automationFixture();try{
  await h.q("SELECT to_regclass('wa_groups') AS t").then(async r=>{if(!r[0].t)await h.q(await readFile('infra/postgres/034-whatsapp-gruppi.sql','utf8'));});
  const groups={'1@g.us':[{id:'15550000002@c.us',admin:true},{id:'777@lid',admin:false},{id:'888@lid',admin:false}],'2@g.us':[{id:'15550000003@c.us',admin:false}]},asked=[];
  const client={getAllChats:async()=>[{id:'15550000002@c.us',name:'Persona'},...Object.keys(groups).map(id=>({id,name:'Gruppo '+id[0]}))],
   groupMembers:async id=>{if(!groups[id])throw new Error('NO');return groups[id];},lidPhone:async id=>{asked.push(id);return id==='777@lid'?'15550000007@c.us':null;}};
  assert.deepEqual(await syncGroups({query:h.q},h.archive,client,()=>true),{groups:2,failed:0,complete:true});
  assert.deepEqual(asked,['777@lid','888@lid']);
  const url=`${h.root}/delegations/${h.grant.delegation.id}/groups`,get=(headers=h.delegated,u=url)=>h.request(u,'GET',undefined,headers);

  // Sending rights are not reading rights.
  assert.equal((await get()).status,403);
  await h.q("INSERT INTO permissions(app_id,key,name,feature_key) VALUES('synthetic-automation','whatsapp.read','Read','whatsapp')");
  await h.q("INSERT INTO role_permissions VALUES($1,'synthetic-automation','whatsapp.read')",[h.role]);
  const r=await get();assert.equal(r.status,200,JSON.stringify(r));
  assert.deepEqual(r.body.groups.map(g=>[g.id,g.name,g.members.map(m=>[m.phone,m.admin])]),[['1@g.us','Gruppo 1',[['15550000002',true],['15550000007',false],[null,false]]],['2@g.us','Gruppo 2',[['15550000003',false]]]]);
  assert.equal((await get(h.server)).status,403);
  assert.notEqual((await get({...h.delegated,'X-Connect-Delegation':'wrong'})).status,200);
  assert.notEqual((await get({...h.delegated,'X-Installation-Id':h.otherInstallation},url.replace(h.installation,h.otherInstallation))).status,200);

  const ids=async()=>(await h.q('SELECT chat_id FROM wa_groups ORDER BY 1')).map(x=>x.chat_id);
  const saved=groups['2@g.us'];delete groups['2@g.us'];
  const broken={...client,getAllChats:async()=>[{id:'1@g.us'},{id:'2@g.us'}]};
  assert.equal((await syncGroups({query:h.q},h.archive,broken,()=>true)).failed,1);
  assert.deepEqual(await ids(),['1@g.us','2@g.us']);
  assert.equal((await h.q("SELECT name FROM wa_groups WHERE chat_id='1@g.us'"))[0].name,'Gruppo 1');
  assert.equal((await syncGroups({query:h.q},h.archive,client,()=>false)).complete,false);
  assert.deepEqual(await ids(),['1@g.us','2@g.us']);
  await syncGroups({query:h.q},h.archive,{...client,getAllChats:async()=>[]},()=>true);
  assert.deepEqual(await ids(),['1@g.us','2@g.us'],'un elenco vuoto non è «nessun gruppo»');
  await syncGroups({query:h.q},h.archive,client,()=>true);
  assert.deepEqual(await ids(),['1@g.us']);assert(saved);
 }finally{await h.close();}
});
