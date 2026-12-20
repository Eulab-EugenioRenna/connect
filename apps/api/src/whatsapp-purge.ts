import type {PoolClient} from 'pg';
// Run only after every session in this archive has been closed by its owning runner.
export async function purgeWhatsApp(tx:PoolClient,installationId:string,archiveId:string|null,sessionId?:string){
 const ids=(await tx.query('SELECT id,closed_at FROM wa_sessions WHERE installation_id=$1 AND (($2::uuid IS NOT NULL AND archive_id=$2) OR ($2::uuid IS NULL AND id=$3)) FOR UPDATE',[installationId,archiveId,sessionId||null])).rows;
 if(ids.some(s=>!s.closed_at))return false;
 const keys=ids.map(s=>s.id);
 await tx.query('DELETE FROM deliveries WHERE event_id IN (SELECT id FROM events WHERE session_id=ANY($1::uuid[]))',[keys]);
 for(const table of ['events','outbox','messages'])await tx.query(`DELETE FROM ${table} WHERE session_id=ANY($1::uuid[])`,[keys]);
 await tx.query('DELETE FROM wa_sessions WHERE id=ANY($1::uuid[])',[keys]);
 if(archiveId)await tx.query('DELETE FROM wa_archives WHERE id=$1 AND installation_id=$2',[archiveId,installationId]);
 return true;
}

/**
 * Deleting a licence: every WhatsApp connection of it is asked to disconnect and,
 * once closed by its runner, removed with its archives (messages, outbox, events).
 * false: a number is still connected; the request stays and the runner completes it.
 */
export async function purgeInstallationWhatsApp(tx:PoolClient,installationId:string){
 // Le connessioni delle persone sono del loro account: l'app smette di usarle. Se l'archivio stava appoggiato
 // su questa installazione, passa a un'altra app che la persona usa; se non ne resta nessuna, si chiude come prima.
 await tx.query('DELETE FROM wa_session_apps WHERE installation_id=$1',[installationId]);
 for(const s of (await tx.query('SELECT id,archive_id,number FROM wa_sessions WHERE installation_id=$1 AND owner_subject IS NOT NULL AND closed_at IS NULL FOR UPDATE',[installationId])).rows){
  const next=(await tx.query('SELECT x.installation_id FROM wa_session_apps x WHERE x.session_id=$1 AND NOT EXISTS(SELECT 1 FROM wa_archives a WHERE a.installation_id=x.installation_id AND a.number=$2 AND a.id IS DISTINCT FROM $3) ORDER BY x.added_at LIMIT 1',[s.id,s.number||'',s.archive_id])).rows[0];
  if(!next)continue;
  if(s.archive_id){
   await tx.query('UPDATE wa_archives SET installation_id=$2 WHERE id=$1',[s.archive_id,next.installation_id]);
   // Anche le connessioni chiuse dello stesso numero seguono l'archivio.
   await tx.query('UPDATE wa_sessions SET installation_id=$2 WHERE archive_id=$1',[s.archive_id,next.installation_id]);
  }else await tx.query('UPDATE wa_sessions SET installation_id=$2 WHERE id=$1',[s.id,next.installation_id]);
  // Quello che l'app tolta aveva su queste connessioni: gli eventi restano allo storico, i suoi invii e operazioni se ne vanno con lei.
  const moved=(await tx.query('SELECT id FROM wa_sessions WHERE installation_id=$1 AND (id=$2 OR archive_id=$3)',[next.installation_id,s.id,s.archive_id])).rows.map((r:any)=>r.id);
  await tx.query('UPDATE events SET installation_id=$2 WHERE installation_id=$1 AND session_id=ANY($3::uuid[])',[installationId,next.installation_id,moved]);
  await tx.query('DELETE FROM outbox WHERE installation_id=$1 AND session_id=ANY($2::uuid[])',[installationId,moved]);
  await tx.query('DELETE FROM wa_operations WHERE installation_id=$1 AND session_id=ANY($2::uuid[])',[installationId,moved]);
 }
 await tx.query("UPDATE wa_sessions SET delete_requested=true,state=CASE WHEN closed_at IS NULL THEN 'disconnecting' ELSE state END,qr=null WHERE installation_id=$1",[installationId]);
 for(const a of (await tx.query('SELECT id FROM wa_archives WHERE installation_id=$1',[installationId])).rows)await purgeWhatsApp(tx,installationId,a.id);
 for(const s of (await tx.query('SELECT id FROM wa_sessions WHERE installation_id=$1 AND archive_id IS NULL',[installationId])).rows)await purgeWhatsApp(tx,installationId,null,s.id);
 const left=(await tx.query('SELECT (SELECT count(*) FROM wa_sessions WHERE installation_id=$1)+(SELECT count(*) FROM wa_archives WHERE installation_id=$1) AS n',[installationId])).rows[0];
 return Number(left?.n??0)===0;
}
