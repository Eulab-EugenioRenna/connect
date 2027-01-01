import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
// @ts-ignore JavaScript harness
import {automationFixture} from './automation-fixture.mjs';
import {hash} from '../apps/api/src/security.js';
import {N8nConnectionGuard} from '../apps/api/src/n8n/connection.guard.js';

/** Il fixture carica lo schema n8n; applica la 027 due volte per verificarne la rieseguibilità. */
async function n8nFixture(){
 const h=await automationFixture();
 const sql=await readFile('infra/postgres/027-n8n-connections.sql','utf8');
 await h.pg.exec(sql);await h.pg.exec(sql);
 await h.pg.exec(await readFile('infra/postgres/028-n8n-subscriptions.sql','utf8'));
 const adminHeaders=async(subject=h.actor,roles=['eulab-admin'])=>({Authorization:'Bearer '+await h.token(subject,roles)});
 const create=async(body:any={},headers?:any)=>h.request('/v1/admin/n8n-connections','POST',{installationId:h.installation,archiveId:h.archive,consent:true,...body},headers||await adminHeaders());
 const bearer=(c:{id:string;secret:string})=>({Authorization:'Bearer '+c.secret,'x-n8n-connection':c.id});
 const call=(c:{id:string;secret:string},path='/v1/n8n/me',method='GET',extra:any={})=>h.injectRequest(path,method,undefined,{...bearer(c),...extra});
 const connect=async(body:any={})=>{const r=await create(body);assert.equal(r.status,201,JSON.stringify(r.body));return {id:r.body.connection.id as string,secret:r.body.secret as string,view:r.body.connection};};
 return {...h,adminHeaders,create,bearer,call,connect};
}

test('n8n: migrazione additiva e rieseguibile, creazione con segreto mostrato una volta e solo hash a riposo',async()=>{
 const h=await n8nFixture();try{
 assert.equal((await h.q('SELECT count(*)::int AS n FROM n8n_connections'))[0].n,0);
 // La stessa migrazione, rieseguita a connessioni presenti, non le tocca.
 const first=await h.connect();
 await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
 assert.equal((await h.q('SELECT count(*)::int AS n FROM n8n_connections'))[0].n,1);
 assert(first.secret.startsWith('n8nc_')&&first.secret.length>40);
 const row=(await h.q('SELECT * FROM n8n_connections WHERE id=$1',[first.id]))[0];
 assert.equal(row.secret_hash,hash(first.secret));assert.equal(row.actor,h.actor);assert.equal(row.installation_id,h.installation);assert.equal(row.archive_id,h.archive);
 assert(!JSON.stringify(row).includes(first.secret));
 assert.deepEqual(first.view.scopes,['n8n.events','n8n.send','n8n.verify']);assert.equal(first.view.number,'15550000001');assert.equal(first.view.status,'active');
 const days=(new Date(first.view.expiresAt).getTime()-Date.now())/86400000;assert(days>89.9&&days<=90,String(days));
 // Elenco e audit non contengono mai il segreto né il suo hash.
 const listed=await h.request('/v1/admin/n8n-connections?installationId='+h.installation,'GET',undefined,await h.adminHeaders());
 assert.equal(listed.status,200);assert.equal(listed.body.length,1);
 for(const text of [listed.text,JSON.stringify(await h.q('SELECT * FROM audit')),JSON.stringify(await h.request('/v1/overview'))]){assert(!text.includes(first.secret));assert(!text.includes(row.secret_hash));}
 assert.equal((await h.q("SELECT count(*)::int AS n FROM audit WHERE action='n8n.connection.create' AND target=$1",[first.id]))[0].n,1);
 // Scadenza personalizzata, oltre il tetto di 366 giorni no; ambito sconosciuto no; campi in più no (nessun subject/admin dal chiamante).
 assert.equal((await h.create({expiresInDays:30})).status,201);
 assert.equal((await h.create({expiresInDays:367})).status,400);
 assert.equal((await h.create({scopes:['n8n.root']})).status,400);
 assert.equal((await h.create({actor:'synthetic-other-author',admin:true})).status,400);
 // Senza consenso esplicito niente connessione.
 for(const consent of [undefined,false,'true'])assert.equal((await h.create({consent})).status,400);
 // Solo admin crea; un admin senza i diritti reali sull'installazione non crea (nessun bypass); l'archivio deve servire l'installazione.
 assert.equal((await h.create({},await h.adminHeaders(h.actor,[]))).status,403);
 assert.equal((await h.create({},await h.adminHeaders('operator'))).status,403);
 assert.equal((await h.create({installationId:h.otherInstallation})).status,404);
 // n8n.read: lo si può creare solo se l'autore ha davvero whatsapp.read.
 assert.equal((await h.create({scopes:['n8n.read'],readConsent:true})).status,403);
 await h.q("INSERT INTO permissions(app_id,key,name,feature_key) VALUES('synthetic-automation','whatsapp.read','whatsapp.read','whatsapp')");
 await h.q("INSERT INTO role_permissions VALUES($1,'synthetic-automation','whatsapp.read')",[h.role]);
 const read=await h.create({scopes:['n8n.read'],readConsent:true});assert.equal(read.status,201);assert.deepEqual(read.body.connection.scopes,['n8n.read']);
 }finally{await h.close();}
});

