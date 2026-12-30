import {Injectable,BadRequestException,ConflictException,NotFoundException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {randomUUID} from 'node:crypto';
import {Database,audit} from './database.js';
import {hash} from './security.js';
import {StripeGateway} from './stripe-gateway.js';
import {billingCycles,billingDeclarationSchema,billingItems,billingProblems,lookupKey,productId,type BillingDeclaration} from './billing-catalog.js';

/**
 * Catalogo di vendita di un'app (docs/PAGAMENTI.md § 3): il prodotto lo dichiara nella matrice delle funzioni,
 * Connect lo conserva e lo pubblica su Stripe. In prova la pubblicazione è automatica, in produzione la avvia
 * un amministratore EULAB.
 */
@Injectable()
export class BillingCatalogService {
 private readonly running=new Map<string,Promise<unknown>>();
 constructor(private readonly db:Database,private readonly stripe:StripeGateway){}

 /** Chiamata dentro l'importazione della matrice: valida e conserva la dichiarazione, niente rete. */
 async declare(tx:PoolClient,appId:string,raw:unknown,functions:string[],sourceVersion:number,actor:string){
  const parsed=billingDeclarationSchema.safeParse(raw);
  if(!parsed.success)throw new BadRequestException(`Catalogo di vendita non valido: ${parsed.error.issues.map(i=>`${i.path.join('.')} ${i.message}`).join('; ')}`);
  const b=parsed.data,problems=billingProblems(b,functions);
  if(problems.length)throw new BadRequestException(`Catalogo di vendita non valido: ${problems.join('; ')}`);
  const digest=hash(JSON.stringify(b));
  const old=(await tx.query('SELECT hash FROM billing_catalogs WHERE app_id=$1',[appId])).rows[0];
  if(old?.hash===digest)return {changed:false};
  await tx.query(`INSERT INTO billing_catalogs(app_id,source_version,document,hash) VALUES($1,$2,$3,$4)
   ON CONFLICT(app_id) DO UPDATE SET source_version=$2,document=$3,hash=$4,declared_at=now(),publish_error=null`,[appId,sourceVersion,JSON.stringify(b),digest]);
  await audit(tx,actor,'billing.declare',appId,{sourceVersion,plans:b.plans.map(p=>p.key),addons:b.addons.map(a=>a.key)});
  return {changed:true};
 }

 /** Pubblica su Stripe l'ultima dichiarazione. `auto`: avviata dalla sincronizzazione, solo in prova. */
 async publish(appId:string,actor:string,{auto=false}={}):Promise<{published:boolean;reason?:string;mode?:string}>{
  const mode=this.stripe.mode;
  if(!mode){if(auto)return {published:false,reason:'billing_unavailable'};throw new ConflictException({code:'billing_unavailable',message:'Pagamenti non configurati'});}
  if(auto&&!(await this.db.query('SELECT 1 FROM billing_catalogs WHERE app_id=$1',[appId])).length)return {published:false,reason:'no_catalog'};
  if(auto&&mode==='live')return {published:false,reason:'live_requires_admin',mode};
  if(this.running.has(appId))return this.running.get(appId) as any;
  const task=this.run(appId,actor,mode).finally(()=>this.running.delete(appId));
  this.running.set(appId,task);return task;
 }

 private async run(appId:string,actor:string,mode:'test'|'live'){
  const [cat]=await this.db.query('SELECT c.*,a.name AS app_name FROM billing_catalogs c JOIN applications a ON a.id=c.app_id WHERE c.app_id=$1',[appId]);
  if(!cat)throw new NotFoundException('Nessun catalogo di vendita dichiarato');
  if(cat.published_hash===cat.hash&&cat.published_mode===mode)return {published:false,reason:'up_to_date',mode};
  const b=cat.document as BillingDeclaration,meta={app_id:appId,eulab:'connect'};
  try{
   for(const [position,item] of billingItems(b).entries()){
    const product=await this.stripe.upsertProduct({id:productId(appId,item.key),name:`${cat.app_name} ${item.name}`,active:!item.archived,metadata:{...meta,code:item.key,kind:item.kind}});
    await this.db.query(`INSERT INTO billing_items(app_id,code,kind,name,functions,archived,stripe_product_id,position) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(app_id,code) DO UPDATE SET kind=$3,name=$4,functions=$5,archived=$6,stripe_product_id=$7,position=$8`,[appId,item.key,item.kind,item.name,JSON.stringify(item.functions),!!item.archived,product,position]);
    for(const cycle of billingCycles){
     const amount=item.prices[cycle],key=lookupKey(appId,item.key,cycle),current=await this.stripe.priceByLookupKey(key);
     if(amount===undefined){
      if(current)await this.stripe.archivePrice(current.id);
      await this.db.query('UPDATE billing_prices SET active=false WHERE app_id=$1 AND code=$2 AND cycle=$3',[appId,item.key,cycle]);continue;
     }
     const same=current&&current.unitAmount===amount&&current.currency===b.currency&&current.interval===cycle&&current.taxBehavior===b.taxBehavior&&current.product===product;
     const id=randomUUID(),stripePrice=same?current!.id:await this.stripe.createPrice({product,currency:b.currency,unitAmount:amount,interval:cycle,taxBehavior:b.taxBehavior,lookupKey:key,metadata:{...meta,code:item.key,cycle}},`price:${id}`);
     if(current&&!same)await this.stripe.archivePrice(current.id);
     await this.db.transaction(async tx=>{
      const known=(await tx.query('SELECT id FROM billing_prices WHERE stripe_price_id=$1',[stripePrice])).rows[0];
      await tx.query('UPDATE billing_prices SET active=false WHERE app_id=$1 AND code=$2 AND cycle=$3 AND stripe_price_id IS DISTINCT FROM $4',[appId,item.key,cycle,stripePrice]);
      if(known)await tx.query('UPDATE billing_prices SET active=true WHERE id=$1',[known.id]);
      else await tx.query('INSERT INTO billing_prices(id,app_id,code,cycle,currency,amount,tax_behavior,lookup_key,stripe_price_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,appId,item.key,cycle,b.currency,amount,b.taxBehavior,key,stripePrice]);
     });
    }
   }
   await this.db.transaction(async tx=>{
    const users=Object.fromEntries(b.plans.filter(p=>p.limits?.users!==undefined).map(p=>[p.key,p.limits!.users]));
    await tx.query('UPDATE billing_catalogs SET published_hash=$2,published_mode=$3,published_at=now(),publish_error=null,published_user_limits=$4 WHERE app_id=$1',[appId,cat.hash,mode,JSON.stringify(users)]);
    await audit(tx,actor,'billing.publish',appId,{mode,sourceVersion:cat.source_version});
   });
   return {published:true,mode};
  }catch(e){
   const message=e instanceof Error?e.message:'Pubblicazione non riuscita';
   await this.db.query('UPDATE billing_catalogs SET publish_error=$2 WHERE app_id=$1',[appId,message.slice(0,500)]);
   throw e;
  }
 }

 /** Stato per l'admin: dichiarazione, pubblicato, differenze. */
 async status(appId:string){
  const [app]=await this.db.query('SELECT id,name,billing_enabled FROM applications WHERE id=$1',[appId]);if(!app)throw new NotFoundException();
  const [cat]=await this.db.query('SELECT source_version,document,hash,declared_at,published_hash,published_mode,published_at,publish_error FROM billing_catalogs WHERE app_id=$1',[appId]);
  const items=await this.db.query('SELECT code,kind,name,functions,archived,stripe_product_id FROM billing_items WHERE app_id=$1 ORDER BY kind DESC,position,code',[appId]);
  const prices=await this.db.query('SELECT code,cycle,currency,amount,tax_behavior,lookup_key,stripe_price_id,created_at FROM billing_prices WHERE app_id=$1 AND active ORDER BY code,cycle',[appId]);
  const mode=this.stripe.mode;
  return {appId,enabled:app.billing_enabled,mode,declared:cat?{sourceVersion:cat.source_version,document:cat.document,declaredAt:cat.declared_at}:null,
   published:cat?.published_at?{mode:cat.published_mode,at:cat.published_at}:null,publishError:cat?.publish_error||null,
   upToDate:!!cat&&cat.published_hash===cat.hash&&cat.published_mode===mode,items,prices};
 }

 async setEnabled(appId:string,enabled:boolean,actor:string){
  return this.db.transaction(async tx=>{
   const app=(await tx.query('SELECT id FROM applications WHERE id=$1 FOR UPDATE',[appId])).rows[0];if(!app)throw new NotFoundException();
   await tx.query('UPDATE applications SET billing_enabled=$2 WHERE id=$1',[appId,enabled]);
   await audit(tx,actor,enabled?'billing.enable':'billing.disable',appId);return {appId,enabled};
  });
 }

 /** Catalogo pubblicato, per la pagina prezzi del prodotto. Solo codici e importi, mai id Stripe. */
 async catalog(appId:string){
  const items=await this.db.query('SELECT code,kind,name,functions FROM billing_items WHERE app_id=$1 AND NOT archived ORDER BY kind DESC,position,code',[appId]);
  const prices=await this.db.query('SELECT code,cycle,currency,amount,tax_behavior FROM billing_prices WHERE app_id=$1 AND active',[appId]);
  const of=(code:string)=>Object.fromEntries(prices.filter(p=>p.code===code).map(p=>[p.cycle,p.amount]));
  const pick=(kind:string)=>items.filter(i=>i.kind===kind).map(i=>({key:i.code,name:i.name,functions:i.functions,prices:of(i.code)}));
  return {appId,currency:prices[0]?.currency||'eur',taxBehavior:prices[0]?.tax_behavior||null,plans:pick('plan'),addons:pick('addon')};
 }
}
