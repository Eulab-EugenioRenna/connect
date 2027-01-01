import {BadRequestException,ConflictException,ForbiddenException,Injectable,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Database,audit} from '../database.js';
import {AutomationService} from '../automation.service.js';
import {equalSecret,hash,secret} from '../security.js';
import {uuid} from '../validation.js';

/**
 * Ambiti di una Connessione n8n. `n8n.read` e `n8n.billing` non sono fra i predefiniti e vogliono un consenso proprio.
 * `n8n.read` risponde solo con `N8N_READ_ENABLED=true`. `n8n.billing` dà gli abbonamenti di tutti i clienti: chi ha
 * creato la connessione deve essere amministratore Connect adesso, non solo quando l'ha creata.
 */
export const N8N_SCOPES=['n8n.events','n8n.send','n8n.verify','n8n.read','n8n.billing'] as const;
export type N8nScope=typeof N8N_SCOPES[number];
export const DEFAULT_N8N_SCOPES:N8nScope[]=['n8n.events','n8n.send','n8n.verify'];
/** Funzioni Connect che l'autore deve avere, adesso e senza bypass admin, perché la richiesta di quell'ambito sia ammessa. */
export const N8N_SCOPE_FUNCTIONS:Record<N8nScope,string[]>={
 'n8n.events':['whatsapp.manage'],
 'n8n.send':['whatsapp.manage','whatsapp.send'],
 'n8n.verify':['whatsapp.manage'],
 'n8n.read':['whatsapp.read'],
 'n8n.billing':['whatsapp.manage']
};
export const DEFAULT_EXPIRY_DAYS=90,MAX_EXPIRY_DAYS=366;
export const SECRET_PREFIX='n8nc_';
const DAY=86400000;

export const createConnectionSchema=z.object({
 installationId:uuid,archiveId:uuid,
 // Messaggi e numeri escono verso un server terzo (specifica §8.6): senza consenso esplicito la connessione non nasce.
 consent:z.literal(true),
 // La lettura delle conversazioni già archiviate è un consenso a parte (EUL-2931).
 readConsent:z.literal(true).optional(),
 // Gli abbonamenti di tutti i clienti escono verso lo stesso server: consenso a parte (EUL-2932).
 billingConsent:z.literal(true).optional(),
 scopes:z.array(z.enum(N8N_SCOPES)).min(1).max(N8N_SCOPES.length).default(DEFAULT_N8N_SCOPES).transform(v=>[...new Set(v)].sort()),
 label:z.string().trim().max(120).default(''),
 expiresInDays:z.number().int().min(1).max(MAX_EXPIRY_DAYS).default(DEFAULT_EXPIRY_DAYS)
}).strict().refine(v=>!v.scopes.includes('n8n.read')||v.readConsent,{path:['readConsent'],message:'Serve il consenso alla lettura delle conversazioni'})
 .refine(v=>!v.scopes.includes('n8n.billing')||v.billingConsent,{path:['billingConsent'],message:'Serve il consenso all’invio degli abbonamenti di tutti i clienti'})
 .refine(v=>!v.scopes.includes('n8n.billing')||v.scopes.includes('n8n.events'),{path:['scopes'],message:'n8n.billing richiede n8n.events'});
export const rotateConnectionSchema=z.object({expiresInDays:z.number().int().min(1).max(MAX_EXPIRY_DAYS).default(DEFAULT_EXPIRY_DAYS)}).strict();

export interface N8nConnectionView {id:string;installationId:string;appId:string;archiveId:string;number:string;actor:string;label:string;scopes:N8nScope[];revision:number;status:'active'|'expired'|'revoked';expiresAt:string;revokedAt:string|null;rotatedAt:string|null;lastUsedAt:string|null;createdAt:string}
/** Cosa i controller dei figli (eventi, azioni) trovano su `req.n8n` dopo la guardia. */
export interface N8nContext {connectionId:string;installationId:string;appId:string;archiveId:string;actor:string;scope:N8nScope|null;scopes:N8nScope[]}
const iso=(v:any)=>v?new Date(v).toISOString():null;
const SELECT='SELECT c.*,a.number FROM n8n_connections c JOIN wa_archives a ON a.id=c.archive_id';
// Confronto a tempo costante anche con id sconosciuto: nessuna differenza osservabile fra «id errato» e «segreto errato».
const UNKNOWN_HASH=hash('n8n-unknown-connection');