test('n8n: uso, credenziale errata, solo da server e ambiti; il segreto d\'installazione e il token utente non valgono',async()=>{
 const h=await n8nFixture();try{
 const c=await h.connect();
 const me=await h.call(c);assert.equal(me.status,200,me.text);
 assert.equal(me.body.installationId,h.installation);assert.equal(me.body.number,'15550000001');assert.deepEqual(me.body.scopes,['n8n.events','n8n.send','n8n.verify']);assert.equal(me.body.expiresAt,c.view.expiresAt);assert.deepEqual(me.body.current,{allowed:true,reason:'granted'});
 assert(!me.text.includes(c.secret)&&!me.text.includes('secret_hash'));
 const used=(await h.q('SELECT last_used_at FROM n8n_connections WHERE id=$1',[c.id]))[0];assert(used.last_used_at);
 assert.equal((await h.q("SELECT count(*)::int AS n FROM audit WHERE action='n8n.connection.use' AND target=$1",[c.id]))[0].n,1);
 // Le azioni passano la guardia prima di convalidare l'input.
 for(const [path,method,status] of [['/v1/n8n/messages','POST',400],['/v1/n8n/verify','POST',400],['/v1/n8n/events','GET',200],['/v1/n8n/subscriptions','POST',400],['/v1/n8n/sessions','GET',200]] as const)assert.equal((await h.call(c,path,method)).status,status,path);
 // Credenziale errata, mancante, di un'altra connessione, o di tipo diverso: sempre 401 uniforme.
 const other=await h.connect();
 const bad=[
  {Authorization:'Bearer '+c.secret+'x','x-n8n-connection':c.id},{Authorization:'Bearer '+other.secret,'x-n8n-connection':c.id},
  {Authorization:'Bearer '+c.secret,'x-n8n-connection':'00000000-0000-4000-8000-000000000000'},{Authorization:'Bearer '+c.secret,'x-n8n-connection':'non-un-uuid'},
  {Authorization:'Bearer '+c.secret},{'x-n8n-connection':c.id},{},
  {Authorization:'Bearer '+h.secret,'x-n8n-connection':c.id},
  {...await h.adminHeaders(),'x-n8n-connection':c.id}
 ];
 const bodies=new Set<string>();
 for(const headers of bad){const r=await h.injectRequest('/v1/n8n/me','GET',undefined,headers);assert.equal(r.status,401,JSON.stringify(headers));bodies.add(r.text);}
 assert.equal(bodies.size,1,'stessa risposta per id errato e segreto errato');
 // L'intestazione di installazione non apre nulla: nemmeno con il segreto d'installazione.
 assert.equal((await h.call(c,'/v1/n8n/me','GET',{'X-Installation-Id':h.installation,'X-Installation-Secret':h.secret})).status,200);
 assert.equal((await h.injectRequest('/v1/n8n/me','GET',undefined,{'X-Installation-Id':h.installation,'X-Installation-Secret':h.secret})).status,401);
 // Solo da server.
 assert.equal((await h.call(c,'/v1/n8n/me','GET',{Origin:'https://synthetic.example.test'})).status,403);
 assert.equal((await h.call(c,'/v1/n8n/messages','POST',{'Sec-Fetch-Site':'cross-site'})).status,403);
 assert.equal((await h.call(c,'/v1/n8n/me','GET',{'Sec-Fetch-Site':'same-origin'})).status,403);
 // Ambito: una connessione con solo gli eventi non invia.
 const eventsOnly=await h.connect({scopes:['n8n.events']});
 const events=await h.call(eventsOnly,'/v1/n8n/events');assert.equal(events.status,200,events.text);assert.deepEqual(events.body,{events:[],cursor:null});
 const sendOnly=await h.connect({scopes:['n8n.send']});
 assert.equal((await h.call(sendOnly,'/v1/n8n/events')).status,403);
 assert.equal((await h.call(sendOnly,'/v1/n8n/subscriptions','POST')).status,403);
 const denied=await h.call(eventsOnly,'/v1/n8n/messages','POST');assert.equal(denied.status,403);assert.match(denied.text,/scope_not_granted/);
 assert.equal((await h.q("SELECT count(*)::int AS n FROM audit WHERE action='n8n.connection.denied' AND target=$1",[eventsOnly.id]))[0].n,1);
 // Le rotte admin non accettano la credenziale della connessione.
 assert.equal((await h.injectRequest('/v1/admin/n8n-connections','GET',undefined,h.bearer(c))).status,401);
 }finally{await h.close();}
});

