/** Lettura delle conversazioni da n8n (EUL-2931): sola lettura, solo l'archivio della connessione, solo testo. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
// @ts-ignore JavaScript harness
import {automationFixture} from './automation-fixture.mjs';

const ANNA='15550000002@c.us',BRUNO='15550000003@c.us',GROUP='120363000000000001@g.us';
const THUMBNAIL='/9j/4AAQSkZJRgABAQAAAQABAAD'+'A'.repeat(200)+'=';

async function readFixture(){
 const h=await automationFixture();
 if(!(await h.pg.query("SELECT to_regclass('wa_contacts') AS t")).rows[0].t)await h.pg.exec(await readFile('infra/postgres/009-whatsapp-unlocked.sql','utf8'));
 await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
 await h.q("INSERT INTO permissions(app_id,key,name,feature_key) VALUES('synthetic-automation','whatsapp.read','whatsapp.read','whatsapp')");
 await h.q("INSERT INTO role_permissions VALUES($1,'synthetic-automation','whatsapp.read')",[h.role]);
 const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
 const create=(body:any={})=>h.request('/v1/admin/n8n-connections','POST',{installationId:h.installation,archiveId:h.archive,consent:true,...body},admin);
 const connect=async(scopes=['n8n.read'])=>{const r=await create({scopes,...scopes.includes('n8n.read')?{readConsent:true}:{}});assert.equal(r.status,201,r.text);return {id:r.body.connection.id as string,secret:r.body.secret as string};};
 const call=(c:{id:string;secret:string},path:string,headers:any={})=>h.injectRequest('/v1/n8n'+path,'GET',undefined,{Authorization:'Bearer '+c.secret,'x-n8n-connection':c.id,...headers});
 let n=0;
 /** `minute` ordina i messaggi; `body` è quello salvato dal runner. */
 const message=async(chatId:string,minute:number,body:any,{kind='chat',direction='in',archive=h.archive,at}:any={})=>{
  const id=randomUUID();
  await h.q('INSERT INTO messages(id,session_id,archive_id,provider_id,chat_id,direction,kind,body,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
   [id,h.session,archive,'synthetic-provider-'+(++n),chatId,direction,kind,JSON.stringify(typeof body==='string'?{text:body}:body),at??new Date(Date.UTC(2026,11,1,10,minute)).toISOString()]);
  return id;
 };
 const otherArchive=async()=>{const id=randomUUID();await h.q('INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,$3)',[id,h.installation,'15550000009']);return id;};
 const audits=(action:string)=>h.q('SELECT actor,target,detail FROM audit WHERE action=$1 ORDER BY id',[action]);
 return {...h,admin,create,connect,call,message,otherArchive,audits};
}

const enabled=async(value:string|undefined,run:()=>Promise<void>)=>{
 const previous=process.env.N8N_READ_ENABLED;
 if(value===undefined)delete process.env.N8N_READ_ENABLED;else process.env.N8N_READ_ENABLED=value;
 try{await run();}finally{if(previous===undefined)delete process.env.N8N_READ_ENABLED;else process.env.N8N_READ_ENABLED=previous;}
};

test('n8n lettura: l\'ambito è spento di default, vuole il suo consenso e le connessioni esistenti non lo ricevono',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const plain=await h.create();assert.equal(plain.status,201,plain.text);
  assert.deepEqual(plain.body.connection.scopes,['n8n.events','n8n.send','n8n.verify']);
  const c={id:plain.body.connection.id,secret:plain.body.secret};
  for(const path of [`/archives/${h.archive}/conversations`,`/archives/${h.archive}/messages?chat=${ANNA}`]){
   const r=await h.call(c,path);assert.equal(r.status,403,path);assert.match(r.text,/scope_not_granted/);
  }
  // La rotazione non aggiunge ambiti.
  const rotated=await h.request(`/v1/admin/n8n-connections/${c.id}/rotate`,'POST',{},h.admin);
  assert.equal(rotated.status,201,rotated.text);assert.deepEqual(rotated.body.connection.scopes,['n8n.events','n8n.send','n8n.verify']);
  // Il consenso generale non basta per leggere: serve quello proprio della lettura.
  for(const readConsent of [undefined,false,'true'])assert.equal((await h.create({scopes:['n8n.read'],readConsent})).status,400,String(readConsent));
  const read=await h.create({scopes:['n8n.events','n8n.read'],readConsent:true});assert.equal(read.status,201,read.text);
  const [logged]=(await h.audits('n8n.connection.create')).filter((a:any)=>a.target===read.body.connection.id);
  assert.equal(logged.detail.readConsent,true);
 });}finally{await h.close();}
});

