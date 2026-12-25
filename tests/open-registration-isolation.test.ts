import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ConflictException,NotFoundException} from '@nestjs/common';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {TestPhoneVerifier} from '../apps/api/src/open-registration/verifier.js';
import {normalizePhone} from '../apps/api/src/open-registration/phone.js';

// EUL-2249: l'Ospite della registrazione aperta non entra nella squadra (voce 1) né nel WhatsApp personale e nella sicurezza account (voce 2).
const PHONE='+39 333 1234567',OPEN=['book.create','book.cancel','book.mine'];
const BASE=[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'},{key:'book.mine',name:'I miei posti'},{key:'users.read',name:'Utenti'}];
const WITH_TEAM=[...BASE,{key:'team.manage',name:'Squadra'}];

async function setup(h:any,appId:string,functions:{key:string;name:string}[]){
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa '+appId})).body,domain=`https://${appId}.example`;
 const conn=(await h.request('/v1/application-connections','POST',{id:appId,name:appId,customerId:customer.id,domain,integration:'web'})).body;
 const document=defineFunctions({appId,version:1,functions});
 h.setCatalogReader(async()=>structuredClone(document));
 assert.equal((await h.request(`/v1/applications/${appId}/catalog-sync`,'POST')).body.ok,true);
 const license={customerId:customer.id,appId,state:'active',expiresAt:null,features:functions.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'};
 assert.equal((await h.request('/v1/licenses','PUT',license)).status,200);
 return {customer,installationId:conn.installationId as string,domain,appId};
}
function fakeIdentityProvider(h:any){
 const users=new Map<string,any>(),calls:{path:string;method:string}[]=[];
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  calls.push({path,method});
  const [pathname,query='']=path.split('?'),user=pathname.match(/^\/users\/([^/]+)$/)?.[1];
  if(pathname==='/users'&&method==='POST'){if([...users.values()].some(u=>u.username===body.username))throw new ConflictException('presente');const id=randomUUID();users.set(id,{id,...body});return {body:null,location:'http://sso/users/'+id};}
  if(pathname==='/users'&&method==='GET'){const username=new URLSearchParams(query).get('username');return {body:[...users.values()].filter(u=>u.username===username)};}
  if(pathname.match(/^\/users\/([^/]+)\/role-mappings\/realm\/composite$/))return {body:[{name:'default-roles-eulab'}]};
  if(user&&method==='GET'){if(!users.has(user))throw new NotFoundException();return {body:users.get(user)};}
  if(user&&method==='PUT'){users.set(user,{...users.get(user),...body});return {body:null};}
  if(user&&method==='DELETE'){users.delete(user);return {body:null};}
  return {body:null};
 });
 h.setIdentitySession(async(subject:string)=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);
 return {users,calls,verifier};
}
const configure=(h:any,appId:string,functions=OPEN)=>h.request(`/v1/applications/${appId}/open-registration`,'PUT',{enabled:true,functions,dailyCap:50});
async function register(h:any,s:any,idp:any,phone=PHONE){
 const started=await h.injectRequest('/v1/open-registration/start','POST',{appId:s.appId,installationId:s.installationId,name:'Maria Rossi',phone},{'Content-Type':'application/json',Origin:s.domain});
 assert.equal(started.status,200,started.text);
 const done=await h.injectRequest('/v1/open-registration/verify','POST',{challengeId:started.body.challengeId,code:idp.verifier.last(normalizePhone(phone)!)!.code},{'Content-Type':'application/json'});
 assert.equal(done.status,200,done.text);return done.body;
}
const asGuest=(s:any,session:any)=>({Authorization:`Bearer ${session.accessToken}`,'X-Installation-Id':s.installationId,Origin:s.domain});
const noInstallation=(session:any)=>({Authorization:`Bearer ${session.accessToken}`});

