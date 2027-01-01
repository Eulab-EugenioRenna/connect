/** Il contratto fra la pagina «Integrazioni · n8n» e il backend vero (EUL-2425). */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
// @ts-ignore JavaScript harness
import {automationFixture} from './automation-fixture.mjs';
import {createConnectionSchema,DEFAULT_N8N_SCOPES} from '../apps/api/src/n8n/connection.service.js';
import {authorName,canBill,canRead,createConnectionBody,phone} from '../apps/web/src/n8n-connection-data.js';

const ids=['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'] as const;

test('pagina n8n: il corpo di «Crea connessione» supera lo schema, senza consenso no',()=>{
 const parsed=createConnectionSchema.parse(createConnectionBody(...ids,'30',true));
 assert.equal(parsed.expiresInDays,30);assert.equal(parsed.consent,true);
 assert.equal(createConnectionSchema.safeParse(createConnectionBody(...ids,'30',false)).success,false);
 const {consent,...without}=createConnectionBody(...ids,'30',true);
 assert.equal(createConnectionSchema.safeParse(without).success,false);
});

test('pagina n8n: la lettura delle conversazioni è spenta di default e vuole il suo consenso',()=>{
 assert.deepEqual(createConnectionSchema.parse(createConnectionBody(...ids,'30',true)).scopes,[...DEFAULT_N8N_SCOPES].sort());
 assert.deepEqual(createConnectionSchema.parse(createConnectionBody(...ids,'30',true,{wanted:false,consent:true})).scopes,[...DEFAULT_N8N_SCOPES].sort());
 assert.equal(createConnectionSchema.safeParse(createConnectionBody(...ids,'30',true,{wanted:true,consent:false})).success,false);
 const read=createConnectionSchema.parse(createConnectionBody(...ids,'30',true,{wanted:true,consent:true}));
 assert.deepEqual(read.scopes,[...DEFAULT_N8N_SCOPES,'n8n.read'].sort());
 assert.equal(canRead({scopes:read.scopes} as any),true);assert.equal(canRead({scopes:[...DEFAULT_N8N_SCOPES]} as any),false);
});

test('pagina n8n: gli abbonamenti sono spenti di default, con consenso proprio, e convivono con la lettura',()=>{
 assert.equal('scopes' in createConnectionBody(...ids,'30',true,undefined,{wanted:false,consent:true}),false);
 assert.equal(createConnectionSchema.safeParse(createConnectionBody(...ids,'30',true,undefined,{wanted:true,consent:false})).success,false);
 const billing=createConnectionSchema.parse(createConnectionBody(...ids,'30',true,undefined,{wanted:true,consent:true}));
 assert.deepEqual(billing.scopes,[...DEFAULT_N8N_SCOPES,'n8n.billing'].sort());
 assert.equal(canBill({scopes:billing.scopes} as any),true);assert.equal(canBill({scopes:[...DEFAULT_N8N_SCOPES]} as any),false);
 const both=createConnectionSchema.parse(createConnectionBody(...ids,'30',true,{wanted:true,consent:true},{wanted:true,consent:true}));
 assert.deepEqual(both.scopes,[...DEFAULT_N8N_SCOPES,'n8n.billing','n8n.read'].sort());
});

test('pagina n8n: creazione contro il backend, consenso in audit, tabella con numero e autore veri',async()=>{
 const h=await automationFixture();try{
 await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
 const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
 const created=await h.request('/v1/admin/n8n-connections','POST',createConnectionBody(h.installation,h.archive,'90',true),admin);
 assert.equal(created.status,201,created.text);
 const audit=(await h.q("SELECT detail FROM audit WHERE action='n8n.connection.create' AND target=$1",[created.body.connection.id]))[0];
 assert.equal(audit.detail.consent,true);
 const [row]=(await h.request('/v1/admin/n8n-connections','GET',undefined,admin)).body;
 const {identities}=(await h.request('/v1/overview','GET',undefined,admin)).body;
 assert.equal(phone(row.number),'+15550000001');
 assert.equal(authorName(row.actor,identities),'Synthetic author');
 assert.equal(authorName('persona-non-in-elenco',identities),'persona-non-in-elenco');
 }finally{await h.close();}
});