test('n8n lettura: spenta sul server finché N8N_READ_ENABLED non è true, e la pagina lo sa',async()=>{
 const h=await readFixture();try{
  const c=await h.connect();
  await enabled(undefined,async()=>{
   const r=await h.call(c,`/archives/${h.archive}/conversations`);assert.equal(r.status,403);assert.match(r.text,/scope_inactive/);
   const s=await h.request('/v1/admin/n8n-connections/settings','GET',undefined,h.admin);assert.equal(s.status,200,s.text);assert.deepEqual(s.body,{readEnabled:false});
  });
  await enabled('true',async()=>{
   assert.equal((await h.call(c,`/archives/${h.archive}/conversations`)).status,200);
   assert.deepEqual((await h.request('/v1/admin/n8n-connections/settings','GET',undefined,h.admin)).body,{readEnabled:true});
  });
  assert.equal((await h.injectRequest('/v1/admin/n8n-connections/settings','GET',undefined,{})).status,401);
 }finally{await h.close();}
});

test('n8n lettura: elenco delle conversazioni, solo l\'archivio della connessione, a pagine',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const c=await h.connect(),other=await h.otherArchive();
  await h.message(ANNA,1,'primo di Anna');await h.message(ANNA,5,'ultimo di Anna',{direction:'out'});
  await h.message(GROUP,4,'nel gruppo');await h.message(BRUNO,2,'di Bruno');
  await h.message('status@broadcast',9,'uno stato, non una conversazione');
  await h.message('15550000077@c.us',8,'di un altro numero',{archive:other});
  await h.q("INSERT INTO wa_contacts(archive_id,chat_id,profile) VALUES($1,$2,$3),($4,$5,$6)",[h.archive,ANNA,JSON.stringify({name:'Anna',avatar:'https://example.test/a.jpg'}),other,BRUNO,JSON.stringify({name:'Nome di un altro archivio'})]);

  const first=await h.call(c,`/archives/${h.archive}/conversations?limit=2`);assert.equal(first.status,200,first.text);
  assert.equal(first.headers['cache-control'],'no-store');
  assert.deepEqual(first.body.conversations,[
   {chatId:ANNA,name:'Anna',kind:'contact',lastMessageAt:'2026-12-01T10:05:00.000Z',lastMessageKind:'chat',lastMessageDirection:'out',lastMessageText:'ultimo di Anna'},
   {chatId:GROUP,name:null,kind:'group',lastMessageAt:'2026-12-01T10:04:00.000Z',lastMessageKind:'chat',lastMessageDirection:'in',lastMessageText:'nel gruppo'}]);
  assert(first.body.cursor);
  // Un messaggio nuovo fra due pagine non sposta il cursore: niente doppioni nella pagina dopo.
  await h.message(GROUP,30,'arrivato dopo');
  const second=await h.call(c,`/archives/${h.archive}/conversations?limit=2&after=${first.body.cursor}`);
  assert.deepEqual(second.body.conversations.map((x:any)=>[x.chatId,x.name]),[[BRUNO,null]]);
  assert.equal(second.body.cursor,null);

  for(const path of [`/archives/${other}/conversations`,`/archives/${other}/messages?chat=15550000077@c.us`,`/archives/${randomUUID()}/conversations`]){
   const r=await h.call(c,path);assert.equal(r.status,403,path);assert.match(r.text,/archive_scope_mismatch/);assert.doesNotMatch(r.text,/altro numero/);
  }
  assert.equal((await h.call(c,'/archives/non-uuid/conversations')).status,400);
  for(const query of ['limit=0','limit=101','limit=abc','after=zzz','extra=1',`after=${Buffer.from('a|b|c').toString('base64url')}`])
   assert.equal((await h.call(c,`/archives/${h.archive}/conversations?${query}`)).status,400,query);
  // Il cursore di una connessione non vale per un'altra.
  assert.equal((await h.call(await h.connect(),`/archives/${h.archive}/conversations?after=${first.body.cursor}`)).status,400);
 });}finally{await h.close();}
});

