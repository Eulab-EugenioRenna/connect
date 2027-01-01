/** «Abbonamento aggiornato» verso n8n (EUL-2932): dal webhook Stripe fino a ciò che il Trigger consegna al workflow. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import https from 'node:https';
import {EventEmitter} from 'node:events';
// @ts-ignore JavaScript harness
import {automationFixture} from './automation-fixture.mjs';
import {seal} from '../apps/api/src/security.js';
import {AutomationService} from '../apps/api/src/automation.service.js';
import type {IdentitiesService} from '../apps/api/src/identities.service.js';
import {n8nWebhookDenial} from '../apps/api/src/n8n/events.service.js';
import {deliver,webhookEnvelope} from '../apps/runner/src/webhooks.js';
import {verifyDelivery,rememberEvent} from '../packages/n8n-nodes-eulab-connect/nodes/EulabConnectTrigger/delivery.js';
import {matches,toOutput} from '../packages/n8n-nodes-eulab-connect/nodes/EulabConnectTrigger/events.js';

const BILLING='billing.subscription.updated';
const url=(i=0)=>`https://93.184.216.34/hooks/${i}`; // Synthetic destination; no real HTTP request.
const SUBSCRIPTION_KEYS=['access','addons','appId','bundle','cancelAtPeriodEnd','currentPeriodEnd','customerId','cycle','lastPayment','localTenantId','pause','plan','source','status','version'];

async function fixture(){
 const h=await automationFixture();
 try{
  const admin={Authorization:'Bearer '+await h.token(h.actor,['eulab-admin'])};
  const create=(extra:Record<string,unknown>={})=>h.request('/v1/admin/n8n-connections','POST',{installationId:h.installation,archiveId:h.archive,consent:true,...extra},admin);
  const billingScopes=['n8n.events','n8n.send','n8n.billing'];
  const connect=async(extra:Record<string,unknown>={scopes:billingScopes,billingConsent:true})=>{
   const result=await create(extra);assert.equal(result.status,201,result.text);
   const id=result.body.connection.id;
   const call=(path:string,method='GET',body?:unknown)=>h.request(path,method,body,{Authorization:'Bearer '+result.body.secret,'x-n8n-connection':id});
   const subscribe=async(input:unknown={url:url(),events:[BILLING]})=>call('/v1/n8n/subscriptions','POST',input);
   return {id,call,subscribe};
  };

  // Un cliente diverso da quello della connessione, senza installazione né webhook di billing.
  const other=randomUUID(),subscriptionId=randomUUID();
  await h.q("INSERT INTO customers(id,name) VALUES($1,'Synthetic other customer')",[other]);
  await h.q("INSERT INTO billing_items(app_id,code,kind,name,functions) VALUES('synthetic-automation','base','plan','Base','[\"whatsapp\"]')");
  await h.q("INSERT INTO billing_prices(id,app_id,code,cycle,currency,amount,tax_behavior,lookup_key,stripe_price_id) VALUES($1,'synthetic-automation','base','month','eur',2900,'inclusive','base-month','price_base')",[randomUUID()]);
  const row=(id:string,customer:string,stripe:string,source:string)=>h.q(`INSERT INTO billing_subscriptions(id,app_id,source_id,customer_id,local_tenant_id,stripe_customer_id,stripe_subscription_id,status,access,plan,cycle,version)
   VALUES($1,'synthetic-automation',$2,$3,'tenant-synthetic','cus_synthetic',$4,'active',true,'base','month',1)`,[id,source,customer,stripe]);
  await row(subscriptionId,other,'sub_other','synthetic-source-without-webhook');

  const remote=new Map<string,any>();
  h.setStripe({mode:'test',
   verifyEvent(raw:Buffer){const e=JSON.parse(raw.toString());return {id:e.id,type:e.type,object:e.data.object};},
   async retrieveSubscription(id:string){return structuredClone(remote.get(id));}});
  /** Stripe cambia l'abbonamento e avvisa Connect. */
  const stripeChange=async(changes:Record<string,unknown>,id='sub_other')=>{
   remote.set(id,{id,customer:'cus_synthetic',status:'active',cancelAtPeriodEnd:false,currentPeriodEnd:1800000000,prices:['price_base'],metadata:{},
    // Campi di carta che Stripe potrebbe restituire: non devono mai arrivare a n8n.
    card:{brand:'visa',last4:'4242'},lastPayment:{amount:2900,currency:'eur',status:'paid',paidAt:1797000000,card:'4242'},...remote.get(id),...changes});
   const response=await h.injectRequest('/v1/billing/stripe/webhook','POST',{id:'evt_'+randomUUID(),type:'customer.subscription.updated',data:{object:{id}}},{'Content-Type':'application/json','Stripe-Signature':'ok'});
   assert.equal(response.status,200,response.text);
  };
  const billingEvents=()=>h.q('SELECT id,installation_id,session_id,payload FROM events WHERE kind=$1 ORDER BY created_at,id',[BILLING]);
  const queued=(endpoint:string)=>h.q('SELECT event_id,state FROM deliveries WHERE endpoint_id=$1',[endpoint]);
  const identities=new AutomationService(h.store,{user:async(actor:string)=>h.providerUsers.get(actor),roles:async(actor:string)=>(h.providerRoles.get(actor)||[]).map((name:string)=>({id:name,name}))} as unknown as IdentitiesService);
  return {...h,admin,create,connect,row,stripeChange,billingEvents,queued,automations:identities,billingScopes,other};
 }catch(error){await h.close();throw error;}
}

