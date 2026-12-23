import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';

const from='https://vecchio.example',to='https://nuovo.example';
const matrix=(appId='menu-ai')=>defineFunctions({appId,version:1,functions:[{key:'menu.edit',name:'Modifica menu'}]});

async function setup(h:any){
 const client:any={id:'kc-1',clientId:'menu-ai-client',enabled:true,redirectUris:[from+'/api/auth/callback'],webOrigins:[from],attributes:{'connect.sourceId':'menu-ai-prod','post.logout.redirect.uris':from+'/##'+from+'/ciao'}};
 const state={client,puts:[] as any[],failAt:0};
 h.setIdentityRequest(async(path:string,method='GET',body?:any)=>{
  if(path.startsWith('/clients?clientId='))return {body:[structuredClone(state.client)]};
  if(path==='/clients/kc-1'&&method==='PUT'){state.puts.push(structuredClone(body));if(state.puts.length===state.failAt)throw new Error('Keycloak spento');state.client=structuredClone(body);return {body:null};}
  throw new Error('Percorso identità non previsto: '+path);
 });
 const owner=(await h.request('/v1/customers','POST',{name:'EULAB'})).body;
 const connection=(await h.request('/v1/application-connections','POST',{id:'menu-ai',name:'Menu AI',customerId:owner.id,domain:from,integration:'web'})).body;
 const pages:Record<string,any>={[from]:matrix(),[to]:matrix()};
 h.setCatalogReader(async(url:string)=>{const m=pages[new URL(url).origin];if(!m)throw new Error('GET matrice: HTTP 404');return m;});
 const source=(await h.request('/v1/connect-sources','POST',{id:'menu-ai-prod',appId:'menu-ai',name:'Menu AI',environment:'production',origins:[from],catalogUrl:from+'/.well-known/eulab-connect.json',oidcCallbacks:[from+'/api/auth/callback'],deploymentIdentity:'menu-ai-vercel'})).body;
 assert.ok((await h.request('/v1/connect-sources/menu-ai-prod/installations','POST',{installationId:connection.installationId})).status<300);
 assert.equal((await h.request('/v1/connect-sources/menu-ai-prod','PUT',{sso:{issuer:h.issuer,clientId:'menu-ai-client',redirectUri:from+'/api/auth/callback',clientSecret:'segreto-client'}})).status,200);
 const headers={Authorization:'Bearer '+source.secret,'X-Connect-Source':source.id,'Content-Type':'application/json'};
 const hook=await h.injectRequest('/v1/billing/webhook','PUT',{url:from+'/api/connect/events'},headers);assert.equal(hook.status,200,JSON.stringify(hook.body));
 await h.store.query('INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,$3,$4),($5,$2,$6,$4)',[randomUUID(),connection.installationId,from+'/hook?a=1','x',randomUUID(),'https://altrove.example/hook']);
 const change=(body:any)=>h.request('/v1/connect-sources/menu-ai-prod/address','POST',{from,to,...body});
 const configuration=async()=>(await h.injectRequest('/v1/app-onboarding/configuration','POST',{schemaVersion:1,appId:'menu-ai',sourceId:'menu-ai-prod'},headers)).body;
 return {state,pages,connection,change,configuration,row:async()=>(await h.store.query('SELECT * FROM connect_sources WHERE id=$1',['menu-ai-prod']))[0]};
}