test('n8n lettura: messaggi di una conversazione, massimo 100 per pagina, anche con lo stesso istante',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const c=await h.connect(),at='2026-12-01T10:00:00.123456Z';
  for(let i=0;i<105;i++)await h.message(ANNA,0,`m${i}`,{at});
  await h.message(BRUNO,1,'di un\'altra chat');
  const url=`/archives/${h.archive}/messages?chat=${ANNA}`;
  const first=await h.call(c,url+'&limit=100');assert.equal(first.status,200,first.text);
  assert.equal(first.body.messages.length,100);assert(first.body.cursor);
  const second=await h.call(c,url+'&limit=100&after='+first.body.cursor);
  assert.equal(second.body.messages.length,5);assert.equal(second.body.cursor,null);
  assert.equal(new Set([...first.body.messages,...second.body.messages].map((m:any)=>m.id)).size,105);
  assert.equal((await h.call(c,url)).body.messages.length,50);
  for(const bad of [`/archives/${h.archive}/messages`,`/archives/${h.archive}/messages?chat=status@broadcast`,url+'&limit=101'])assert.equal((await h.call(c,bad)).status,400,bad);
 });}finally{await h.close();}
});

test('n8n lettura: solo testo, mai allegati, miniature o dati del contatto',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const c=await h.connect(),media={media:'data:image/jpeg;base64,'+'Q'.repeat(100),mediaAvailable:true,mimetype:'image/jpeg',filename:'segreto.jpg'};
  await h.message(ANNA,1,{text:'ciao',senderName:'Anna',quotedText:'citazione',...{mimetype:null,media:null}});
  await h.message(ANNA,2,{text:THUMBNAIL,...media},{kind:'image'});
  await h.message(ANNA,3,{text:'didascalia della foto',...media},{kind:'image'});
  await h.message(ANNA,4,{text:'iVBORw0KGgoAAAANSUhEUg'},{kind:'location'});
  await h.message(ANNA,5,{text:'Q'.repeat(64)},{kind:'sticker'});
  await h.message(ANNA,6,{text:'data:audio/ogg;base64,T2dnUw=='},{kind:'ptt'});
  // Un testo scritto dalla persona resta com'è, anche se somiglia a base64.
  await h.message(ANNA,7,{text:'Q'.repeat(64)});
  const r=await h.call(c,`/archives/${h.archive}/messages?chat=${ANNA}`);assert.equal(r.status,200,r.text);
  assert.deepEqual(r.body.messages.map((m:any)=>[m.kind,m.text]),[
   ['chat','Q'.repeat(64)],['ptt',''],['sticker',''],['location',''],['image','didascalia della foto'],['image',''],['chat','ciao']]);
  assert.deepEqual(Object.keys(r.body.messages.at(-1)).sort(),['chatId','direction','id','kind','occurredAt','senderName','text']);
  assert.doesNotMatch(r.text,/base64|segreto\.jpg|image\/jpeg|\/9j\/|citazione/);
  const list=await h.call(c,`/archives/${h.archive}/conversations`);
  await h.message(ANNA,8,{text:THUMBNAIL,...media},{kind:'video'});
  assert.equal(list.body.conversations[0].lastMessageText,'Q'.repeat(64));
  const after=await h.call(c,`/archives/${h.archive}/conversations`);
  assert.equal(after.body.conversations[0].lastMessageText,'');assert.doesNotMatch(after.text,/base64|\/9j\//);
 });}finally{await h.close();}
});

