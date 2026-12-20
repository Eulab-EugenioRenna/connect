import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './harness.mjs';

test('Pagina Pagamenti: verifica Stripe, prodotti e vendite in una risposta, solo per amministratori', async()=>{
 const h=await harness();try{
 // Senza chiave: tutto spento, nessuna chiamata a Stripe.
 let r=await h.request('/v1/billing-admin/overview','GET');
 assert.equal(r.status,200);assert.equal(r.body.mode,null);assert.equal(r.body.stripe,null);assert.deepEqual(r.body.configured,{secretKey:false,webhookSecret:false,portal:false});
 // Con Stripe: account e webhook letti dalla verifica.
 h.setStripe({mode:'live',health:async(url:string)=>({account:{id:'acct_1',name:'Eulab',chargesEnabled:true,payoutsEnabled:true,country:'IT',currency:'eur'},webhook:url.endsWith('/v1/billing/stripe/webhook')?{id:'we_1',status:'enabled',events:8,apiVersion:null}:null,webhookError:null})});
 await h.store.query("INSERT INTO billing_stripe_events(id,type,processed_at) VALUES('evt_1','invoice.paid',now())");
 r=await h.request('/v1/billing-admin/overview','GET');
 assert.equal(r.body.mode,'live');assert.equal(r.body.stripe.webhook.status,'enabled');assert.equal(r.body.lastEvent.type,'invoice.paid');assert.equal(r.body.events.today,1);
 assert.deepEqual(r.body.sales,{active:0,trialing:0,pastDue:0,canceled:0,needsAdmin:0,monthly:[]});
 // Non amministratore: vietato.
 assert.equal((await h.request('/v1/billing-admin/overview','GET',undefined,{Authorization:'Bearer '+await h.token('qualcuno',[])})).status,403);
 }finally{await h.close();}
});