test('n8n: scaduta, revocata, ruotata',async()=>{
 const h=await n8nFixture();try{
 const c=await h.connect();
 assert.equal((await h.call(c,'/v1/n8n/messages','POST')).status,400);
 // Scaduta: il segreto è giusto, ma non vale più.
 await h.q("UPDATE n8n_connections SET expires_at=now()-interval '1 second' WHERE id=$1",[c.id]);
 for(const path of ['/v1/n8n/me','/v1/n8n/messages']){const r=await h.call(c,path,path.endsWith('me')?'GET':'POST');assert.equal(r.status,403);assert.match(r.text,/connection_expired/);}
 assert.equal((await h.request('/v1/admin/n8n-connections','GET',undefined,await h.adminHeaders())).body[0].status,'expired');
 await h.q("UPDATE n8n_connections SET expires_at=now()+interval '1 day' WHERE id=$1",[c.id]);
 assert.equal((await h.call(c)).status,200);
 // Revoca: immediata, idempotente, non si ruota più.
 const admin=await h.adminHeaders();
 const revoked=await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,admin);assert.equal(revoked.status,200);assert.equal(revoked.body.status,'revoked');
 assert.equal((await h.request('/v1/admin/n8n-connections/'+c.id,'DELETE',undefined,admin)).status,200);
 const after=await h.call(c,'/v1/n8n/messages','POST');assert.equal(after.status,403);assert.match(after.text,/connection_revoked/);
 assert.equal((await h.call(c)).status,403);
 assert.equal((await h.request(`/v1/admin/n8n-connections/${c.id}/rotate`,'POST',{},admin)).status,409);
 assert.equal((await h.request('/v1/admin/n8n-connections/'+'00000000-0000-4000-8000-000000000000','DELETE',undefined,admin)).status,404);
 assert.equal((await h.request('/v1/admin/n8n-connections/non-uuid','DELETE',undefined,admin)).status,400);
 assert.equal((await h.q("SELECT count(*)::int AS n FROM audit WHERE action='n8n.connection.revoke' AND target=$1",[c.id]))[0].n,1);
 // Rotazione: nuovo segreto una sola volta, il vecchio muore subito; solo l'autore ruota.
 const d=await h.connect();
 const rotated=await h.request(`/v1/admin/n8n-connections/${d.id}/rotate`,'POST',{expiresInDays:10},admin);assert.equal(rotated.status,201,rotated.text);
 assert.notEqual(rotated.body.secret,d.secret);assert.equal(rotated.body.connection.revision,2);
 const days=(new Date(rotated.body.connection.expiresAt).getTime()-Date.now())/86400000;assert(days>9.9&&days<=10);
 assert.equal((await h.call(d)).status,401);
 assert.equal((await h.call({id:d.id,secret:rotated.body.secret})).status,200);
 assert.equal((await h.q('SELECT secret_hash FROM n8n_connections WHERE id=$1',[d.id]))[0].secret_hash,hash(rotated.body.secret));
 assert.equal((await h.request(`/v1/admin/n8n-connections/${d.id}/rotate`,'POST',{},await h.adminHeaders('synthetic-other-author'))).status,403);
 assert.equal((await h.q("SELECT count(*)::int AS n FROM audit WHERE action='n8n.connection.rotate' AND target=$1",[d.id]))[0].n,1);
 // Un altro admin può revocare (direzione sicura).
 assert.equal((await h.request('/v1/admin/n8n-connections/'+d.id,'DELETE',undefined,await h.adminHeaders('synthetic-other-author'))).status,200);
 assert.equal((await h.call({id:d.id,secret:rotated.body.secret})).status,403);
 }finally{await h.close();}
});

