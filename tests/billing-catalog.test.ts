import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore JavaScript harness
import {harness} from './harness.mjs';
import {defineFunctions} from '../packages/sdk/src/functions.js';
import {productId} from '../apps/api/src/billing-catalog.js';

test('ID prodotto Stripe: codifica valida senza collisioni e separata dalla lookup key',()=>{
 const ids=['menu.ai','menu:ai','menu_ai','menu_dai','menu-ai'].map(app=>productId(app,'pro'));
 assert.equal(new Set(ids).size,ids.length);
 for(const id of ids)assert.match(id,/^[a-zA-Z0-9_-]+$/);
 assert.equal(productId('menu-ai','pro'),'menu-ai__pro');
});

/** Finto Stripe: prodotti e prezzi in memoria, con le stesse regole (importo immutabile, lookup_key unica). */
function fakeStripe(mode:'test'|'live'|null='test'){
 const products=new Map<string,any>(),prices:any[]=[];let n=0;const calls:string[]=[];
 return {get mode(){return mode;},set modeValue(v:any){mode=v;},products,prices,calls,
  async upsertProduct(p:any){assert.match(p.id,/^[a-zA-Z0-9_-]+$/);calls.push('product:'+p.id);products.set(p.id,{...p});return p.id;},
  async priceByLookupKey(k:string){const p=prices.find(x=>x.lookupKey===k&&x.active);return p?{id:p.id,unitAmount:p.unitAmount,currency:p.currency,interval:p.interval,taxBehavior:p.taxBehavior,product:p.product}:null;},
  async createPrice(p:any,idem:string){calls.push('price:'+p.lookupKey+':'+p.unitAmount);assert.match(idem,/^price:/);for(const x of prices)if(x.lookupKey===p.lookupKey)x.lookupKey=null;const id='price_'+(++n);prices.push({...p,id,active:true});return id;},
  async archivePrice(id:string){calls.push('archive:'+id);prices.find(x=>x.id===id).active=false;}};
}

const billing=(pro=4900)=>({currency:'eur',taxBehavior:'inclusive',
 plans:[{key:'base',name:'Base',functions:['menu.edit'],prices:{month:2900,year:31320}},{key:'pro',name:'Pro',functions:['menu.edit','promo.own'],prices:{month:pro,year:52920}}],
 addons:[{key:'design-pro',name:'Design Pro',functions:['design.pro'],prices:{month:1499,year:16189}}]});
const functions=[{key:'menu.edit',name:'Modifica menu'},{key:'promo.own',name:'Promozioni proprie'},{key:'design.pro',name:'Design Pro'}];

async function setup(h:any){
 const customer=(await h.request('/v1/customers','POST',{name:'EULAB'})).body;
 await h.request('/v1/application-connections','POST',{id:'menu-ai',name:'Menu AI',customerId:customer.id,domain:'https://menu.example',integration:'web'});
 let doc:any={...defineFunctions({appId:'menu-ai',version:1,functions}),schemaVersion:2,billing:billing()};
 h.setCatalogReader(async()=>structuredClone(doc));
 return {sync:()=>h.request('/v1/applications/menu-ai/catalog-sync','POST'),set:(d:any)=>{doc=d;},get doc(){return doc;}};
}

