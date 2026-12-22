import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {harness} from './harness.mjs';

test('WhatsApp della persona: una connessione, usata da più app EULAB', async()=>{
 const h=await harness();try{
 const q=(sql:string,args:unknown[]=[])=>h.store.query(sql,args);
 const me=randomUUID(),customer=randomUUID(),alora=randomUUID(),agenda=randomUUID(),other=randomUUID();
 h.setIdentityRequest(async()=>({body:{firstName:'Anna',lastName:'Neri',email:'anna@example.test'}}));
 await q("INSERT INTO identities(subject,display_name) VALUES($1,'Anna Neri')",[me]);
 await q("INSERT INTO customers(id,name) VALUES($1,'Salone Uno')",[customer]);
 await q("INSERT INTO applications(id,name) VALUES('wa-a','ALORA'),('wa-b','Agenda'),('wa-c','Cassa')");
 await q("INSERT INTO memberships(subject,customer_id) VALUES($1,$2)",[me,customer]);
 const install=(id:string,app:string,domain:string)=>q("INSERT INTO installations(id,customer_id,app_id,domain,base_path,fallback_url,secret_hash) VALUES($1,$2,$3,$4,'/',$4,'h')",[id,customer,app,domain]);
 await install(alora,'wa-a','https://alora.example.test');await install(agenda,'wa-b','https://agenda.example.test');await install(other,'wa-c','https://cassa.example.test');
 await q("INSERT INTO licenses(customer_id,app_id,state) VALUES($1,'wa-a','active'),($1,'wa-b','active')",[customer]);
 await q("INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,'u1',$3),($2,'u2',$3)",[alora,agenda,me]);
 await q("INSERT INTO runners(id,capacity) VALUES('runner-wa',5)");
 const auth={Authorization:'Bearer '+await h.token(me,[])};
 const get=async()=>(await h.request('/v1/me/whatsapp','GET',undefined,auth)).body;

 let state=await get();
 assert.equal(state.connection,null);
 assert.deepEqual(state.apps.map((a:any)=>[a.appName,a.using]),[['ALORA',false],['Agenda',false]]);

 // Solo app che la persona può aprire.
 assert.equal((await h.request('/v1/me/whatsapp','POST',{installationIds:[other]},auth)).status,403);
 // Collegamento da ALORA: la connessione è della persona.
 const created=await h.request('/v1/me/whatsapp','POST',{installationIds:[alora],phone:'+39 333 1234567'},auth);
 assert.equal(created.status,201,JSON.stringify(created.body));
 const sessionId=created.body.id;
 assert.equal((await q('SELECT owner_subject,installation_id FROM wa_sessions WHERE id=$1',[sessionId]))[0].owner_subject,me);
 state=await get();
 assert.equal(state.connection.id,sessionId);assert.equal(state.connection.method,'phone');
 assert.deepEqual(state.apps.map((a:any)=>[a.appName,a.using]),[['ALORA',true],['Agenda',false]]);

 // L'altra app vede subito la stessa connessione.
 assert.equal((await h.request('/v1/me/whatsapp/apps/'+agenda,'POST',undefined,auth)).status,200);
 const seen=await h.request(`/v1/installations/${agenda}/whatsapp/sessions`,'GET');
 assert.deepEqual(seen.body.map((s:any)=>[s.id,s.shared,s.personal]),[[sessionId,true,true]]);
 // Connesso: archivio e messaggi leggibili anche dall'app aggiunta; gli eventi arrivano a tutte e due.
 const archive=randomUUID();
 await q("INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,'393331234567')",[archive,alora]);
 await q("UPDATE wa_sessions SET archive_id=$2,number='393331234567',state='connected' WHERE id=$1",[sessionId,archive]);
 await q("INSERT INTO messages(id,session_id,archive_id,provider_id,chat_id,direction,kind,body,occurred_at) VALUES($1,$2,$3,'p1','39111@c.us','in','text','{\"text\":\"ciao\"}',now())",[randomUUID(),sessionId,archive]);
 const messages=await h.request(`/v1/installations/${agenda}/whatsapp/archives/${archive}/messages`,'GET');
 assert.deepEqual(messages.body.map((m:any)=>m.body.text),['ciao']);
 assert.equal((await h.request(`/v1/installations/${other}/whatsapp/archives/${archive}/messages`,'GET')).body.length,0,'un\'app non aggiunta non legge');
 await q("INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,'https://alora.example.test/hook','x'),($3,$4,'https://agenda.example.test/hook','x'),($5,$6,'https://cassa.example.test/hook','x')",[randomUUID(),alora,randomUUID(),agenda,randomUUID(),other]);
 const targets=await q('SELECT installation_id FROM webhook_endpoints WHERE wa_serves($1,installation_id) ORDER BY url',[sessionId]);
 assert.deepEqual(targets.map((r:any)=>r.installation_id),[agenda,alora]);

 // La connessione è dell'account: anche la prima app può smettere di usarla, e il numero resta collegato.
 assert.equal((await h.request('/v1/me/whatsapp/apps/'+alora,'DELETE',undefined,auth)).status,200);
 assert.equal((await h.request(`/v1/installations/${alora}/whatsapp/sessions`,'GET')).body.length,0);
 assert.equal((await h.request(`/v1/installations/${alora}/whatsapp/archives/${archive}/messages`,'GET')).body.length,0,'l\'app tolta non legge più');
 assert.equal((await h.request(`/v1/installations/${agenda}/whatsapp/archives/${archive}/messages`,'GET')).body.length,1);
 // Anche dall'app «scollega» toglie solo quell'app, non il numero.
 assert.equal((await h.request(`/v1/installations/${agenda}/whatsapp/sessions/${sessionId}/disconnect`,'POST')).status,201);
 assert.equal((await q("SELECT state FROM wa_sessions WHERE id=$1",[sessionId]))[0].state,'connected');
 assert.equal((await get()).apps.filter((a:any)=>a.using).length,0);
 // Ridata ad Agenda; poi l'app ALORA (appoggio dell'archivio) viene eliminata: la connessione passa ad Agenda e resta viva.
 assert.equal((await h.request('/v1/me/whatsapp/apps/'+agenda,'POST',undefined,auth)).status,200);
 assert.equal((await h.request(`/v1/installations/${alora}`,'DELETE')).status,200);
 assert.equal((await q("SELECT installation_id,state FROM wa_sessions WHERE id=$1",[sessionId]))[0].installation_id,agenda);
 assert.equal((await q("SELECT installation_id FROM wa_archives WHERE id=$1",[archive]))[0].installation_id,agenda);
 assert.equal((await h.request(`/v1/installations/${agenda}/whatsapp/archives/${archive}/messages`,'GET')).body.length,1);
 // Scollegare dal profilo chiude la connessione per tutte le app.
 assert.equal((await h.request('/v1/me/whatsapp/disconnect','POST',undefined,auth)).status,200);
 assert.equal((await q("SELECT state FROM wa_sessions WHERE id=$1",[sessionId]))[0].state,'disconnecting');
 const actions=(await q("SELECT action FROM audit WHERE target=$1 ORDER BY id",[sessionId])).map((r:any)=>r.action);
 assert.deepEqual(actions,['whatsapp.connect','whatsapp.share','whatsapp.unshare','whatsapp.unshare','whatsapp.share','whatsapp.disconnect.request']);
 }finally{await h.close();}
});