test('n8n billing: ambito spento di default, con consenso proprio e solo per un amministratore Connect',async()=>{
 const h=await fixture();try{
  const plain=await h.create();assert.equal(plain.status,201,plain.text);
  assert.ok(!plain.body.connection.scopes.includes('n8n.billing'));
  assert.equal((await h.create({scopes:h.billingScopes})).status,400,'senza consenso');
  assert.equal((await h.create({scopes:['n8n.billing'],billingConsent:true})).status,400,'senza n8n.events');

  const off=await h.connect({});
  const refused=await off.subscribe();
  assert.equal(refused.status,403,refused.text);assert.equal(refused.body.message,'n8n_billing_not_granted');
  assert.equal((await off.subscribe({url:url(),events:['message.received',BILLING]})).status,403);
  assert.equal((await off.subscribe({url:url(),events:['message.received']})).status,201);

  // Il token dice admin ma il provider no (ruolo appena tolto): niente connessione.
  h.providerRoles.set(h.actor,[]);
  const notAdmin=await h.create({scopes:h.billingScopes,billingConsent:true});
  assert.equal(notAdmin.status,403,notAdmin.text);assert.equal(notAdmin.body.message,'n8n_billing_admin_required');
  h.providerRoles.set(h.actor,['eulab-admin']);
  const on=await h.connect();
  h.providerRoles.set(h.actor,[]);
  assert.equal((await on.subscribe()).body.message,'n8n_billing_admin_required');
  assert.equal((await on.call('/v1/n8n/me')).body.current.reason,'n8n_billing_admin_required');
  assert.equal((await h.request('/v1/admin/n8n-connections/'+on.id+'/rotate','POST',{},h.admin)).status,403);
  h.providerRoles.set(h.actor,['eulab-admin']);
  assert.equal((await on.call('/v1/n8n/me')).body.current.allowed,true);
  const audit=await h.q("SELECT detail FROM audit WHERE action='n8n.connection.create' AND target=$1",[on.id]);
  assert.match(JSON.stringify(audit),/billingConsent/);
 }finally{await h.close();}
});

