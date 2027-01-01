// Fase 1: dati sintetici in Connect, proprietario di n8n, Connessione n8n e credenziale verificata.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hash} from '../../dist/server/apps/api/src/security.js';
import {ACTOR} from './shared.mjs';
import {q,closeDb,until,state,saveState,rest,admin,call} from './client.mjs';

const customer=randomUUID(),installation=randomUUID(),session=randomUUID(),role=randomUUID(),app='e2e-app';
await q('INSERT INTO customers(id,name) VALUES($1,$2)',[customer,'Cliente di prova']);
await q('INSERT INTO applications(id,name) VALUES($1,$2)',[app,'Applicazione di prova']);
await q('INSERT INTO identities(subject,display_name) VALUES($1,$2)',[ACTOR,'Autore di prova']);
await q('INSERT INTO memberships(subject,customer_id) VALUES($1,$2)',[ACTOR,customer]);
await q('INSERT INTO installations(id,customer_id,app_id,domain,fallback_url,secret_hash) VALUES($1,$2,$3,$4,$4,$5)',[installation,customer,app,'https://app.e2e.test',hash(randomUUID())]);
await q('INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,$2,$3)',[installation,'utente-prova',ACTOR]);
await q("INSERT INTO licenses(customer_id,app_id,state) VALUES($1,$2,'active')",[customer,app]);
await q('INSERT INTO features(app_id,key,name) VALUES($1,$2,$3)',[app,'whatsapp','WhatsApp']);
await q('INSERT INTO entitlements(customer_id,app_id,feature_key,purchased,enabled) VALUES($1,$2,$3,true,true)',[customer,app,'whatsapp']);
await q('INSERT INTO roles(id,customer_id,app_id,name) VALUES($1,$2,$3,$4)',[role,customer,app,'Operatore']);
for(const key of ['whatsapp.manage','whatsapp.send','whatsapp.read']){
 await q('INSERT INTO permissions(app_id,key,name,feature_key) VALUES($1,$2,$2,$3)',[app,key,'whatsapp']);
 await q('INSERT INTO role_permissions VALUES($1,$2,$3)',[role,app,key]);
}
await q('INSERT INTO assignments(subject,customer_id,app_id,role_id) VALUES($1,$2,$3,$4)',[ACTOR,customer,app,role]);
// Il runner vero collega il numero (simulato) e crea l'archivio.
await q("INSERT INTO wa_sessions(id,installation_id,runner_id,state) VALUES($1,$2,'sim','queued')",[session,installation]);
const [{archive_id:archive}]=await until('numero simulato collegato',async()=>{const r=await q("SELECT archive_id FROM wa_sessions WHERE id=$1 AND state='connected'",[session]);return r.length&&r;});
Object.assign(state,{customer,installation,session,archive});

await rest('POST','/rest/owner/setup',{email:'prova@e2e.test',firstName:'Prova',lastName:'E2E',password:'Password-solo-di-prova-1'});
assert(state.cookie,'n8n non ha aperto la sessione');

const created=await admin('POST','/v1/admin/n8n-connections',{installationId:installation,archiveId:archive,label:'prova e2e',consent:true});
state.connection=created.connection.id;state.secret=created.secret;
state.connectionString=Buffer.from(JSON.stringify({apiUrl:'https://connect.e2e.test',connectionId:state.connection,secret:state.secret})).toString('base64');
state.credential=(await rest('POST','/rest/credentials',{name:'EULAB Connect (prova)',type:'eulabConnectApi',data:{connectionString:state.connectionString}})).id;
const test=await rest('POST','/rest/credentials/test',{credentials:{id:state.credential,name:'EULAB Connect (prova)',type:'eulabConnectApi',data:{connectionString:state.connectionString}}});
assert.equal(test.status,'OK',`Test credenziale: ${test.message}`);
state.headerCredential=(await rest('POST','/rest/credentials',{name:'Header prova',type:'httpHeaderAuth',data:{name:'x-prova',value:'solo-di-prova'}})).id;

const types=await call('http://n8n:5678/types/nodes.json',{headers:{'browser-id':'eulab-e2e',cookie:state.cookie}});
const names=types.body.map(t=>t.name);
for(const node of ['eulabConnect','eulabConnectTrigger'])assert(names.includes('n8n-nodes-eulab-connect.'+node),'nodo non caricato: '+node);
await saveState();await closeDb();
console.log('Preparazione riuscita: numero simulato collegato, nodi caricati, credenziale verificata con il pulsante «Test».');