export function connectionView(c:any):N8nConnectionView{
 const revoked=!!c.revoked_at,expired=new Date(c.expires_at).getTime()<=Date.now();
 return {id:c.id,installationId:c.installation_id,appId:c.app_id,archiveId:c.archive_id,number:c.number,actor:c.actor,label:c.label,scopes:c.scopes,revision:c.revision,status:revoked?'revoked':expired?'expired':'active',expiresAt:iso(c.expires_at)!,revokedAt:iso(c.revoked_at),rotatedAt:iso(c.rotated_at),lastUsedAt:iso(c.last_used_at),createdAt:iso(c.created_at)!};
}

@Injectable()
export class N8nConnectionService {
 // Database e AutomationService sono di AppModule: li risolve a richiesta, così il modulo n8n resta una riga sola in app.ts e non crea un secondo pool.
 constructor(private readonly ref:ModuleRef){}
 private get db(){return this.ref.get(Database,{strict:false});}
 private get automation(){return this.ref.get(AutomationService,{strict:false});}

 /** Stessa policy delle deleghe (`AutomationService.current`): identità, membership, ruolo, entitlement e licenza dell'autore, mai il bypass admin. */
 private rights(c:any,functions:string[]){
  return this.automation.current({id:c.id,installation_id:c.installation_id,app_id:c.app_id,actor:c.actor,functions,expires_at:c.expires_at,revoked_at:null});
 }
 async connectAdmin(actor:string){return this.automation.connectAdmin(actor);}
 /** Stato proprio della connessione + ambito dell'archivio, poi i diritti dell'autore. */
 async evaluate(c:any,functions:string[]):Promise<{allowed:boolean;reason:string}>{
  const state=this.lifecycle(c);if(state)return {allowed:false,reason:state};
  const served=await this.db.query('SELECT 1 FROM wa_archives WHERE id=$1 AND wa_archive_serves(id,$2::uuid)',[c.archive_id,c.installation_id]);
  if(!served.length)return {allowed:false,reason:'archive_scope_mismatch'};
  const result=await this.rights(c,functions);return {allowed:result.allowed,reason:result.reason};
 }
 /** Tutti i diritti che gli ambiti chiedono, compreso il ruolo di amministratore per `n8n.billing`. */
 async evaluateScopes(c:any,scopes:N8nScope[]):Promise<{allowed:boolean;reason:string}>{
  const result=await this.evaluate(c,[...new Set(scopes.flatMap(s=>N8N_SCOPE_FUNCTIONS[s]))]);
  if(result.allowed&&scopes.includes('n8n.billing')&&!await this.connectAdmin(c.actor))return {allowed:false,reason:'n8n_billing_admin_required'};
  return result;
 }
 lifecycle(c:any):string|null{
  if(c.revoked_at)return 'connection_revoked';
  if(new Date(c.expires_at).getTime()<=Date.now())return 'connection_expired';
  return null;
 }
 private newExpiry(days:number){return new Date(Date.now()+days*DAY);}
 private async requireRights(c:any,scopes:N8nScope[]){const r=await this.evaluateScopes(c,scopes);if(!r.allowed)throw new ForbiddenException(r.reason);}

