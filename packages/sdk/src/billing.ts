import {verifyWebhook} from './server.js';
import {defineFunctions,type AppFunction,type FunctionMatrix} from './functions.js';

/**
 * Pagamenti tramite il gateway di Connect (docs/PAGAMENTI.md). Solo backend: usa la credenziale della sorgente.
 * Il prodotto non parla mai con Stripe: dichiara i piani, chiede i pagamenti, riceve un evento con lo stato completo.
 */
export type BillingCycle='month'|'year';
export interface BillingItem {key:string;name:string;functions:string[];prices:{month?:number;year?:number};archived?:boolean;limits?:Record<string,number>}
export interface BillingDeclaration {currency:'eur';taxBehavior:'inclusive'|'exclusive';plans:BillingItem[];addons?:BillingItem[]}
export interface BillingMatrix extends Omit<FunctionMatrix,'schemaVersion'> {schemaVersion:2;billing:BillingDeclaration}

/** Oggetto abbonamento del contratto (§ 6). Il prodotto apre o chiude solo in base ad `access`. */
export interface BillingSubscription {
 appId:string;localTenantId:string|null;customerId:string|null;version:number;source:'stripe'|'contract';
 plan:string|null;cycle:BillingCycle|null;addons:string[];status:string;access:boolean;
 currentPeriodEnd:string|null;cancelAtPeriodEnd:boolean;
 /** In pausa (status «paused», access false): da quando e quanti giorni già pagati tornano alla ripresa. Assente prima della 0.16. */
 pause?:{since:string;remainingDays:number}|null;
 bundle:string|null;lastPayment:{amount:number;currency:string;at:string}|null;
}
export type BillingReason='checkout_completed'|'renewed'|'payment_failed'|'plan_changed'|'cancel_scheduled'|'cancel_reverted'|'canceled'|'reactivated'|'paused'|'resumed'|'contract'|'updated';
export interface BillingEvent {id:string;kind:'billing.subscription.updated';createdAt:string;installationId:string|null;sessionId:null;payload:{reason:BillingReason;subscription:BillingSubscription}}

export interface CheckoutBase {plan:string;cycle:BillingCycle;addons?:string[];successUrl:string;cancelUrl:string}
/** Cliente nuovo: la richiesta di attivazione creata alla registrazione. Cliente attivo: il suo localTenantId. */
export type CheckoutInput=(CheckoutBase&{activationRequestId:string})|(CheckoutBase&{localTenantId:string});
export interface CheckoutResult {checkoutId:string;url:string;expiresAt:string}
export interface ChangeInput {localTenantId:string;plan:string;cycle:BillingCycle;addons?:string[]}

export class ConnectBillingError extends Error {
 constructor(readonly status:number,readonly code:string,message:string){super(message);this.name='ConnectBillingError';}
}

const key=/^[a-z0-9][a-z0-9-]{0,39}$/;
/** Matrice delle funzioni con i piani in vendita (schemaVersion 2): da servire su /.well-known/eulab-connect.json. */
export function defineBilling(input:Omit<FunctionMatrix,'schemaVersion'>&{billing:BillingDeclaration}):BillingMatrix{
 const base=defineFunctions({appId:input.appId,version:input.version,functions:input.functions});
 const known=new Set(base.functions.map((f:AppFunction)=>f.key)),b=input.billing,items=[...b.plans,...(b.addons||[])],seen=new Set<string>();
 if(b.currency!=='eur'||!['inclusive','exclusive'].includes(b.taxBehavior)||!b.plans.length)throw new ConnectBillingError(400,'invalid_billing','Catalogo di vendita non valido');
 for(const i of items){
  const amounts=[i.prices.month,i.prices.year].filter(v=>v!==undefined) as number[];
  if(!key.test(i.key)||seen.has(i.key)||!i.name.trim()||!amounts.length||amounts.some(a=>!Number.isInteger(a)||a<0)||i.functions.some(f=>!known.has(f)))
   throw new ConnectBillingError(400,'invalid_billing',`Voce di vendita non valida: ${i.key}`);
  seen.add(i.key);
 }
 return {...base,schemaVersion:2,billing:{currency:b.currency,taxBehavior:b.taxBehavior,plans:b.plans.map(p=>({...p})),addons:(b.addons||[]).map(a=>({...a}))}};
}