test('n8n billing: arriva senza webhook della sorgente, per tutti i clienti, e il nodo lo consegna una volta sola',async t=>{
 const h=await fixture();try{
  const connection=await h.connect();
  const posted=await connection.subscribe();assert.equal(posted.status,201,posted.text);
  const messagesOnly=await h.connect({});
  const ordinary=await messagesOnly.subscribe({url:url(1),events:['message.received']});assert.equal(ordinary.status,201,ordinary.text);

  await h.stripeChange({status:'past_due'});
  const events=await h.billingEvents();assert.equal(events.length,1);
  const [event]=events;
  assert.equal(event.installation_id,h.installation);assert.equal(event.session_id,null);
  assert.deepEqual(Object.keys(event.payload).sort(),['reason','subscription']);
  assert.equal(event.payload.reason,'payment_failed');
  assert.deepEqual(Object.keys(event.payload.subscription).sort(),SUBSCRIPTION_KEYS);
  assert.equal(event.payload.subscription.customerId,h.other);
  assert.equal(event.payload.subscription.status,'past_due');
  assert.deepEqual(Object.keys(event.payload.subscription.lastPayment).sort(),['amount','at','currency']);
  assert.ok(!JSON.stringify(event.payload).includes('4242'));
  assert.deepEqual(await h.queued(posted.body.id),[{event_id:event.id,state:'queued'}]);
  assert.deepEqual(await h.queued(ordinary.body.id),[]);
  assert.equal(await n8nWebhookDenial(h.store,h.automations,posted.body.id,event.id),null);

  // Stesso filtro dei duplicati degli altri eventi: una seconda accodata dello stesso evento non entra.
  await h.q('INSERT INTO deliveries(id,event_id,endpoint_id) VALUES($1,$2,$3)',[randomUUID(),event.id,posted.body.id]);
  assert.equal((await h.queued(posted.body.id)).length,1);

  // La stessa firma e gli stessi byte a ogni tentativo; il nodo verifica, filtra e scarta la riconsegna.
  const [delivery]=await h.q(`SELECT d.event_id,e.kind,e.payload,e.created_at,e.session_id,w.installation_id,w.url,w.secret_cipher FROM deliveries d
   JOIN events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id WHERE d.endpoint_id=$1`,[posted.body.id]);
  const requests:{headers:Record<string,string>,body:string}[]=[];
  t.mock.method(https,'request',(_url:any,options:any,onResponse:any)=>{
   const req=new EventEmitter() as EventEmitter & {end:(body:string)=>void};
   req.end=body=>{requests.push({headers:options.headers,body});onResponse({resume(){},statusCode:requests.length===1?503:204});};
   return req;
  });
  const envelope=webhookEnvelope({...delivery,id:delivery.event_id});
  for(const status of [503,204])assert.equal(await deliver(delivery.url,delivery.secret_cipher,envelope,event.id),status);
  assert.equal(requests[0].body,requests[1].body);
  const seen={},now=Math.floor(Date.now()/1000);
  const accepted=requests.map(r=>verifyDelivery(Buffer.from(r.body),r.headers,[posted.body.secret],now));
  assert.ok(accepted[0]&&accepted[1]);
  assert.equal(rememberEvent(seen,accepted[0]!.id,now),true);assert.equal(rememberEvent(seen,accepted[1]!.id,now),false);
  const settings={events:[BILLING],includeOwnMessages:false,privateChatsOnly:true};
  assert.equal(matches(accepted[0]!,settings),true);
  assert.equal(matches(accepted[0]!,{...settings,archiveId:h.archive}),true,'il filtro per numero non riguarda gli abbonamenti');
  assert.equal(matches(accepted[0]!,{...settings,events:['message.received']}),false);
  const output=toOutput(accepted[0]!) as any;
  assert.equal(output.event,BILLING);assert.equal(output.reason,'payment_failed');assert.equal(output.customerId,h.other);
  assert.equal(output.appId,'synthetic-automation');assert.equal(output.plan,'base');assert.equal(output.status,'past_due');
  assert.equal(output.access,false);assert.equal(output.cancelAtPeriodEnd,false);assert.equal(output.currentPeriodEnd,'2027-01-15T08:00:00.000Z');
  assert.ok(!('sessionId' in output)&&!('chatId' in output));

  // Il polling resta quello dei messaggi del numero.
  assert.deepEqual((await connection.call('/v1/n8n/events')).body.events,[]);
 }finally{await h.close();}
});

