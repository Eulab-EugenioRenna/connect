import {ConflictException,ForbiddenException,HttpException,HttpStatus,NotFoundException} from '@nestjs/common';
import type {ModuleRef} from '@nestjs/core';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {requestHash} from '../automation-contract.js';
import {AutomationService,n8nSendDenial,outboxView,withdrawalView} from '../automation.service.js';
import {Database,audit} from '../database.js';
import {N8nConnectionService,type N8nContext} from './connection.service.js';

type TextCommand={sessionId?:string;payload:{kind:'text';to:string;text:string}};
const receiptSql=`SELECT c.outbox_id,c.request_hash,COALESCE(to_jsonb(o),c.final_receipt) AS receipt
 FROM n8n_message_commands c LEFT JOIN outbox o ON o.id=c.outbox_id
 WHERE c.connection_id=$1 AND c.command_key=$2`;

// The actions controller lives in N8nModule; share AppModule's database pool.
export class N8nActionsService {
 constructor(private readonly ref:ModuleRef){}
 private get db(){return this.ref.get(Database,{strict:false});}

 async sessions(context:N8nContext){
  const rows=await this.db.query<{id:string;number:string|null;state:string}>(`SELECT s.id,s.number,s.state
   FROM wa_sessions s
   WHERE s.archive_id=$1 AND wa_serves(s.id,$2::uuid) AND s.closed_at IS NULL AND NOT s.delete_requested
   ORDER BY s.created_at DESC,s.id`,[context.archiveId,context.installationId]);
  return {sessions:rows.map(row=>({id:row.id,label:null,number:row.number,state:row.state}))};
 }

 async recipients(context:N8nContext,search:string|null){
  // Same scope as sessions: only the connection's archive, and only while it serves this installation.
  const rows=await this.db.query<{id:string;name:string|null;is_group:boolean}>(`WITH known AS (
    SELECT chat_id,max(occurred_at) AS last_at FROM messages WHERE archive_id=$1 GROUP BY chat_id
    UNION ALL SELECT chat_id,NULL FROM wa_contacts WHERE archive_id=$1
   ), chats AS (SELECT chat_id,max(last_at) AS last_at FROM known WHERE chat_id ~ '^[0-9]{5,20}@(c[.]us|g[.]us|lid)$' GROUP BY chat_id),
   named AS (SELECT k.chat_id AS id,k.last_at,k.chat_id LIKE '%@g.us' AS is_group,
    COALESCE(NULLIF(c.profile->>'name',''),NULLIF(c.profile->>'pushName','')) AS name
    FROM chats k LEFT JOIN wa_contacts c ON c.archive_id=$1 AND c.chat_id=k.chat_id)
   SELECT id,name,is_group FROM named
   WHERE wa_archive_serves($1::uuid,$2::uuid) AND ($3::text IS NULL OR strpos(lower(COALESCE(name,'')||' '||id),lower($3))>0)
   ORDER BY is_group DESC,name IS NULL,lower(name),last_at DESC NULLS LAST,id LIMIT 200`,[context.archiveId,context.installationId,search]);
  return {recipients:rows.map(row=>({id:row.id,name:row.name,kind:row.is_group?'group':'contact'}))};
 }

 verify(connection:unknown,permission:string){
  // Reuse the delegation policy via the connection service. No caller-supplied identity.
  return this.ref.get(N8nConnectionService,{strict:false}).evaluate(connection,[permission]);
 }

 private async lockConnection(tx:PoolClient,context:N8nContext,authenticated:unknown){
  const revision=(authenticated as {revision?:number}|undefined)?.revision;
  const connection=(await tx.query('SELECT * FROM n8n_connections WHERE id=$1 FOR UPDATE',[context.connectionId])).rows[0];
  const denial=n8nSendDenial(connection,context.installationId,context.actor,revision);
  if(denial)throw new ForbiddenException(denial);
  return connection;
 }

 async send(context:N8nContext,authenticated:unknown,key:string,input:TextCommand){
  // Hash the requested mode, not the resolved session: replays do not reselect after reconnect.
  const digest=requestHash(input);
  return this.db.transaction(async tx=>{
   // Serializes sends for this connection, including the daily quota and idempotency check.
   const connection=await this.lockConnection(tx,context,authenticated);
   const old=(await tx.query(receiptSql,[context.connectionId,key])).rows[0];
   if(old){
    if(old.request_hash!==digest)throw new ConflictException('idempotency_conflict');
    return outboxView(old.receipt);
   }
   const automation=this.ref.get(AutomationService,{strict:false});
   const rights=await automation.currentN8n(connection,tx);
   if(!rights.allowed)throw new ForbiddenException(rights.reason);
   const {count}=(await tx.query(`SELECT count(*)::int AS count FROM n8n_message_commands
    WHERE connection_id=$1 AND created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,[context.connectionId])).rows[0];
   if(count>=connection.daily_send_limit)throw new HttpException({statusCode:429,message:'n8n_daily_send_limit_reached'},HttpStatus.TOO_MANY_REQUESTS);
   const session=(await tx.query(`SELECT s.id FROM wa_sessions s WHERE s.archive_id=$1 AND wa_serves(s.id,$2::uuid)
    AND ($3::uuid IS NULL OR s.id=$3) AND s.state='connected' AND s.closed_at IS NULL AND NOT s.delete_requested
    ORDER BY s.created_at DESC,s.id LIMIT 1`,[connection.archive_id,connection.installation_id,input.sessionId??null])).rows[0];
   if(!session)throw new ConflictException(input.sessionId?'session_scope_mismatch':'no_connected_session');
   const id=randomUUID();
   // Namespace the installation-wide outbox key; the public key belongs only to this connection.
   const row=(await tx.query(`INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,n8n_connection_id,n8n_connection_revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,'',$8,$9) RETURNING *`,[id,connection.installation_id,session.id,`n8n:${context.connectionId}:${key}`,digest,JSON.stringify(input.payload),connection.actor,context.connectionId,connection.revision])).rows[0];
   await tx.query('INSERT INTO n8n_message_commands(connection_id,command_key,outbox_id,request_hash,created_at) VALUES($1,$2,$3,$4,$5)',[context.connectionId,key,id,digest,row.created_at]);
   await audit(tx,connection.actor,'n8n.message.queued',id,{connectionId:context.connectionId,installationId:connection.installation_id,sessionId:session.id});
   return outboxView(row);
  });
 }

 async message(context:N8nContext,key:string){
  const [command]=await this.db.query(receiptSql,[context.connectionId,key]);
  if(!command)throw new NotFoundException('n8n_message_not_found');
  return outboxView(command.receipt);
 }

 async withdraw(context:N8nContext,authenticated:unknown,key:string){
  return this.db.transaction(async tx=>{
   const connection=await this.lockConnection(tx,context,authenticated);
   const command=(await tx.query(receiptSql,[context.connectionId,key])).rows[0];
   if(!command)throw new NotFoundException('n8n_message_not_found');
   const [row]=(await tx.query("UPDATE outbox SET state='cancelled',error='command_withdrawn' WHERE id=$1 AND state='queued' RETURNING *",[command.outbox_id])).rows;
   if(row){
    await audit(tx,connection.actor,'n8n.message.withdraw',row.id,{connectionId:context.connectionId,installationId:connection.installation_id,sessionId:row.session_id});
    return withdrawalView(row);
   }
   // Don't lock a sending row: its completion may fan out to webhooks that lock this connection.
   return withdrawalView((await tx.query(receiptSql,[context.connectionId,key])).rows[0].receipt);
  });
 }
}
