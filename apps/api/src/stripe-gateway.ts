import {Injectable,ServiceUnavailableException} from '@nestjs/common';
import Stripe from 'stripe';

/**
 * Le sole operazioni Stripe usate da Connect, dietro un'interfaccia piccola: nei test si sostituisce
 * con un finto Stripe. La chiave arriva da STRIPE_SECRET_KEY (meglio ristretta); senza chiave i pagamenti
 * sono spenti e ogni chiamata risponde 503 billing_unavailable.
 */
export type StripeMode='test'|'live';
export interface StripeProductInput {id:string;name:string;active:boolean;metadata:Record<string,string>}
export interface StripeCheckoutInput {prices:string[];customerEmail?:string;stripeCustomer?:string;reference:string;metadata:Record<string,string>;successUrl:string;cancelUrl:string;idempotencyKey:string}
/** Abbonamento Stripe ridotto ai campi che servono a Connect (§ 6). */
export interface StripeSubscriptionView {id:string;customer:string;status:string;cancelAtPeriodEnd:boolean;currentPeriodEnd:number|null;prices:string[];items:{id:string;price:string}[];metadata:Record<string,string>;paused:boolean;pendingPrices?:string[];lastPayment:{amount:number;currency:string;status:string;paidAt:number|null}|null}
export interface StripeEventView {id:string;type:string;object:any}
export interface StripePriceInput {product:string;currency:string;unitAmount:number;interval:'month'|'year';taxBehavior:'inclusive'|'exclusive';lookupKey:string;metadata:Record<string,string>}

@Injectable()
export class StripeGateway {
 private client?:Stripe;
 get mode():StripeMode|null{const k=process.env.STRIPE_SECRET_KEY||'';return /^(sk|rk)_live_/.test(k)?'live':/^(sk|rk)_test_/.test(k)?'test':null;}
 private stripe(){
  if(!this.mode)throw new ServiceUnavailableException({code:'billing_unavailable',message:'Pagamenti non configurati'});
  return this.client??=new Stripe(process.env.STRIPE_SECRET_KEY!,{maxNetworkRetries:2,appInfo:{name:'EULAB Connect'}});
 }
 /** Crea il prodotto con l'id scelto da Connect, oppure lo aggiorna se esiste già. */
 async upsertProduct(p:StripeProductInput){
  const s=this.stripe();
  try{const old=await s.products.retrieve(p.id);if(old.name!==p.name||old.active!==p.active)await s.products.update(p.id,{name:p.name,active:p.active,metadata:p.metadata});return p.id;}
  catch(e:any){if(e?.code!=='resource_missing')throw e;}
  return (await s.products.create({id:p.id,name:p.name,active:p.active,metadata:p.metadata})).id;
 }
 /** Il prezzo attivo con quella lookup_key, se c'è. */
 async priceByLookupKey(lookupKey:string){
  const [p]=(await this.stripe().prices.list({lookup_keys:[lookupKey],active:true,limit:1})).data;
  return p?{id:p.id,unitAmount:p.unit_amount,currency:p.currency,interval:p.recurring?.interval,taxBehavior:p.tax_behavior,product:typeof p.product==='string'?p.product:p.product.id}:null;
 }
 /** Nuovo prezzo; transfer_lookup_key sposta la lookup_key dal prezzo precedente a questo. */
 async createPrice(p:StripePriceInput,idempotencyKey:string){
  return (await this.stripe().prices.create({product:p.product,currency:p.currency,unit_amount:p.unitAmount,recurring:{interval:p.interval},tax_behavior:p.taxBehavior,lookup_key:p.lookupKey,transfer_lookup_key:true,metadata:p.metadata},{idempotencyKey})).id;
 }
 async archivePrice(id:string){await this.stripe().prices.update(id,{active:false});}

 async createCheckout(c:StripeCheckoutInput){
  const session=await this.stripe().checkout.sessions.create({mode:'subscription',line_items:c.prices.map(price=>({price,quantity:1})),
   ...(c.stripeCustomer?{customer:c.stripeCustomer}:c.customerEmail?{customer_email:c.customerEmail}:{}),
   client_reference_id:c.reference,metadata:c.metadata,subscription_data:{metadata:c.metadata},
   success_url:c.successUrl,cancel_url:c.cancelUrl,allow_promotion_codes:true,billing_address_collection:'required',tax_id_collection:{enabled:true}},{idempotencyKey:c.idempotencyKey});
  return {id:session.id,url:session.url!,expiresAt:session.expires_at};
 }
 async retrieveCheckout(id:string){
  const s=await this.stripe().checkout.sessions.retrieve(id);
  return {id:s.id,status:s.status,paymentStatus:s.payment_status,subscription:typeof s.subscription==='string'?s.subscription:s.subscription?.id??null,customer:typeof s.customer==='string'?s.customer:s.customer?.id??null,metadata:(s.metadata||{}) as Record<string,string>};
 }
 async retrieveSubscription(id:string):Promise<StripeSubscriptionView>{
  const s=await this.stripe().subscriptions.retrieve(id,{expand:['latest_invoice']});
  const items=s.items.data,inv=s.latest_invoice&&typeof s.latest_invoice!=='string'?s.latest_invoice:null;
  // Dal 2025 la fine del periodo sta sulle voci dell'abbonamento.
  const end=items.map(i=>(i as any).current_period_end as number|undefined).filter(Boolean) as number[];
  return {id:s.id,customer:typeof s.customer==='string'?s.customer:s.customer.id,status:s.status,cancelAtPeriodEnd:s.cancel_at_period_end,
   currentPeriodEnd:end.length?Math.min(...end):((s as any).current_period_end??null),prices:items.map(i=>i.price.id),items:items.map(i=>({id:i.id,price:i.price.id})),metadata:(s.metadata||{}) as Record<string,string>,paused:!!s.pause_collection,pendingPrices:s.pending_update?.subscription_items?.map(i=>i.price.id)??[],
   lastPayment:inv?{amount:inv.amount_paid,currency:inv.currency,status:inv.status||'',paidAt:inv.status_transitions?.paid_at??null}:null};
 }
 /** Verifica la firma Stripe del webhook (STRIPE_WEBHOOK_SECRET) e restituisce l'evento. */
 verifyEvent(raw:Buffer,signature:string):StripeEventView{
  const secret=process.env.STRIPE_WEBHOOK_SECRET;
  if(!secret)throw new ServiceUnavailableException({code:'billing_unavailable',message:'Webhook Stripe non configurato'});
  const e=this.stripe().webhooks.constructEvent(raw,signature,secret);
  return {id:e.id,type:e.type,object:e.data.object};
 }

