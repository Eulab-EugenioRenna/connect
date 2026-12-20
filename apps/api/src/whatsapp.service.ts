import { Injectable, OnModuleDestroy, ConflictException, NotFoundException, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Database, audit } from './database.js';
import { redisOptions } from './config.js';
import { Principal } from './auth.js';
import { hash,seal } from './security.js';
@Injectable()
export class WhatsAppService implements OnModuleDestroy {
 private readonly queues=new Map<string,Queue>();
 constructor(private readonly db:Database) {}
 queue(runner:string) {let q=this.queues.get(runner);if(!q){q=new Queue(`wa-${runner}`,{connection:redisOptions()});this.queues.set(runner,q);}return q;}
 /** linkPhone: digits of the number to link with a code instead of the QR. */
 async start(installationId:string,p:Principal,linkPhone:string|null=null,forcePersonal=false) {
   return this.db.transaction(async db=>{
     await db.query('SELECT pg_advisory_xact_lock(901272)');
     await db.query('SELECT id FROM installations WHERE id=$1 FOR UPDATE',[installationId]);
     const active=(await db.query('SELECT s.id FROM wa_sessions s WHERE s.closed_at IS NULL AND wa_serves(s.id,$1::uuid)',[installationId])).rows[0];if(active)throw new ConflictException('Connessione già presente');
     // La connessione è della persona: se ne ha già una aperta, questa app la usa invece di collegarne un'altra.
     const personal=!!p.subject&&(forcePersonal||!p.admin&&!p.technician); // anche quando chiama il server dell’app per conto della persona
     if(personal){
       const mine=(await db.query('SELECT id,state FROM wa_sessions WHERE owner_subject=$1 AND closed_at IS NULL FOR UPDATE',[p.subject])).rows[0];
       if(mine){await db.query('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[mine.id,installationId,p.subject]);
        await audit(db,p.subject!,'whatsapp.share',mine.id,{installationId});return {id:mine.id,state:mine.state,shared:true};}
     }
     // Lock the selected runner to serialize capacity reservations from all API replicas.
     const runner=(await db.query(`SELECT r.id FROM runners r WHERE heartbeat_at>now()-interval '20 seconds'
       AND (SELECT count(*) FROM wa_sessions s WHERE s.runner_id=r.id AND s.closed_at IS NULL)<r.capacity ORDER BY r.id LIMIT 1 FOR UPDATE OF r`)).rows[0];
     if(!runner)throw new ServiceUnavailableException('Nessun runner disponibile');
     const id=randomUUID();await db.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state,link_phone,owner_subject) VALUES($1,$2,$3,'queued',$4,$5)",[id,installationId,runner.id,linkPhone,personal?p.subject:null]);
     if(personal)await db.query('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3)',[id,installationId,p.subject]);
     await audit(db,p.subject!,'whatsapp.connect',id,{installationId,method:linkPhone?'link_code':'qr'});return {id,state:'queued'};
   });
 }
 async session(installationId:string,sessionId:string) {
   const [s]=await this.db.query('SELECT * FROM wa_sessions WHERE id=$2 AND wa_serves(id,$1::uuid)',[installationId,sessionId]);if(!s)throw new NotFoundException();return s;
 }
 async disconnect(installationId:string,id:string,p:Principal) {
   const current=await this.session(installationId,id);
   // La connessione di una persona è del suo account: un'app può solo smettere di usarla. Si scollega dal profilo.
   if(current.owner_subject)return this.unshare(id,installationId,p);
   return this.close(id,p);
 }
 /** Chiude davvero la connessione (numero scollegato dal telefono per tutte le app). */
 async close(id:string,p:Principal){
   return this.db.transaction(async db=>{const result=await db.query("UPDATE wa_sessions SET state='disconnecting',qr=null WHERE id=$1 AND closed_at IS NULL RETURNING id",[id]);if(!result.rowCount)throw new ConflictException('Sessione già chiusa');await audit(db,p.subject!,'whatsapp.disconnect.request',id);return {id,state:'disconnecting'};});
 }
 async enqueue(installationId:string,sessionId:string,payload:unknown,idempotencyKey:string,p:Principal) {
   const [installation]=await this.db.query('SELECT enabled FROM installations WHERE id=$1',[installationId]);if(!installation?.enabled)throw new ConflictException('Installazione revocata');
   const s=await this.session(installationId,sessionId);if(s.delete_requested||s.state!=='connected')throw new ConflictException('Sessione non connessa');
   const digest=hash(JSON.stringify(payload)),id=randomUUID();
   return this.db.transaction(async db=>{
     const inserted=await db.query('INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(installation_id,idempotency_key) DO NOTHING RETURNING id',[id,installationId,sessionId,idempotencyKey,digest,JSON.stringify(payload),p.subject,seal(p.accessToken!)]);
     if(!inserted.rowCount){const old=(await db.query('SELECT id,state,request_hash,session_id FROM outbox WHERE installation_id=$1 AND idempotency_key=$2',[installationId,idempotencyKey])).rows[0];if(old.request_hash!==digest||old.session_id!==sessionId)throw new ConflictException('Chiave di idempotenza già usata con altra richiesta');return {id:old.id,state:old.state};}
     await audit(db,p.subject!,'whatsapp.send.queued',id,{sessionId,kind:(payload as any).kind,technicalAdmin:p.admin});return {id,state:'queued'};
   });
 }
 async unshare(sessionId:string,installationId:string,p:Principal){
   return this.db.transaction(async db=>{const r=await db.query('DELETE FROM wa_session_apps WHERE session_id=$1 AND installation_id=$2',[sessionId,installationId]);if(!r.rowCount)throw new NotFoundException();
    await audit(db,p.subject!,'whatsapp.unshare',sessionId,{installationId});return {id:sessionId,state:'removed_from_app'};});
 }
 async onModuleDestroy(){await Promise.all([...this.queues.values()].map(q=>q.close()));}
}