test('Voce 1: l’Ospite non legge né modifica la squadra, con o senza team.manage dichiarato',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),id=randomUUID();
  // «plain»: l'app non dichiara team.manage (prima: bastava una funzione qualsiasi per leggere la squadra). «teamed»: lo dichiara.
  for(const [appId,functions] of [['plain',BASE],['teamed',WITH_TEAM]] as const){
   const s=await setup(h,appId,[...functions]);
   assert.equal((await configure(h,appId)).status,200);
   const person=await register(h,s,idp,appId==='plain'?PHONE:'+39 333 7654321');
   // caso peggiore: all'Ospite finiscono nel ruolo anche le funzioni di amministrazione
   const role=(await h.store.query('SELECT a.role_id FROM assignments a WHERE a.subject=$1',[person.subject]))[0].role_id;
   for(const f of functions.map(x=>x.key).filter(k=>!OPEN.includes(k)))await h.store.query('INSERT INTO role_permissions VALUES($1,$2,$3)',[role,appId,f]);
   const headers=asGuest(s,person.session);
   const reads:[string,string,any?][]=[['/v1/team','GET'],['/v1/team/users','GET'],['/v1/team/roles','GET'],['/v1/team/functions','GET']];
   const writes:[string,string,any?][]=[
    ['/v1/team/roles','POST',{name:'Capi',permissions:['book.create']}],[`/v1/team/roles/${id}`,'PUT',{name:'X',permissions:[]}],[`/v1/team/roles/${id}`,'DELETE'],
    [`/v1/team/users/${person.subject}/roles`,'PUT',{roleIds:[role]}],[`/v1/team/users/${person.subject}/password-reset`,'POST'],[`/v1/team/users/${person.subject}`,'DELETE'],[`/v1/team/users/${person.subject}/restore`,'POST']];
   for(const [path,method,body] of [...reads,...writes]){const r=await h.request(path,method,body,headers);assert.equal(r.status,403,`${appId} ${method} ${path} → ${r.status}`);}
   assert.equal((await h.store.query('SELECT count(*)::int AS n FROM role_permissions WHERE role_id=$1 AND permission_key=ANY($2)',[role,['team.manage']]))[0].n,functions.some(f=>f.key==='team.manage')?1:0,'nessuna modifica al ruolo');
   assert.equal((await h.store.query("SELECT count(*)::int AS n FROM roles WHERE name='Capi'"))[0].n,0);
   // senza l'installazione nell'intestazione: stessa risposta
   assert.equal((await h.request('/v1/team','GET',undefined,noInstallation(person.session))).status,403);
   // le funzioni normali dell'Ospite restano
   assert.equal((await h.request('/v1/access','GET',undefined,headers)).status,200);
   assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission:'book.create'},headers)).body.allowed,true);
   assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission:'team.manage'},headers)).body.allowed,false);
  }
 }finally{await h.close();}
});