export class ConnectBilling {
 constructor(private readonly config:{apiUrl:string;sourceId:string;secret:string;presenterId?:string}){}
 private async call<T>(method:'GET'|'POST'|'PUT',path:string,body?:unknown,idempotencyKey?:string):Promise<T>{
  const response=await fetch(new URL('/v1/billing/'+path,this.config.apiUrl),{method,redirect:'error',signal:AbortSignal.timeout(15000),
   headers:{Authorization:'Bearer '+this.config.secret,'X-Connect-Source':this.config.sourceId,...(this.config.presenterId?{'X-Connect-Presenter':this.config.presenterId}:{}),
    ...(body!==undefined?{'Content-Type':'application/json'}:{}),...(idempotencyKey?{'Idempotency-Key':idempotencyKey}:{})},
   ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const text=await response.text();let value:any=null;try{value=text?JSON.parse(text):null;}catch{value=null;}
  if(!response.ok)throw new ConnectBillingError(response.status,typeof value?.code==='string'?value.code:response.status===401?'unauthorized':'billing_error',typeof value?.message==='string'?value.message:`Connect pagamenti ${response.status}`);
  return value as T;
 }
 /** Avvia il pagamento: mandare il cliente su `url`. `{CHECKOUT_ID}` in successUrl viene sostituito da Connect. */
 checkout(input:CheckoutInput,idempotencyKey:string){return this.call<CheckoutResult>('POST','checkout',{...input,addons:input.addons||[]},idempotencyKey);}
 /** Al ritorno dalla pagina di pagamento, se l'evento non è ancora arrivato. */
 confirm(checkoutId:string){return this.call<{paid:boolean;subscription:BillingSubscription|null}>('POST','checkout/confirm',{checkoutId});}
 /** Situazione voluta, completa. Se il conguaglio va confermato dal cliente arriva `actionUrl`. */
 change(input:ChangeInput,idempotencyKey:string){return this.call<BillingSubscription&{actionUrl?:string}>('POST','change',{...input,addons:input.addons||[]},idempotencyKey);}
 /** Mette in pausa: servizio spento ovunque, giorni pagati conservati. `409 not_pausable` se c'è un rinnovo da pagare o una disdetta in corso. */
 pause(localTenantId:string,idempotencyKey:string){return this.call<BillingSubscription>('POST','pause',{localTenantId},idempotencyKey);}
 /** Riprende: i giorni conservati tornano senza addebito, poi i rinnovi ripartono. `409 not_paused` se non è in pausa. */
 resume(localTenantId:string,idempotencyKey:string){return this.call<BillingSubscription>('POST','resume',{localTenantId},idempotencyKey);}
 /** Portale Stripe: carta, fatture, disdetta. */
 portal(localTenantId:string,returnUrl:string){return this.call<{url:string}>('POST','portal',{localTenantId,returnUrl});}
 /** Lettura di riallineamento; `null` se l'azienda non ha abbonamenti. */
 async subscription(localTenantId:string){
  try{return await this.call<BillingSubscription>('GET','subscription?'+new URLSearchParams({localTenantId}));}
  catch(e){if(e instanceof ConnectBillingError&&e.code==='no_subscription')return null;throw e;}
 }
 /** Registra il ricevitore degli eventi. Il segreto si vede solo qui: salvarlo come CONNECT_WEBHOOK_SECRET. */
 registerWebhook(url:string){return this.call<{url:string;secret:string}>('PUT','webhook',{url});}
}

/**
 * Verifica e legge un evento di pagamento. `rawBody` è il corpo esatto ricevuto (non riserializzato).
 * Restituisce null se la firma non torna o l'evento non è di pagamento. Lo scarto dei doppioni (per `id`)
 * e delle versioni vecchie (per `customerId`) resta al prodotto.
 */
export function parseBillingEvent(secret:string,rawBody:string,headers:{get(name:string):string|null}|Record<string,string|string[]|undefined>,now=Date.now()):BillingEvent|null{
 const read=(name:string)=>{const h:any=headers;const v=typeof h.get==='function'?h.get(name):h[name]??h[name.toLowerCase()];return Array.isArray(v)?v[0]:v||'';};
 if(!verifyWebhook(secret,rawBody,read('x-eulab-timestamp'),read('x-eulab-signature'),now))return null;
 let e:any;try{e=JSON.parse(rawBody);}catch{return null;}
 if(e?.kind!=='billing.subscription.updated'||typeof e.id!=='string'||e.id!==read('x-eulab-event-id'))return null;
 const s=e.payload?.subscription;
 if(!s||typeof s.appId!=='string'||!Number.isInteger(s.version)||typeof s.access!=='boolean'||!Array.isArray(s.addons))return null;
 return e as BillingEvent;
}
