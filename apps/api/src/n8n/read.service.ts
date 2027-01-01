import {BadRequestException,ForbiddenException} from '@nestjs/common';
import {z} from 'zod';
import {audit,type Database} from '../database.js';
import {hash} from '../security.js';
import {parse,uuid} from '../validation.js';
import type {N8nContext} from './connection.service.js';

/** Solo chat private e gruppi: niente stati né canali. */
const CHAT=/^[0-9-]{5,40}@(c\.us|g\.us|lid)$/;
const limit=z.string().regex(/^([1-9]\d?|100)$/).default('50').transform(Number);
const listInput=z.object({limit,after:z.string().max(300).optional()}).strict();
const messagesInput=z.object({chat:z.string().regex(CHAT),limit,after:z.string().max(300).optional()}).strict();

/** Tipi il cui `text` è ciò che la persona ha scritto. */
const TEXT_KINDS=new Set(['chat','text','interactive_response','interactive_message']);
const BINARY=/^(data:|\/9j\/|iVBOR|UklGR|R0lGOD)|^[A-Za-z0-9+/]{32,}={0,2}$/;
/** Sugli altri tipi il provider può mettere nel testo la miniatura o il file in base64: non esce. */
export function plainText(kind:string,text:unknown):string{
 const value=typeof text==='string'?text:'';
 return TEXT_KINDS.has(kind)||!BINARY.test(value)?value:'';
}

/** Il cursore tiene l'istante al microsecondo (testo di Postgres) e vale solo per la connessione che lo ha ricevuto. */
const cursor=(ctx:N8nContext,position:string,key:string)=>Buffer.from([ctx.connectionId,position,key].join('|')).toString('base64url');
function readCursor(ctx:N8nContext,value:string|undefined,key:z.ZodTypeAny):[string|null,string|null]{
 if(value===undefined)return [null,null];
 const [connection,position,last,...rest]=Buffer.from(value,'base64url').toString().split('|');
 if(rest.length||connection!==ctx.connectionId||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?[+-]\d\d(:\d\d)?$/.test(position??'')||Number.isNaN(Date.parse(position!.slice(0,10)))||!key.safeParse(last).success)
  throw new BadRequestException('n8n_cursor_invalid');
 return [position!,last!];
}

/**
 * La connessione si rilegge nella stessa query: se viene revocata, ruotata o scade dopo il controllo
 * della guardia, non esce nessuna riga. `$1` = id della connessione.
 */
const LIVE=`live AS (SELECT c.archive_id FROM n8n_connections c WHERE c.id=$1 AND c.revoked_at IS NULL
 AND c.expires_at>clock_timestamp() AND c.scopes ? 'n8n.read' AND wa_archive_serves(c.archive_id,c.installation_id))`;

/** Sola lettura dell'archivio della connessione: solo testo, a pagine, ogni lettura nel registro. */
export class N8nReadService {
 constructor(private readonly db:Database){}

 private ownArchive(ctx:N8nContext,archiveId:string){
  if(parse(uuid,archiveId).toLowerCase()!==ctx.archiveId)throw new ForbiddenException('archive_scope_mismatch');
 }

 /** Lettura e registro nella stessa transazione: nessun dato esce senza la sua riga di audit. */
 private page<T>(ctx:N8nContext,action:string,sql:string,params:unknown[],size:number,detail:object,view:(row:any)=>T,key:string){
  return this.db.transaction(async tx=>{
   const found=(await tx.query(sql,[ctx.connectionId,...params,size+1])).rows,rows=found.slice(0,size),last=rows.at(-1);
   await audit(tx,ctx.actor,action,ctx.connectionId,{installationId:ctx.installationId,archiveId:ctx.archiveId,count:rows.length,...detail});
   return {rows:rows.map(view),cursor:found.length>size?cursor(ctx,last.position,last[key]):null};
  });
 }

 async conversations(ctx:N8nContext,archiveId:string,query:unknown){
  this.ownArchive(ctx,archiveId);
  const input=parse(listInput,query),[position,chat]=readCursor(ctx,input.after,z.string().regex(CHAT));
  const {rows,cursor:next}=await this.page(ctx,'n8n.conversations.read',`WITH ${LIVE}, latest AS (
    SELECT DISTINCT ON (m.chat_id) m.archive_id,m.chat_id,m.occurred_at,m.kind,m.direction,m.body->>'text' AS text
    FROM messages m JOIN live ON live.archive_id=m.archive_id
    WHERE m.chat_id ~ '^[0-9-]{5,40}@(c[.]us|g[.]us|lid)$'
    ORDER BY m.chat_id,m.occurred_at DESC,m.id DESC
   ) SELECT l.chat_id,l.occurred_at,l.occurred_at::text AS position,l.kind,l.direction,l.text,
     COALESCE(NULLIF(c.profile->>'name',''),NULLIF(c.profile->>'pushName','')) AS name
   FROM latest l LEFT JOIN wa_contacts c ON c.archive_id=l.archive_id AND c.chat_id=l.chat_id
   WHERE $2::timestamptz IS NULL OR (l.occurred_at,l.chat_id)<($2::timestamptz,$3::text)
   ORDER BY l.occurred_at DESC,l.chat_id DESC LIMIT $4`,[position,chat],input.limit,{},r=>({
    chatId:r.chat_id,name:r.name,kind:r.chat_id.endsWith('@g.us')?'group':'contact',
    lastMessageAt:new Date(r.occurred_at).toISOString(),lastMessageKind:r.kind,lastMessageDirection:r.direction,lastMessageText:plainText(r.kind,r.text)
   }),'chat_id');
  return {conversations:rows,cursor:next};
 }

 async messages(ctx:N8nContext,archiveId:string,query:unknown){
  this.ownArchive(ctx,archiveId);
  const input=parse(messagesInput,query),[position,last]=readCursor(ctx,input.after,uuid);
  // Nel registro l'impronta della chat, non il numero: si può verificare se una conversazione è stata letta.
  const {rows,cursor:next}=await this.page(ctx,'n8n.messages.read',`WITH ${LIVE}
   SELECT m.id,m.chat_id,m.direction,m.kind,m.body->>'text' AS text,m.body->>'senderName' AS sender_name,m.occurred_at,m.occurred_at::text AS position
   FROM messages m JOIN live ON live.archive_id=m.archive_id
   WHERE m.chat_id=$2 AND ($3::timestamptz IS NULL OR (m.occurred_at,m.id)<($3::timestamptz,$4::uuid))
   ORDER BY m.occurred_at DESC,m.id DESC LIMIT $5`,[input.chat,position,last],input.limit,{chatHash:hash(input.chat)},r=>({
    id:r.id,chatId:r.chat_id,direction:r.direction,kind:r.kind,text:plainText(r.kind,r.text),senderName:r.sender_name,occurredAt:new Date(r.occurred_at).toISOString()
   }),'id');
  return {messages:rows,cursor:next};
 }
}