test('WhatsApp della persona: più numeri sull\'account, ogni app ne sceglie uno', async()=>{
 const h=await harness();try{
 const q=(sql:string,args:unknown[]=[])=>h.store.query(sql,args);
 const me=randomUUID(),admin=randomUUID(),customer=randomUUID(),pc=randomUUID(),pdg=randomUUID(),menu=randomUUID();
 h.setIdentityRequest(async()=>({body:{firstName:'Anna',lastName:'Neri',email:'anna@example.test'}}));
 await q("INSERT INTO identities(subject,display_name) VALUES($1,'Anna Neri'),($2,'Amministratore')",[me,admin]);
 await q("INSERT INTO customers(id,name) VALUES($1,'EULAB')",[customer]);
 await q("INSERT INTO applications(id,name) VALUES('wm-a','Paperclip'),('wm-b','PDG'),('wm-c','Menu')");
 await q("INSERT INTO memberships(subject,customer_id) VALUES($1,$2)",[me,customer]);
 const install=(id:string,app:string,domain:string)=>q("INSERT INTO installations(id,customer_id,app_id,domain,base_path,fallback_url,secret_hash) VALUES($1,$2,$3,$4,'/',$4,'h')",[id,customer,app,domain]);
 await install(pc,'wm-a','https://pc.example.test');await install(pdg,'wm-b','https://pdg.example.test');await install(menu,'wm-c','https://menu.example.test');
 await q("INSERT INTO licenses(customer_id,app_id,state) VALUES($1,'wm-a','active'),($1,'wm-b','active'),($1,'wm-c','active')",[customer]);
 await q("INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,'u1',$4),($2,'u2',$4),($3,'u3',$4)",[pc,pdg,menu,me]);
 await q("INSERT INTO runners(id,capacity) VALUES('runner-wm',5)");
 // Paperclip è rimasta su un numero interrotto collegato da un'altra identità (l'amministratore).
 const stale=randomUUID();
 await q("INSERT INTO wa_sessions(id,installation_id,runner_id,state,owner_subject) VALUES($1,$2,'runner-wm','failed',$3)",[stale,pc,admin]);
 await q("INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3)",[stale,pc,admin]);
 const auth={Authorization:'Bearer '+await h.token(me,[])};
 const get=async()=>(await h.request('/v1/me/whatsapp','GET',undefined,auth)).body;
 const app=(s:any,id:string)=>s.apps.find((a:any)=>a.installationId===id);

 // Primo numero, per PDG.
 const one=await h.request('/v1/me/whatsapp','POST',{installationIds:[pdg],phone:'+39 333 1111111'},auth);
 assert.equal(one.status,201,JSON.stringify(one.body));
 let s=await get();
 assert.equal(app(s,pc).otherInterrupted,true);assert.equal(app(s,pc).otherConnection,false,'un numero interrotto di altri si può sostituire');
 // Paperclip prende il numero già attivo: lascia quello interrotto dell'altra identità.
 assert.equal((await h.request(`/v1/me/whatsapp/${one.body.id}/apps/${pc}`,'POST',undefined,auth)).status,200);
 assert.equal((await q('SELECT count(*)::int n FROM wa_session_apps WHERE session_id=$1',[stale]))[0].n,0);
 s=await get();assert.equal(app(s,pc).connectionId,one.body.id);assert.equal(app(s,pdg).connectionId,one.body.id);
 // Dall'app: elenca solo i numeri di chi chiama, e non si può usare il numero di un altro.
 const listed=await h.request(`/v1/installations/${menu}/whatsapp/my-connections`,'GET');
 assert.equal(listed.status,200);assert.deepEqual(listed.body,[],'l\'amministratore tecnico non ha numeri suoi');
 assert.equal((await h.request(`/v1/installations/${menu}/whatsapp/sessions`,'POST',{useConnection:one.body.id})).status,404,'numero di un\'altra persona');

 // Secondo numero: Paperclip ci si sposta, PDG resta sul primo.
 const two=await h.request('/v1/me/whatsapp','POST',{installationIds:[pc],phone:'+39 333 2222222'},auth);
 assert.equal(two.status,201,JSON.stringify(two.body));
 s=await get();
 assert.equal(s.connections.length,2);
 assert.equal(app(s,pc).connectionId,two.body.id);assert.equal(app(s,pdg).connectionId,one.body.id);assert.equal(app(s,menu).connectionId,null);
 // Menu usa il secondo numero (dal profilo); poi passa al primo senza ricollegare il telefono.
 assert.equal((await h.request(`/v1/me/whatsapp/${two.body.id}/apps/${menu}`,'POST',undefined,auth)).status,200);
 s=await get();assert.equal(app(s,menu).connectionId,two.body.id);
 assert.equal((await h.request(`/v1/me/whatsapp/${one.body.id}/apps/${menu}`,'POST',undefined,auth)).status,200);
 s=await get();assert.equal(app(s,menu).connectionId,one.body.id);
 assert.equal((await h.request(`/v1/me/whatsapp/${two.body.id}/apps/${menu}`,'POST',undefined,auth)).status,200);
 // Il numero di un'altra persona non si può scegliere.
 assert.equal((await h.request(`/v1/me/whatsapp/${stale}/apps/${menu}`,'POST',undefined,auth)).status,404);
 // Togliere un'app da un numero; scollegare un numero lascia l'altro.
 assert.equal((await h.request(`/v1/me/whatsapp/${two.body.id}/apps/${menu}`,'DELETE',undefined,auth)).status,200);
 assert.equal((await h.request(`/v1/me/whatsapp/${two.body.id}/disconnect`,'POST',undefined,auth)).status,200);
 assert.equal((await q("SELECT state FROM wa_sessions WHERE id=$1",[one.body.id]))[0].state,'queued');
 // Le chiamate di prima con più numeri chiedono quale.
 assert.equal((await h.request('/v1/me/whatsapp/apps/'+menu,'POST',undefined,auth)).status,409);
 }finally{await h.close();}
});
