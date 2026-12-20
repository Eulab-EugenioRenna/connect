import {Injectable,ServiceUnavailableException} from '@nestjs/common';
import Stripe from 'stripe';

/**
 * Le sole operazioni Stripe usate da Connect, dietro un'interfaccia piccola: nei test si sostituisce
 * con un finto Stripe. La chiave arriva da STRIPE_SECRET_KEY (meglio ristretta); senza chiave i pagamenti
 * sono spenti e ogni chiamata risponde 503 billing_unavailable.
 */
export type StripeMode='test'|'live';
export interface StripeProductInput {id:string;name:string;active:boolean;metadata:Record<string,string>}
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
}