test('Voce 1: putConfig rifiuta team.manage e le funzioni di amministrazione tra le apribili',async()=>{
 const h=await harness();try{
  fakeIdentityProvider(h);
  const s=await setup(h,'plain',[...WITH_TEAM,{key:'whatsapp.send',name:'Invia'},{key:'book.manage',name:'Gestione prenotazioni'}]);
  for(const bad of ['team.manage','users.read','whatsapp.send','book.manage']){
   const r=await configure(h,'plain',['book.create',bad]);assert.equal(r.status,400,bad+' '+JSON.stringify(r.body));
  }
  assert.deepEqual((await h.request('/v1/applications/plain/open-registration','GET')).body.functions,[],'niente salvato');
  assert.equal((await configure(h,'plain',OPEN)).status,200);
  // dato già salvato prima della correzione: a runtime le funzioni riservate non valgono comunque
  await h.store.query("UPDATE applications SET open_registration_functions='[\"book.create\",\"team.manage\",\"users.read\"]'::jsonb WHERE id='plain'");
  const idp=fakeIdentityProvider(h);const person=await register(h,s,idp);
  const role=(await h.store.query('SELECT role_id FROM assignments WHERE subject=$1',[person.subject]))[0].role_id;
  for(const f of ['team.manage','users.read'])await h.store.query('INSERT INTO role_permissions VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[role,'plain',f]);
  const access=(await h.request('/v1/access','GET',undefined,asGuest(s,person.session))).body;
  assert.deepEqual(access.functions.map((f:any)=>f.key),['book.create']);
  for(const permission of ['team.manage','users.read'])assert.equal((await h.request('/v1/authorize','POST',{installationId:s.installationId,permission},asGuest(s,person.session))).body.allowed,false,permission);
 }finally{await h.close();}
});

test('Voce 2: l’Ospite non tocca il WhatsApp personale né la sicurezza account; nessuna wa_sessions',async()=>{
 const h=await harness();try{
  const idp=fakeIdentityProvider(h),s=await setup(h,'plain',BASE);
  await configure(h,'plain');const person=await register(h,s,idp);
  const sid=randomUUID(),other=randomUUID();
  const callsBefore=idp.calls.length;
  const routes:[string,string,any?][]=[
   ['/v1/me/whatsapp','GET'],['/v1/me/whatsapp','POST',{installationIds:[s.installationId],phone:PHONE}],['/v1/me/whatsapp/reconnect','POST'],['/v1/me/whatsapp/disconnect','POST'],
   [`/v1/me/whatsapp/apps/${s.installationId}`,'POST'],[`/v1/me/whatsapp/apps/${s.installationId}`,'DELETE'],
   [`/v1/me/whatsapp/${sid}/apps/${s.installationId}`,'POST'],[`/v1/me/whatsapp/${sid}/apps/${s.installationId}`,'DELETE'],[`/v1/me/whatsapp/${sid}/reconnect`,'POST'],[`/v1/me/whatsapp/${sid}/disconnect`,'POST'],
   ['/v1/security/me','GET'],['/v1/security/me/preferences','PUT',{preferredMethod:'email'}],['/v1/security/me/profile','PUT',{firstName:'A',lastName:'B'}],
   ['/v1/security/me/authenticators/'+other,'DELETE'],['/v1/security/devices/'+other,'DELETE'],
   // altri endpoint raggiungibili da una persona con sessione
   ['/v1/sessions','GET'],['/v1/sessions/logout-all','POST'],[`/v1/sessions/${sid}/logout`,'POST'],['/v1/notifications','GET'],['/v1/notifications/read-all','POST'],['/v1/users','GET'],['/v1/catalogs','GET'],
   [`/v1/installations/${s.installationId}/whatsapp/sessions`,'GET'],[`/v1/installations/${s.installationId}/whatsapp/archives`,'GET'],[`/v1/installations/${s.installationId}/whatsapp/outbox`,'GET'],
  ];
  for(const [path,method,body] of routes)for(const headers of [noInstallation(person.session),asGuest(s,person.session)]){
   const r=await h.request(path,method,body,headers);assert.equal(r.status,403,`${method} ${path} (${Object.keys(headers).length>1?'con':'senza'} installazione) → ${r.status}`);
  }
  assert.equal((await h.store.query('SELECT count(*)::int AS n FROM wa_sessions'))[0].n,0,'nessuna wa_sessions');
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM runners"))[0].n,0);
  assert.equal(idp.calls.length,callsBefore,'nessuna chiamata al provider di identità per profilo, MFA o dispositivi');
  // le uniche cose che servono all'Ospite; «chi sono» mostra solo la sua app e nessuna email
  const me=await h.request('/v1/me','GET',undefined,noInstallation(person.session));assert.equal(me.status,200);assert.deepEqual(me.body.applications.map((a:any)=>a.appId),['plain']);assert.equal(me.body.email,'');
  for(const [path,method,body] of [['/v1/access','GET'],['/v1/context','GET'],['/v1/authorize','POST',{installationId:s.installationId,permission:'book.mine'}]] as const)assert.ok([200,201].includes((await h.request(path,method,body,asGuest(s,person.session))).status),path);
  // chi non è aperto resta identico: il suo profilo, le sue notifiche e il suo WhatsApp rispondono come prima
  const normal=randomUUID();await h.store.query("INSERT INTO identities(subject,display_name) VALUES($1,'Anna')",[normal]);
  const auth={Authorization:'Bearer '+await h.token(normal,[])};
  for(const path of ['/v1/me','/v1/me/whatsapp','/v1/notifications'])assert.equal((await h.request(path,'GET',undefined,auth)).status,200,path);
 }finally{await h.close();}
});
