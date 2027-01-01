import {BadRequestException,ConflictException,ForbiddenException,NotFoundException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import dns from 'node:dns/promises';
import {isIP} from 'node:net';
import {z} from 'zod';
import {publicAddress,webhookEnvelope} from '../../../runner/src/webhooks.js';
import {SESSION_EVENT} from '../../../runner/src/session-events.js';
import {audit,type Database} from '../database.js';
import type {AutomationService} from '../automation.service.js';
import {N8N_SCOPE_FUNCTIONS,type N8nContext} from './connection.service.js';
import {seal,secret} from '../security.js';
import {parse,uuid} from '../validation.js';

export const BILLING_EVENT='billing.subscription.updated';

/**
 * Abbonamento verso n8n (EUL-2932), indipendente dal webhook di billing dell'app. Non ha sessione né numero: l'evento si
 * registra sull'installazione di ogni connessione che ascolta con `n8n.billing`, così la busta è quella degli altri eventi
 * e le installazioni dei clienti non accumulano nulla. Senza ascoltatori non si scrive niente.
 */
export async function emitN8nBilling(tx:{query:(sql:string,params?:unknown[])=>Promise<{rows:any[]}>},payload:{reason:string;subscription:unknown}){
 const listeners=(await tx.query(`SELECT w.id AS endpoint_id,w.installation_id FROM n8n_subscriptions s
  JOIN n8n_connections c ON c.id=s.connection_id JOIN webhook_endpoints w ON w.id=s.endpoint_id
  WHERE s.deleted_at IS NULL AND w.enabled AND $1=ANY(s.event_kinds) AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()
   AND c.scopes ? 'n8n.billing' ORDER BY w.installation_id,c.id`,[BILLING_EVENT])).rows;
 const events=new Map<string,string>();
 for(const {endpoint_id,installation_id} of listeners){
  let eventId=events.get(installation_id);
  if(!eventId){
   events.set(installation_id,eventId=randomUUID());
   await tx.query('INSERT INTO events(id,installation_id,session_id,kind,payload) VALUES($1,$2,null,$3,$4)',[eventId,installation_id,BILLING_EVENT,JSON.stringify(payload)]);
  }
  await tx.query('INSERT INTO deliveries(id,event_id,endpoint_id) VALUES($1,$2,$3)',[randomUUID(),eventId,endpoint_id]);
 }
}

/** Authorize the stored author before every attempt; return only a non-sensitive denial reason. */
export async function n8nWebhookDenial(db:Database,automations:Pick<AutomationService,'current'|'connectAdmin'>,endpointId:string,eventId:string):Promise<string|null>{
 const args=[endpointId,eventId];
 const [connection]=await db.query('SELECT id,app_id,installation_id,actor,expires_at FROM n8n_webhook_connection($1,$2)',args);
 if(!connection)return 'n8n_subscription_inactive';
 const rights=await automations.current({...connection,functions:N8N_SCOPE_FUNCTIONS['n8n.events']});
 if(!rights.allowed)return rights.reason;
 const [event]=await db.query('SELECT kind FROM events WHERE id=$1',[eventId]);
 if(event?.kind===BILLING_EVENT&&!await automations.connectAdmin(connection.actor))return 'n8n_billing_admin_required';
 // The identity check may involve network I/O. Re-read lifecycle and archive after it completes.
 const active=await db.query('SELECT 1 FROM n8n_webhook_connection($1,$2)',args);
 return active.length?null:'n8n_subscription_inactive';
}

const kinds=['message.received','message.interactive_response','message.sent','message.ack','bot.step','bot.completed',SESSION_EVENT,BILLING_EVENT] as const;
const subscriptionInput=z.object({
 url:z.string().min(1).max(2048),
 events:z.array(z.enum(kinds)).min(1).max(kinds.length).default(['message.received']),
 archiveId:uuid.optional(),
 includeOwnMessages:z.boolean().default(false)
}).strict();
const pollInput=z.object({
 after:z.string().max(56).optional(),
 limit:z.string().regex(/^[1-9]\d?$/).or(z.literal('100')).default('50').transform(Number)
}).strict();

async function webhookUrl(value:string):Promise<string>{
 let url:URL;
 try{url=new URL(value);}catch{throw new BadRequestException('n8n_webhook_url_rejected');}
 if(url.protocol!=='https:'||url.port||url.username||url.password||url.href.includes('#'))
  throw new BadRequestException('n8n_webhook_url_rejected');
 const hostname=url.hostname,ip=isIP(hostname.replace(/^\[|\]$/g,''));
 let addresses:string[];
 try{
  addresses=ip?[hostname]:(await dns.lookup(hostname,{all:true,family:4})).map(a=>a.address);
 }catch{throw new BadRequestException('n8n_webhook_dns_unavailable');}
 if(!addresses.length||addresses.some(a=>!publicAddress(a)))throw new BadRequestException('n8n_webhook_private_address');
 return url.href;
}

const connectionLock=`SELECT 1 FROM n8n_connections
 WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() AND scopes ? 'n8n.events'
 AND wa_archive_serves(archive_id,installation_id) FOR NO KEY UPDATE`;

/** Uses the ordinary webhook endpoint (including its encrypted signing secret) and adds only n8n metadata. */
export class N8nEventsService {
 constructor(private readonly db:Database,private readonly connectAdmin:(actor:string)=>Promise<boolean>){}

 async subscribe(ctx:N8nContext,body:unknown){
  const input=parse(subscriptionInput,body);
  if(input.archiveId&&input.archiveId.toLowerCase()!==ctx.archiveId)throw new ForbiddenException('archive_scope_mismatch');
  const billing=input.events.includes(BILLING_EVENT);
  if(billing&&!ctx.scopes.includes('n8n.billing'))throw new ForbiddenException('n8n_billing_not_granted');
  if(billing&&!await this.connectAdmin(ctx.actor))throw new ForbiddenException('n8n_billing_admin_required');
  const url=await webhookUrl(input.url);
  return this.db.transaction(async tx=>{
   if(!(await tx.query(connectionLock,[ctx.connectionId])).rows.length)throw new ForbiddenException('n8n_connection_inactive');
   // Re-registering the same callback (e.g. after a failed manual n8n activation) replaces it and rotates its secret.
   const retired=await tx.query(`UPDATE n8n_subscriptions s SET deleted_at=clock_timestamp()
    FROM webhook_endpoints w WHERE w.id=s.endpoint_id AND s.connection_id=$1 AND s.deleted_at IS NULL AND w.url=$2
    RETURNING s.endpoint_id`,[ctx.connectionId,url]);
   const count=await tx.query('SELECT count(*)::int AS n FROM n8n_subscriptions WHERE connection_id=$1 AND deleted_at IS NULL',[ctx.connectionId]);
   if(count.rows[0].n>=5)throw new ConflictException('n8n_subscription_limit');
   const id=randomUUID(),credential=secret(),events=[...new Set(input.events)];
   await tx.query('INSERT INTO webhook_endpoints(id,installation_id,url,secret_cipher) VALUES($1,$2,$3,$4)',[id,ctx.installationId,url,seal(credential)]);
   await tx.query('INSERT INTO n8n_subscriptions(endpoint_id,connection_id,event_kinds,include_own_messages) VALUES($1,$2,$3,$4)',[id,ctx.connectionId,events,input.includeOwnMessages]);
   // The callback path/query can itself contain a secret; log only the host and non-sensitive filter details.
   await audit(tx,ctx.actor,'n8n.subscription.create',id,{connectionId:ctx.connectionId,host:new URL(url).hostname,events,archiveId:ctx.archiveId,replaced:retired.rows.map(r=>r.endpoint_id)});
   return {id,secret:credential};
  });
 }

 async subscription(ctx:N8nContext,id:string){
  const [row]=await this.db.query(`SELECT w.id,w.url,w.enabled,s.event_kinds AS events,s.include_own_messages AS "includeOwnMessages",
   c.archive_id AS "archiveId",s.created_at AS "createdAt"
   FROM n8n_subscriptions s JOIN webhook_endpoints w ON w.id=s.endpoint_id JOIN n8n_connections c ON c.id=s.connection_id
   WHERE c.id=$1 AND s.endpoint_id=$2 AND s.deleted_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()`,[ctx.connectionId,parse(uuid,id)]);
  if(!row)throw new NotFoundException('n8n_subscription_not_found');
  return row;
 }

 async unsubscribe(ctx:N8nContext,id:string){
  const endpointId=parse(uuid,id);
  await this.db.transaction(async tx=>{
   if(!(await tx.query(connectionLock,[ctx.connectionId])).rows.length)throw new ForbiddenException('n8n_connection_inactive');
   const result=await tx.query(`UPDATE n8n_subscriptions SET deleted_at=clock_timestamp()
    WHERE connection_id=$1 AND endpoint_id=$2 AND deleted_at IS NULL RETURNING endpoint_id`,[ctx.connectionId,endpointId]);
   if(!result.rowCount)throw new NotFoundException('n8n_subscription_not_found');
   await audit(tx,ctx.actor,'n8n.subscription.delete',endpointId,{connectionId:ctx.connectionId});
  });
 }

 async events(ctx:N8nContext,query:unknown){
  const {after,limit}=parse(pollInput,query);
  let position='0';
  if(after!==undefined){
   const prefix=ctx.connectionId+':';
   position=after.slice(prefix.length);
   if(!after.startsWith(prefix)||!/^([1-9]\d{0,18})$/.test(position)||BigInt(position)>9223372036854775807n)
    throw new BadRequestException('n8n_cursor_invalid');
  }
  const rows=await this.db.query(`SELECT e.id,e.kind,e.created_at,e.session_id,c.installation_id,e.payload,p.position::text AS position
   FROM n8n_connections c JOIN n8n_poll_events p ON p.archive_id=c.archive_id JOIN events e ON e.id=p.event_id
   WHERE c.id=$1 AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() AND c.scopes ? 'n8n.events'
    AND c.id=ANY(p.connection_ids) AND wa_serves(e.session_id,c.installation_id)
    AND n8n_event_archive(e.session_id,e.payload)=c.archive_id AND p.position>$2::bigint
   ORDER BY p.position LIMIT $3`,[ctx.connectionId,position,limit]);
  return {events:rows.map(webhookEnvelope),cursor:rows.length?`${ctx.connectionId}:${rows[rows.length-1].position}`:after??null};
 }
}