 /** Crea la connessione per l'autore (chi chiama, con i suoi diritti reali). Il segreto esce una volta sola, qui. */
 async create(actor:string,input:z.infer<typeof createConnectionSchema>){
  const installation=(await this.db.query('SELECT app_id FROM installations WHERE id=$1',[input.installationId]))[0];
  if(!installation)throw new NotFoundException('Installazione non trovata');
  if(!(await this.db.query('SELECT 1 FROM wa_archives WHERE id=$1 AND wa_archive_serves(id,$2::uuid)',[input.archiveId,input.installationId])).length)throw new NotFoundException('Numero non trovato');
  const expiresAt=this.newExpiry(input.expiresInDays),value=SECRET_PREFIX+secret();
  const draft={id:randomUUID(),installation_id:input.installationId,app_id:installation.app_id,archive_id:input.archiveId,actor,expires_at:expiresAt,revoked_at:null};
  await this.requireRights(draft,input.scopes);
  return this.db.transaction(async tx=>{
   await tx.query('INSERT INTO n8n_connections(id,installation_id,app_id,archive_id,actor,label,scopes,secret_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[draft.id,draft.installation_id,draft.app_id,draft.archive_id,actor,input.label,JSON.stringify(input.scopes),hash(value),expiresAt]);
   await audit(tx,actor,'n8n.connection.create',draft.id,{installationId:draft.installation_id,archiveId:draft.archive_id,scopes:input.scopes,consent:input.consent,...(input.scopes.includes('n8n.read')?{readConsent:true}:{}),...(input.scopes.includes('n8n.billing')?{billingConsent:true}:{}),expiresAt:expiresAt.toISOString()});
   const row=(await tx.query(SELECT+' WHERE c.id=$1',[draft.id])).rows[0];return {connection:connectionView(row),secret:value};
  });
 }
 async list(installationId?:string){
  const rows=installationId?await this.db.query(SELECT+' WHERE c.installation_id=$1 ORDER BY c.created_at DESC',[installationId]):await this.db.query(SELECT+' ORDER BY c.created_at DESC LIMIT 200');
  return rows.map(connectionView);
 }
 /** Solo l'autore ruota: chi ruota riceve un segreto che vale con i diritti dell'autore. Il vecchio segreto smette di valere subito. */
 async rotate(id:string,actor:string,expiresInDays:number){
  const c=(await this.db.query(SELECT+' WHERE c.id=$1',[id]))[0];
  if(!c)throw new NotFoundException('Connessione non trovata');
  if(c.actor!==actor)throw new ForbiddenException('connection_author_required');
  if(c.revoked_at)throw new ConflictException('connection_revoked');
  const expiresAt=this.newExpiry(expiresInDays),value=SECRET_PREFIX+secret();
  await this.requireRights({...c,expires_at:expiresAt},c.scopes as N8nScope[]);
  return this.db.transaction(async tx=>{
   const updated=(await tx.query('UPDATE n8n_connections SET secret_hash=$2,expires_at=$3,revision=revision+1,rotated_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id',[id,hash(value),expiresAt])).rows[0];
   if(!updated)throw new ConflictException('connection_revoked');
   await audit(tx,actor,'n8n.connection.rotate',id,{installationId:c.installation_id,revision:c.revision+1,expiresAt:expiresAt.toISOString()});
   const row=(await tx.query(SELECT+' WHERE c.id=$1',[id])).rows[0];return {connection:connectionView(row),secret:value};
  });
 }
 /** Qualunque admin può revocare (direzione sicura). Idempotente. */
 async revoke(id:string,actor:string){
  return this.db.transaction(async tx=>{
   const c=(await tx.query(SELECT+' WHERE c.id=$1 FOR UPDATE OF c',[id])).rows[0];
   if(!c)throw new NotFoundException('Connessione non trovata');
   if(!c.revoked_at){
    c.revoked_at=new Date();c.revision++;
    await tx.query('UPDATE n8n_connections SET revoked_at=$2,revoked_by=$3,revision=$4 WHERE id=$1',[id,c.revoked_at,actor,c.revision]);
    await audit(tx,actor,'n8n.connection.revoke',id,{installationId:c.installation_id,revision:c.revision});
   }
   return connectionView(c);
  });
 }

 /** Riconosce la credenziale presentata. Risposta uniforme (401) per id mancante, sconosciuto o segreto errato. */
 async authenticate(id:string|undefined,presented:string|undefined){
  const valid=!!id&&uuid.safeParse(id).success&&!!presented;
  const c=valid?(await this.db.query(SELECT+' WHERE c.id=$1',[id]))[0]:undefined;
  const match=equalSecret(presented||'',c?.secret_hash||UNKNOWN_HASH);
  if(!c||!match)throw new UnauthorizedException('n8n_credential_invalid');
  return c;
 }
 /** Registra l'uso (ultimo uso + audit). Non scrive mai il segreto. */
 async recordUse(c:any,scope:N8nScope|null,request:{method:string;route:string},outcome:{allowed:boolean;reason:string}){
  await this.db.transaction(async tx=>{
   if(outcome.allowed)await tx.query('UPDATE n8n_connections SET last_used_at=now() WHERE id=$1',[c.id]);
   await audit(tx,'n8n:'+c.id,outcome.allowed?'n8n.connection.use':'n8n.connection.denied',c.id,{installationId:c.installation_id,author:c.actor,scope,method:request.method,route:request.route,...(outcome.allowed?{}:{reason:outcome.reason})});
  });
 }
 /** Vista per `GET /v1/n8n/me`: la verifica della credenziale con lo stato attuale dei diritti. */
 async me(c:any){
  const rights=await this.evaluateScopes(c,c.scopes as N8nScope[]);
  return {...connectionViewPublic(c),current:rights};
 }
}
function connectionViewPublic(c:any){const v=connectionView(c);return {id:v.id,installationId:v.installationId,archiveId:v.archiveId,number:v.number,scopes:v.scopes,label:v.label,status:v.status,expiresAt:v.expiresAt,lastUsedAt:v.lastUsedAt};}