 /**
  * Porta l'abbonamento alle voci volute: toglie le voci vecchie, aggiunge le nuove; conguagli calcolati e fatturati subito da Stripe.
  * Se il pagamento del conguaglio chiede una conferma al cliente, il cambio resta in sospeso e torna l'indirizzo della fattura.
  */
 async changeSubscription(id:string,remove:string[],add:string[],idempotencyKey:string){
  const s=await this.stripe().subscriptions.update(id,{items:[...remove.map(i=>({id:i,deleted:true})),...add.map(price=>({price,quantity:1}))],
   proration_behavior:'always_invoice',payment_behavior:'pending_if_incomplete',expand:['latest_invoice']},{idempotencyKey});
  const inv=s.latest_invoice&&typeof s.latest_invoice!=='string'?s.latest_invoice:null;
  return {pending:!!s.pending_update,actionUrl:s.pending_update&&inv?.hosted_invoice_url?inv.hosted_invoice_url:null};
 }
 /**
  * Pausa (§ 4.6): Stripe non incassa più (le fatture del periodo vengono annullate) e Connect chiude l'accesso.
  * I giorni pagati e non goduti restano nei metadati dell'abbonamento e tornano alla ripresa.
  */
 async pauseSubscription(id:string,metadata:Record<string,string>,idempotencyKey:string){
  await this.stripe().subscriptions.update(id,{pause_collection:{behavior:'void'},metadata},{idempotencyKey});
 }
 /**
  * Ripresa: i giorni conservati diventano un periodo senza addebito (trial_end), poi i rinnovi ripartono da lì.
  * Senza giorni da restituire il nuovo periodo parte subito e si paga ora.
  */
 async resumeSubscription(id:string,trialEnd:number|null,idempotencyKey:string){
  await this.stripe().subscriptions.update(id,{pause_collection:'' as any,metadata:{paused_at:'',paused_remaining_seconds:''},proration_behavior:'none',
   ...(trialEnd?{trial_end:trialEnd}:({billing_cycle_anchor:'now'} as any))},{idempotencyKey});
 }
 /** Verifica della connessione per la pagina Pagamenti: account, webhook di Connect su Stripe. Mai segreti. */
 async health(webhookUrl:string){
  const s=this.stripe();
  const account=await s.accounts.retrieveCurrent();
  let webhook:{id:string;status:string;events:number;apiVersion:string|null}|null=null,webhookError:string|null=null;
  try{const list=await s.webhookEndpoints.list({limit:100});const w=list.data.find(e=>e.url===webhookUrl);
   webhook=w?{id:w.id,status:w.status,events:w.enabled_events.length,apiVersion:w.api_version??null}:null;}catch(e:any){webhookError=e?.message||'non leggibile';}
  return {account:{id:account.id,name:account.settings?.dashboard?.display_name||account.business_profile?.name||'',chargesEnabled:!!account.charges_enabled,payoutsEnabled:!!account.payouts_enabled,country:account.country||'',currency:account.default_currency||''},webhook,webhookError};
 }
 /** Il portale lascia cambiare piano? Senza configurazione indicata vale quella predefinita dell'account. */
 async portalAllowsPlanChange(){
  const s=this.stripe(),id=process.env.STRIPE_PORTAL_CONFIGURATION;
  const configuration=id?await s.billingPortal.configurations.retrieve(id):(await s.billingPortal.configurations.list({is_default:true,limit:1})).data[0];
  return !configuration||configuration.features.subscription_update.enabled;
 }
 async portal(customer:string,returnUrl:string){
  // Portale di Connect (carta, fatture, disdetta a fine periodo; i cambi di piano passano da Connect), non quello predefinito dell'account.
  const configuration=process.env.STRIPE_PORTAL_CONFIGURATION||undefined;
  return (await this.stripe().billingPortal.sessions.create({customer,return_url:returnUrl,...(configuration?{configuration}:{})})).url;
 }
}
