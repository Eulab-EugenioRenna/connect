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
 /** Connessioni aperte della persona (i suoi numeri), con le app che usano ciascuna. */
 async personal(subject:string){
   return this.db.query(`SELECT s.id,s.installation_id,s.number,s.state,s.link_phone,s.link_code,s.qr,s.created_at,
     COALESCE((SELECT array_agg(a.installation_id::text) FROM wa_session_apps a WHERE a.session_id=s.id),'{}') AS apps
     FROM wa_sessions s WHERE s.owner_subject=$1 AND s.closed_at IS NULL ORDER BY s.created_at`,[subject]);
 }
 /**
  * Dove sta oggi l'app, rispetto a una connessione della persona: libera, su un altro suo numero (si sposta),
  * su un numero interrotto di un'altra persona (si sostituisce) o su un numero attivo di altri (resta lì).
  */
 private async blockers(db:any,installationId:string,sessionId:string|null,subject:string){
   const rows=(await db.query('SELECT s.id,s.owner_subject,s.state FROM wa_sessions s WHERE s.closed_at IS NULL AND s.id IS DISTINCT FROM $2::uuid AND wa_serves(s.id,$1::uuid)',[installationId,sessionId])).rows;
   const blocked=rows.find((o:any)=>!(o.owner_subject===subject||(o.owner_subject&&['failed','disconnected'].includes(o.state))));
   return {rows,blocked};
 }
 /** Mette l'app sulla connessione sessionId della persona, togliendola dall'altra dove stava. Dentro la transazione con il lock. */
 private async assignIn(db:any,sessionId:string,installationId:string,subject:string,quiet=false){
   const {rows,blocked}=await this.blockers(db,installationId,sessionId,subject);
   if(blocked)throw new ConflictException('Questa app usa il WhatsApp attivo di un’altra persona o dell’attività');
   for(const o of rows){await db.query('DELETE FROM wa_session_apps WHERE session_id=$1 AND installation_id=$2',[o.id,installationId]);
     await audit(db,subject,'whatsapp.unshare',o.id,{installationId,movedTo:sessionId,from:o.owner_subject===subject?'own':'other_interrupted'});}
   const added=await db.query('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[sessionId,installationId,subject]);
   if(added.rowCount&&!quiet)await audit(db,subject,'whatsapp.share',sessionId,{installationId});
   return {id:sessionId,installationId,using:true,moved:rows.length>0};
 }
 /** L'app usa una connessione già aperta della persona (anche se oggi è su un altro numero). */
 async assign(sessionId:string,installationId:string,subject:string){
   return this.db.transaction(async db=>{
     await db.query('SELECT pg_advisory_xact_lock(901272)');
     const own=(await db.query('SELECT id FROM wa_sessions WHERE id=$1 AND owner_subject=$2 AND closed_at IS NULL',[sessionId,subject])).rows[0];
     if(!own)throw new NotFoundException('Numero non trovato tra i tuoi');
     return this.assignIn(db,sessionId,installationId,subject);
   });
 }
 /** Un numero nuovo sul profilo della persona, usato dalle app scelte (spostate dagli altri suoi numeri, se c'erano). */
 async startPersonal(installationIds:string[],p:Principal,linkPhone:string|null){
   const subject=p.subject!;
   return this.db.transaction(async db=>{
     await db.query('SELECT pg_advisory_xact_lock(901272)');
     const usable:string[]=[];
     for(const id of installationIds)if(!(await this.blockers(db,id,null,subject)).blocked)usable.push(id);
     if(!usable.length)throw new ConflictException('Le app scelte usano già il WhatsApp attivo di un’altra persona o dell’attività');
     const runner=(await db.query(`SELECT r.id FROM runners r WHERE heartbeat_at>now()-interval '20 seconds'
       AND (SELECT count(*) FROM wa_sessions s WHERE s.runner_id=r.id AND s.closed_at IS NULL)<r.capacity ORDER BY r.id LIMIT 1 FOR UPDATE OF r`)).rows[0];
     if(!runner)throw new ServiceUnavailableException('Nessun runner disponibile');
     const id=randomUUID();
     await db.query("INSERT INTO wa_sessions(id,installation_id,runner_id,state,link_phone,owner_subject) VALUES($1,$2,$3,'queued',$4,$5)",[id,usable[0],runner.id,linkPhone,subject]);
     await audit(db,subject,'whatsapp.connect',id,{installationId:usable[0],method:linkPhone?'link_code':'qr'});
     for(const app of usable)await this.assignIn(db,id,app,subject,app===usable[0]); // la prima è già nel «connect»
     return {id,state:'queued',apps:usable,skipped:installationIds.filter(x=>!usable.includes(x))};
   });
 }
 async start(installationId:string,p:Principal,linkPhone:string|null=null,forcePersonal=false) {
   return this.db.transaction(async db=>{
     await db.query('SELECT pg_advisory_xact_lock(901272)');
     await db.query('SELECT id FROM installations WHERE id=$1 FOR UPDATE',[installationId]);
     const active=(await db.query('SELECT s.id FROM wa_sessions s WHERE s.closed_at IS NULL AND wa_serves(s.id,$1::uuid)',[installationId])).rows[0];if(active)throw new ConflictException('Connessione già presente');
     // La connessione è della persona: se ne ha già una aperta, questa app la usa invece di collegarne un'altra.
     // Con più numeri l'app deve dire quale (useConnection): li elenca GET …/whatsapp/my-connections.
     const personal=!!p.subject&&(forcePersonal||!p.admin&&!p.technician); // anche quando chiama il server dell’app per conto della persona
     if(personal){
       const mine=(await db.query('SELECT id,state FROM wa_sessions WHERE owner_subject=$1 AND closed_at IS NULL ORDER BY created_at FOR UPDATE',[p.subject])).rows;
       if(mine.length>1)throw new ConflictException('Hai più numeri WhatsApp: scegli quale usare in questa app');
       if(mine[0]){await db.query('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[mine[0].id,installationId,p.subject]);
        await audit(db,p.subject!,'whatsapp.share',mine[0].id,{installationId});return {id:mine[0].id,state:mine[0].state,shared:true};}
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