test('Cambio indirizzo: tutto si sposta insieme, segreti invariati, Keycloak resta solo sul nuovo',async()=>{
 const h=await harness();try{
  const s=await setup(h),before=await s.row();
  assert.equal((await h.injectRequest('/v1/connect-sources/menu-ai-prod/address','POST',{from,to})).status,401);
  const preview=await s.change({preview:true});
  assert.equal(preview.status,201,JSON.stringify(preview.body));assert.equal(preview.body.applied,false);assert.equal(preview.body.installations,1);
  assert.deepEqual(await s.row(),before);assert.equal(s.state.puts.length,0);

  const r=await s.change({});assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(r.body.applied,true);assert.deepEqual(r.body.warnings,[]);
  const row=await s.row();
  assert.deepEqual(row.origins,[to]);assert.deepEqual(row.oidc_callbacks,[to+'/api/auth/callback']);
  assert.equal(row.catalog_url,to+'/.well-known/eulab-connect.json');assert.equal(row.billing_webhook_url,to+'/api/connect/events');
  assert.equal(row.secret_hash,before.secret_hash);assert.equal(row.billing_webhook_secret_cipher,before.billing_webhook_secret_cipher);
  const {configuration}=await s.configuration();
  assert.equal(configuration.redirectUri,to+'/api/auth/callback');assert.equal(configuration.clientSecret,'segreto-client');
  const [site]=await h.store.query('SELECT domain,fallback_url FROM installations');assert.equal(site.domain,to);assert.ok(site.fallback_url.startsWith(to+'/'));
  const urls=(await h.store.query('SELECT url FROM webhook_endpoints ORDER BY url')).map((x:any)=>x.url);assert.deepEqual(urls,['https://altrove.example/hook',to+'/hook?a=1']);
  const [app]=await h.store.query("SELECT catalog_url,catalog_synced_at,catalog_sync_error FROM applications WHERE id='menu-ai'");
  assert.equal(app.catalog_url,to+'/.well-known/eulab-connect.json');assert.ok(app.catalog_synced_at);assert.equal(app.catalog_sync_error,null);
  assert.deepEqual(s.state.puts[0].redirectUris,[from+'/api/auth/callback',to+'/api/auth/callback']);
  assert.deepEqual(s.state.client.redirectUris,[to+'/api/auth/callback']);assert.deepEqual(s.state.client.webOrigins,[to]);
  assert.equal(s.state.client.attributes['post.logout.redirect.uris'],to+'/##'+to+'/ciao');
  const [log]=await h.store.query("SELECT detail FROM audit WHERE action='onboarding.source.address'");assert.equal(log.detail.from,from);assert.equal(log.detail.to,to);
 }finally{await h.close?.();}
});

test('Cambio indirizzo rifiutato: indirizzo muto, altra app, dominio occupato, pratica aperta',async()=>{
 const h=await harness();try{
  const s=await setup(h),before=await s.row();
  assert.equal((await s.change({to:from})).status,400);
  assert.equal((await s.change({to:'http://localhost:3000'})).status,400);
  assert.equal((await s.change({to:to+'/percorso'})).status,400);
  assert.equal((await s.change({from:'https://estraneo.example'})).status,400);
  assert.equal((await s.change({to:'https://muto.example'})).status,400);
  s.pages[to]=matrix('altra-app');assert.match((await s.change({})).body.message,/altra app/);s.pages[to]=matrix();
  await h.request('/v1/connect-sources','POST',{id:'altra-prod',appId:'altra-app',name:'Altra',environment:'production',origins:[to],oidcCallbacks:[],deploymentIdentity:'altra'});
  assert.equal((await s.change({})).status,409);await h.store.query("DELETE FROM connect_sources WHERE id='altra-prod'");
  await h.store.query("INSERT INTO onboarding_practices(id,source_id,app_id,kind,tenant_name,tenant_slug,state) VALUES($1,'menu-ai-prod','menu-ai','activation','Sole','sole','approved')",[randomUUID()]);
  assert.equal((await s.change({})).status,409);
  assert.deepEqual(await s.row(),before);assert.equal(s.state.puts.length,0);
 }finally{await h.close?.();}
});

test('Cambio indirizzo: errori a metà. Salvataggio fallito ripristina Keycloak; pulizia fallita si completa ripetendo',async()=>{
 const h=await harness();try{
  const s=await setup(h),before=await s.row(),original=structuredClone(s.state.client);
  await h.store.query("ALTER TABLE installations ADD CONSTRAINT blocco CHECK (domain<>'"+to+"')");
  assert.ok((await s.change({})).status>=400);assert.equal(s.state.puts.length,2);
  assert.deepEqual(await s.row(),before);assert.deepEqual(s.state.client,original);
  await h.store.query('ALTER TABLE installations DROP CONSTRAINT blocco');
  s.state.puts=[];s.state.failAt=2;
  const partial=await s.change({});assert.equal(partial.status,201);assert.equal(partial.body.warnings.length,1);
  assert.equal(s.state.client.redirectUris.length,2);s.state.failAt=0;
  const again=await s.change({});assert.equal(again.status,201,JSON.stringify(again.body));assert.deepEqual(again.body.warnings,[]);
  assert.deepEqual(s.state.client.redirectUris,[to+'/api/auth/callback']);
 }finally{await h.close?.();}
});
