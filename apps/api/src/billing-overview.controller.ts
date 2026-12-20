import {Controller,Get} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {Admin} from './auth.js';
import {Database} from './database.js';
import {StripeGateway} from './stripe-gateway.js';

const WEBHOOK_PATH='/v1/billing/stripe/webhook';

/** Pagina «Pagamenti» dell'admin: connessione Stripe, prodotti di ogni app, vendite. */
@Controller('v1/billing-admin') @ApiTags('Pagamenti') @ApiBearerAuth()
export class BillingOverviewController {
 constructor(private readonly db:Database,private readonly stripe:StripeGateway){}

 @Get('overview') @Admin() async overview(){
  const mode=this.stripe.mode,base=(process.env.PUBLIC_CONNECT_URL||'https://connect.eulab.cloud').replace(/\/$/,'');
  const configured={secretKey:!!mode,webhookSecret:!!process.env.STRIPE_WEBHOOK_SECRET,portal:!!process.env.STRIPE_PORTAL_CONFIGURATION};
  let stripe:any=null,stripeError:string|null=null;
  if(mode){try{stripe=await this.stripe.health(base+WEBHOOK_PATH);}catch(e:any){stripeError=e?.message||'Stripe non raggiungibile';}}
  const [lastEvent]=await this.db.query('SELECT type,received_at AS "receivedAt",processed_at AS "processedAt",error FROM billing_stripe_events ORDER BY received_at DESC LIMIT 1');
  const [eventStats]=await this.db.query(`SELECT count(*)::int AS total,count(*) FILTER (WHERE error IS NOT NULL)::int AS errors,count(*) FILTER (WHERE received_at>now()-interval '24 hours')::int AS today FROM billing_stripe_events`);
  const apps=await this.db.query(`SELECT a.id AS "appId",a.name,a.billing_enabled AS enabled,
    (c.app_id IS NOT NULL) AS declared,c.published_at AS "publishedAt",c.published_mode AS "publishedMode",c.publish_error AS "publishError",
    (c.app_id IS NOT NULL AND c.published_hash=c.hash AND c.published_mode=$1) AS "upToDate",
    (SELECT count(*)::int FROM billing_items i WHERE i.app_id=a.id AND i.kind='plan' AND NOT i.archived) AS plans,
    (SELECT count(*)::int FROM billing_items i WHERE i.app_id=a.id AND i.kind='addon' AND NOT i.archived) AS addons,
    (SELECT min(p.amount) FROM billing_prices p JOIN billing_items i ON i.app_id=p.app_id AND i.code=p.code AND i.kind='plan' WHERE p.app_id=a.id AND p.active AND p.cycle='month') AS "fromMonthly",
    (SELECT min(p.currency) FROM billing_prices p WHERE p.app_id=a.id AND p.active) AS currency,
    (SELECT count(*)::int FROM billing_subscriptions s WHERE s.app_id=a.id AND s.access) AS active
   FROM applications a LEFT JOIN billing_catalogs c ON c.app_id=a.id
   WHERE c.app_id IS NOT NULL OR a.billing_enabled ORDER BY a.name`,[mode]);
  // Entrate ricorrenti mensili stimate dai prezzi attivi del catalogo (annuale diviso 12), per abbonamenti con accesso.
  const subscriptions=await this.db.query(`SELECT s.id,s.app_id AS "appId",a.name AS "appName",c.name AS "customerName",s.status,s.access,s.plan,s.cycle,s.addons,
    s.current_period_end AS "currentPeriodEnd",s.cancel_at_period_end AS "cancelAtPeriodEnd",s.activation_state AS "activationState",s.updated_at AS "updatedAt",s.created_at AS "createdAt",
    COALESCE((SELECT sum(p.amount) FROM billing_prices p WHERE p.app_id=s.app_id AND p.active AND p.cycle=s.cycle AND (p.code=s.plan OR s.addons ? p.code)),0)::bigint AS amount,
    (SELECT min(p.currency) FROM billing_prices p WHERE p.app_id=s.app_id AND p.active) AS currency
   FROM billing_subscriptions s JOIN applications a ON a.id=s.app_id LEFT JOIN customers c ON c.id=s.customer_id ORDER BY s.updated_at DESC LIMIT 300`);
  const monthly:Record<string,number>={};
  for(const s of subscriptions)if(s.access&&s.currency){const m=Number(s.amount)/(s.cycle==='year'?12:1);monthly[s.currency]=(monthly[s.currency]||0)+m;}
  const count=(f:(s:any)=>boolean)=>subscriptions.filter(f).length;
  return {mode,configured,stripe,stripeError,webhookUrl:base+WEBHOOK_PATH,lastEvent:lastEvent||null,events:eventStats,apps,
   sales:{active:count(s=>s.status==='active'),trialing:count(s=>s.status==='trialing'),pastDue:count(s=>s.status==='past_due'),canceled:count(s=>s.status==='canceled'),
    needsAdmin:count(s=>s.activationState==='needs_admin'),monthly:Object.entries(monthly).map(([currency,amount])=>({currency,amount:Math.round(amount)}))},
   subscriptions};
 }
}