test('n8n: a ogni uso si ricontrollano licenza, ruolo, membership, identità e installazione dell\'autore, senza bypass admin',async()=>{
 const h=await n8nFixture();try{
 const c=await h.connect();
 const send=()=>h.call(c,'/v1/n8n/messages','POST');
 const expect=async(status:number,reason?:string)=>{const r=await send();assert.equal(r.status,status,r.text);if(reason)assert.match(r.text,new RegExp(reason));};
 await expect(400);
 // Licenza scaduta e poi ripristinata.
 await h.q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[h.customer]);
 await expect(403,'license_expired');
 assert.equal((await h.call(c)).status,200);assert.equal((await h.call(c)).body.current.reason,'license_expired');
 await h.q('UPDATE licenses SET expires_at=NULL WHERE customer_id=$1',[h.customer]);await expect(400);
 await h.q("UPDATE licenses SET state='suspended' WHERE customer_id=$1",[h.customer]);await expect(403,'license_inactive');
 await h.q("UPDATE licenses SET state='active' WHERE customer_id=$1",[h.customer]);await expect(400);
 // Funzione non più acquistata.
 await h.q("UPDATE entitlements SET purchased=false WHERE customer_id=$1 AND feature_key='whatsapp'",[h.customer]);await expect(403,'feature_not_purchased');
 await h.q("UPDATE entitlements SET purchased=true WHERE customer_id=$1 AND feature_key='whatsapp'",[h.customer]);await expect(400);
 // Ruolo tolto: l'autore resta admin tecnico (può gestire), ma la connessione non lo eredita.
 const assignment=(await h.q('SELECT * FROM assignments WHERE subject=$1',[h.actor]))[0];
 await h.q('DELETE FROM assignments WHERE subject=$1',[h.actor]);
 await expect(403,'permission_denied');
 assert.equal((await h.request('/v1/admin/n8n-connections','GET',undefined,await h.adminHeaders())).status,200);
 assert.equal((await h.create({},await h.adminHeaders())).status,403);
 await h.q('INSERT INTO assignments(subject,customer_id,app_id,role_id) VALUES($1,$2,$3,$4)',[assignment.subject,assignment.customer_id,assignment.app_id,assignment.role_id]);await expect(400);
 // Una sola funzione tolta dal ruolo: l'ambito che la richiede si ferma, quelli che non la richiedono no.
 await h.q("DELETE FROM role_permissions WHERE role_id=$1 AND permission_key='whatsapp.send'",[h.role]);
 await expect(403,'permission_denied');assert.equal((await h.call(c,'/v1/n8n/verify','POST')).status,400);
 await h.q("INSERT INTO role_permissions VALUES($1,'synthetic-automation','whatsapp.send')",[h.role]);await expect(400);
 // Membership, identità, installazione, collegamento locale, revoca dell'accesso.
 await h.q('UPDATE memberships SET enabled=false WHERE subject=$1',[h.actor]);await expect(403,'membership_disabled');
 await h.q('UPDATE memberships SET enabled=true WHERE subject=$1',[h.actor]);await expect(400);
 h.providerUsers.get(h.actor).enabled=false;await expect(403,'identity_provider_disabled');
 h.providerUsers.get(h.actor).enabled=true;await expect(400);
 await h.q('UPDATE installations SET enabled=false WHERE id=$1',[h.installation]);
 await expect(403,'installation_disabled');
 await h.q('UPDATE installations SET enabled=true WHERE id=$1',[h.installation]);
 await h.q('DELETE FROM local_links WHERE installation_id=$1 AND subject=$2',[h.installation,h.actor]);await expect(403,'identity_not_linked');
 await h.q("INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,'synthetic-user',$2)",[h.installation,h.actor]);await expect(400);
 // Il numero non è più al servizio di questa installazione.
 await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.otherInstallation]);await expect(403,'archive_scope_mismatch');
 await h.q('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[h.archive,h.installation]);await expect(400);
 }finally{await h.close();}
});

test('n8n: l\'ambito n8n.read resta inattivo finché non lo accende N8N_READ_ENABLED',async()=>{
 const connection={id:'c1',installation_id:'i1',app_id:'a',archive_id:'x',actor:'u',scopes:['n8n.read']};
 const service:any={authenticate:async()=>connection,lifecycle:()=>null,evaluate:async()=>({allowed:true,reason:'granted'}),recordUse:async()=>{}};
 const guard=new N8nConnectionGuard(service,{getAllAndOverride:()=>'n8n.read'} as any);
 const context=(req:any)=>({switchToHttp:()=>({getRequest:()=>req}),getHandler:()=>null,getClass:()=>null}) as any;
 const request=()=>({headers:{authorization:'Bearer s','x-n8n-connection':'c1'},method:'GET',path:'/v1/n8n/archives'});
 const previous=process.env.N8N_READ_ENABLED;
 try{
  delete process.env.N8N_READ_ENABLED;
  await assert.rejects(guard.canActivate(context(request())),/scope_inactive/);
  process.env.N8N_READ_ENABLED='true';
  const req:any=request();assert.equal(await guard.canActivate(context(req)),true);assert.equal(req.n8n.actor,'u');assert.equal(req.n8n.scope,'n8n.read');
 }finally{if(previous===undefined)delete process.env.N8N_READ_ENABLED;else process.env.N8N_READ_ENABLED=previous;}
});