test('Catalogo di vendita: dichiarato nella matrice, pubblicato su Stripe in prova, prezzi immutabili',async()=>{
 const h=await harness();try{
  const stripe=fakeStripe('test');h.setStripe(stripe);const m=await setup(h);
  const r=(await m.sync()).body;assert.equal(r.ok,true);assert.deepEqual(r.billing,{published:true,mode:'test'});
  assert.deepEqual([...stripe.products.keys()].sort(),['menu-ai__base','menu-ai__design-pro','menu-ai__pro']);
  assert.equal(stripe.products.get('menu-ai__pro').name,'Menu AI Pro');
  assert.equal(stripe.prices.filter(p=>p.active).length,6);
  const catalog=(await h.request('/v1/applications/menu-ai/billing')).body;
  assert.equal(catalog.upToDate,true);assert.equal(catalog.enabled,false);assert.equal(catalog.prices.length,6);
  assert.ok(catalog.prices.every((p:any)=>p.lookup_key.startsWith('menu-ai.')));
  // stessa dichiarazione: nessuna chiamata a Stripe
  stripe.calls.length=0;assert.equal((await m.sync()).body.changed,false);assert.deepEqual(stripe.calls,[]);
  // prezzo cambiato: nuovo prezzo, lookup_key trasferita, vecchio archiviato; gli altri non si toccano
  m.set({...m.doc,version:2,billing:billing(5400)});stripe.calls.length=0;
  assert.equal((await m.sync()).body.billing.published,true);
  assert.deepEqual(stripe.calls.filter(c=>!c.startsWith('product:')),['price:menu-ai.pro.month:5400','archive:price_3']);
  const active=(await h.store.query("SELECT amount,stripe_price_id FROM billing_prices WHERE app_id='menu-ai' AND code='pro' AND cycle='month' AND active"));
  assert.deepEqual(active,[{amount:5400,stripe_price_id:'price_7'}]);
  assert.equal((await h.store.query("SELECT count(*)::int AS n FROM billing_prices WHERE code='pro' AND cycle='month'"))[0].n,2);
  // piano archiviato: resta, ma il prodotto Stripe si spegne e non compare nel catalogo pubblico
  const archived=billing(5400);(archived.plans[0] as any).archived=true;m.set({...m.doc,version:3,billing:archived});
  await m.sync();assert.equal(stripe.products.get('menu-ai__base').active,false);
  const items=await h.store.query("SELECT code,archived FROM billing_items WHERE app_id='menu-ai' ORDER BY code");
  assert.deepEqual(items,[{code:'base',archived:true},{code:'design-pro',archived:false},{code:'pro',archived:false}]);
  assert.ok((await h.store.query("SELECT action FROM audit WHERE action LIKE 'billing.%'")).some((a:any)=>a.action==='billing.publish'));
 }finally{await h.close();}
});

test('Catalogo di vendita: errori di dichiarazione, produzione solo con l’amministratore, vendita online',async()=>{
 const h=await harness();try{
  const stripe=fakeStripe('live');h.setStripe(stripe);const m=await setup(h);
  // in produzione la sincronizzazione conserva ma non pubblica
  const r=(await m.sync()).body;assert.equal(r.ok,true);assert.equal(r.billing.reason,'live_requires_admin');assert.equal(stripe.products.size,0);
  assert.equal((await h.request('/v1/applications/menu-ai/billing')).body.upToDate,false);
  const p=await h.request('/v1/applications/menu-ai/billing/publish','POST');assert.equal(p.status,201);assert.deepEqual(p.body,{published:true,mode:'live'});
  assert.equal(stripe.products.size,3);
  assert.equal((await h.request('/v1/applications/menu-ai/billing/publish','POST')).body.reason,'up_to_date');
  // funzione non dichiarata: la matrice intera viene rifiutata, niente resta a metà
  const bad=billing();bad.plans[1].functions.push('fantasma');m.set({...m.doc,version:2,billing:bad});
  const e=(await m.sync()).body;assert.equal(e.ok,false);assert.match(e.error,/fantasma non è dichiarata/);
  assert.equal((await h.store.query("SELECT catalog_source_version FROM applications WHERE id='menu-ai'"))[0].catalog_source_version,1);
  // billing in schemaVersion 1: rifiutato
  m.set({...m.doc,schemaVersion:1,version:3,billing:billing()});assert.equal((await m.sync()).body.ok,false);
  // vendita online: interruttore dell'admin, registrato
  assert.equal((await h.request('/v1/applications/menu-ai/billing/settings','PUT',{enabled:true})).body.enabled,true);
  assert.equal((await h.request('/v1/applications/menu-ai/billing')).body.enabled,true);
  assert.ok((await h.store.query("SELECT 1 FROM audit WHERE action='billing.enable'")).length);
  // senza chiave Stripe: 409 billing_unavailable, e la sincronizzazione non si rompe
  stripe.modeValue=null;assert.equal((await h.request('/v1/applications/menu-ai/billing/publish','POST')).status,409);
  m.set({...m.doc,schemaVersion:2,version:4,billing:billing()});assert.equal((await m.sync()).body.ok,true);
 }finally{await h.close();}
});