test('n8n lettura: diritti ricontrollati a ogni chiamata, revocata o scaduta = nessun dato',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const c=await h.connect();await h.message(ANNA,1,'testo riservato');
  const paths=[`/archives/${h.archive}/conversations`,`/archives/${h.archive}/messages?chat=${ANNA}`];
  const expect=async(status:number,reason?:RegExp)=>{for(const path of paths){
   const r=await h.call(c,path);assert.equal(r.status,status,path+' '+r.text);
   if(status===200)assert.match(r.text,/testo riservato/);else{assert.doesNotMatch(r.text,/testo riservato|15550000002/);assert.match(r.text,reason!);}
  }};
  await expect(200);
  await h.q("DELETE FROM role_permissions WHERE role_id=$1 AND permission_key='whatsapp.read'",[h.role]);await expect(403,/permission_denied/);
  await h.q("INSERT INTO role_permissions VALUES($1,'synthetic-automation','whatsapp.read')",[h.role]);await expect(200);
  await h.q("UPDATE licenses SET expires_at=now()-interval '1 day'");await expect(403,/license_expired/);
  await h.q('UPDATE licenses SET expires_at=NULL');
  h.providerUsers.get(h.actor).enabled=false;await expect(403,/identity_provider_disabled/);
  h.providerUsers.get(h.actor).enabled=true;await expect(200);
  await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.otherInstallation]);await expect(403,/archive_scope_mismatch/);
  await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.installation]);
  await h.q("UPDATE n8n_connections SET expires_at=now()-interval '1 second' WHERE id=$1",[c.id]);await expect(403,/connection_expired/);
  await h.q("UPDATE n8n_connections SET expires_at=now()+interval '1 day' WHERE id=$1",[c.id]);await expect(200);
  // Solo da server.
  assert.equal((await h.call(c,paths[0]!,{Origin:'https://synthetic.example.test'})).status,403);
  // Revocata mentre la richiesta è in volo, dopo il controllo della guardia: la lettura non restituisce righe.
  h.setBeforeProviderRead(async()=>{await h.q('UPDATE n8n_connections SET revoked_at=now() WHERE id=$1',[c.id]);});
  for(const path of paths){
   await h.q('UPDATE n8n_connections SET revoked_at=NULL WHERE id=$1',[c.id]);
   const r=await h.call(c,path);assert.doesNotMatch(r.text,/testo riservato/,path);
  }
  h.setBeforeProviderRead(async()=>{});
  await expect(403,/connection_revoked/);
 });}finally{await h.close();}
});

test('n8n lettura: ogni lettura finisce nel registro, senza testi né numeri',async()=>{
 const h=await readFixture();try{await enabled('true',async()=>{
  const c=await h.connect();await h.message(ANNA,1,'testo riservato');await h.message(BRUNO,2,'altro testo');
  await h.call(c,`/archives/${h.archive}/conversations`);
  await h.call(c,`/archives/${h.archive}/messages?chat=${ANNA}`);
  await h.call(c,`/archives/${h.archive}/messages?chat=${ANNA}`);
  const lists=await h.audits('n8n.conversations.read'),messages=await h.audits('n8n.messages.read');
  assert.equal(lists.length,1);assert.equal(messages.length,2);
  assert.equal(lists[0].actor,h.actor);assert.equal(lists[0].target,c.id);
  assert.deepEqual([lists[0].detail.archiveId,lists[0].detail.installationId,lists[0].detail.count],[h.archive,h.installation,2]);
  assert.equal(messages[0].detail.count,1);assert.match(messages[0].detail.chatHash,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify([...lists,...messages]),/riservato|altro testo|15550000002|15550000003/);
 });}finally{await h.close();}
});