test('n8n billing: il webhook dell’app resta com’era e n8n riceve il suo evento a parte',async()=>{
 const h=await fixture();try{
  await h.q(`INSERT INTO connect_sources(id,app_id,name,environment,secret_hash,billing_webhook_url,billing_webhook_secret_cipher)
   VALUES('synthetic-source','synthetic-automation','Synthetic source','production','x',$1,$2)`,[url(9),seal('synthetic-app-secret')]);
  await h.q("INSERT INTO source_installation_bindings(source_id,installation_id,app_id) VALUES('synthetic-source',$1,'synthetic-automation')",[h.otherInstallation]);
  await h.q("UPDATE billing_subscriptions SET status='canceled' WHERE stripe_subscription_id='sub_other'");
  await h.row(randomUUID(),h.customer,'sub_own','synthetic-source');
  const appDeliveries=()=>h.q(`SELECT e.installation_id,w.installation_id AS endpoint_installation,e.payload FROM deliveries d
   JOIN events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id WHERE w.billing_source_id='synthetic-source'`);

  // Senza ascoltatori n8n: solo l'evento dell'app.
  await h.stripeChange({cancelAtPeriodEnd:true},'sub_own');
  assert.equal((await h.billingEvents()).length,1);
  const posted=await (await h.connect()).subscribe();assert.equal(posted.status,201,posted.text);

  await h.stripeChange({cancelAtPeriodEnd:false},'sub_own');
  const app=await appDeliveries();assert.equal(app.length,2);
  for(const d of app){assert.equal(d.installation_id,h.otherInstallation);assert.equal(d.endpoint_installation,h.otherInstallation);}
  const toN8n=await h.queued(posted.body.id);assert.equal(toN8n.length,1);
  const own=(await h.billingEvents()).filter((e:any)=>e.installation_id===h.installation);
  assert.deepEqual(own.map((e:any)=>e.id),[toN8n[0].event_id]);
  assert.equal(own[0].payload.reason,'cancel_reverted');
  assert.deepEqual(own[0].payload,app.find((d:any)=>d.payload.reason==='cancel_reverted').payload);
 }finally{await h.close();}
});

test('n8n billing: ruolo, ambito, licenza e revoca ricontrollati a ogni consegna e a ogni accodata',async()=>{
 const h=await fixture();try{
  const connection=await h.connect();
  const posted=await connection.subscribe();assert.equal(posted.status,201,posted.text);
  const id=posted.body.id;
  await h.stripeChange({status:'past_due'});
  const [event]=await h.billingEvents();
  const check=()=>n8nWebhookDenial(h.store,h.automations,id,event.id);
  assert.equal(await check(),null);
  h.providerRoles.set(h.actor,[]);assert.equal(await check(),'n8n_billing_admin_required');
  h.providerRoles.set(h.actor,['eulab-admin']);
  h.providerUsers.get(h.actor).enabled=false;assert.equal(await check(),'identity_provider_disabled');
  h.providerUsers.get(h.actor).enabled=true;
  await h.q("UPDATE licenses SET expires_at=now()-interval '1 day' WHERE customer_id=$1",[h.customer]);
  assert.equal(await check(),'license_expired');
  await h.q('UPDATE licenses SET expires_at=NULL WHERE customer_id=$1',[h.customer]);

  await h.q("UPDATE n8n_connections SET scopes='[\"n8n.events\"]' WHERE id=$1",[connection.id]);
  assert.equal(await check(),'n8n_subscription_inactive');
  await h.stripeChange({status:'active'});
  assert.equal((await h.billingEvents()).length,1,'senza ambito non si scrive nemmeno l’evento');
  await h.q("UPDATE n8n_connections SET scopes='[\"n8n.events\",\"n8n.billing\"]' WHERE id=$1",[connection.id]);

  assert.equal((await h.request('/v1/admin/n8n-connections/'+connection.id,'DELETE',undefined,h.admin)).status,200);
  await h.stripeChange({status:'canceled'});
  assert.equal((await h.billingEvents()).length,1);
  assert.deepEqual(await h.queued(id),[{event_id:event.id,state:'cancelled'}]);
 }finally{await h.close();}
});

test('template 04: avvisa solo per pagamento fallito o disdetta, una volta per evento',async()=>{
 const flow=JSON.parse(await readFile('examples/n8n/04-abbonamento-avviso.json','utf8'));
 const node=(name:string)=>flow.nodes.find((n:any)=>n.name===name);
 assert.equal(flow.active,false);
 assert.deepEqual(node('Abbonamento aggiornato').parameters.events,[BILLING]);
 assert.deepEqual(node('Da avvisare?').parameters.conditions.conditions.map((c:any)=>c.rightValue),['payment_failed','cancel_scheduled']);
 assert.equal(node('Da avvisare?').parameters.conditions.combinator,'or');
 assert.match(node('Avvisa').parameters.additionalFields.idempotencyKey,/eventId/);
 assert.deepEqual(flow.connections['Da avvisare?'].main.map((b:any[])=>b.map(c=>c.node)),[['Avvisa']]);
 assert.match(node('Avvisa').parameters.chatId,/SOSTITUISCI/);
});
