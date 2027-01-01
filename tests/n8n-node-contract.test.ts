/** Il nodo e i template n8n contro ciò che il server manda davvero (EUL-2931, rilievi 1 e 2 della prova). */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir,readFile} from 'node:fs/promises';
import {describeReason,errorFromResponse} from '../packages/n8n-nodes-eulab-connect/src/client/errors.js';

test('nodo n8n: ogni codice d\'errore delle route n8n ha un testo leggibile',async()=>{
 const codes=new Set<string>();
 const files=[...(await readdir('apps/api/src/n8n')).map(f=>'apps/api/src/n8n/'+f),'apps/api/src/automation.service.ts','apps/api/src/authorization.ts'];
 for(const file of files){
  const source=await readFile(file,'utf8');
  for(const m of source.matchAll(/(?:Exception\(|deny\(|reason:|message:|return )'([a-z][a-z0-9]*(?:_[a-z0-9]+)+)'/g))codes.add(m[1]!);
 }
 for(const m of (await readFile('apps/api/src/policy.ts','utf8')).matchAll(/,'([a-z]+(?:_[a-z]+)+)'\]/g))codes.add(m[1]!);
 // `technical_admin` non è un rifiuto: è il motivo di un permesso concesso.
 codes.delete('technical_admin');
 for(const known of ['n8n_daily_send_limit_reached','n8n_subscription_limit','n8n_webhook_private_address','session_scope_mismatch','license_expired','scope_inactive'])assert(codes.has(known),'non trovato nel server: '+known);
 assert.deepEqual([...codes].filter(code=>!describeReason(code)),[]);
 const limit=errorFromResponse(429,{statusCode:429,message:'n8n_daily_send_limit_reached'});
 assert.equal(limit.kind,'daily_limit');assert.equal(limit.retryable,false);
});

test('template 02: un invio rifiutato risponde con un codice di errore',async()=>{
 const flow=JSON.parse(await readFile('examples/n8n/02-evento-esterno-invio-idempotente.json','utf8'));
 const node=(name:string)=>flow.nodes.find((n:any)=>n.name===name);
 const next=(name:string)=>flow.connections[name].main.map((branch:any[])=>branch.map(c=>c.node));
 // Il fallimento non deve fermare il workflow (risposta 200 vuota su n8n 1.x): lo riconosce la mancanza di `state`.
 assert.equal(node('Invia').onError,'continueRegularOutput');
 assert.deepEqual(next('Invia'),[['Invio accettato?']]);
 assert.equal(node('Invio accettato?').parameters.conditions.conditions[0].leftValue,'={{ $json.state }}');
 assert.deepEqual(next('Invio accettato?'),[['Rispondi con lo stato'],['Rispondi invio rifiutato']]);
 assert.match(node('Rispondi invio rifiutato').parameters.options.responseCode,/502/);
});
