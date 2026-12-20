import type {Database} from './database.js';

/**
 * Pulizia dei registri tecnici (richiesta di Eugenio, 20/12/2026: «non possiamo riempire il db di log»).
 * Un errore resta solo finché serve: quando la stessa destinazione torna a funzionare, gli errori
 * precedenti sono spazzatura e si cancellano. I riusciti e i vecchi spariscono dopo pochi giorni.
 * Non tocca l'archivio delle conversazioni (messages), che è un dato del cliente.
 */
export const retention={deliveredDays:7,eventDays:14,errorDays:30};

export async function pruneLogs(db:Database){
 return db.transaction(async tx=>{
  // Un solo runner alla volta.
  if(!(await tx.query('SELECT pg_try_advisory_xact_lock(901273) AS ok')).rows[0].ok)return null;
  const n=async(sql:string,args:unknown[]=[])=>(await tx.query(sql,args)).rowCount||0;
  const out={deliveriesRecovered:0,deliveriesOld:0,outboxRecovered:0,outboxOld:0,events:0};
  // Webhook: la destinazione ha ricevuto un evento dopo l'errore → l'errore non serve più.
  out.deliveriesRecovered=await n(`DELETE FROM deliveries d USING events e WHERE e.id=d.event_id AND d.state IN ('failed','cancelled')
    AND EXISTS (SELECT 1 FROM deliveries ok JOIN events oe ON oe.id=ok.event_id WHERE ok.endpoint_id=d.endpoint_id AND ok.state='delivered' AND oe.created_at>e.created_at)`);
  out.deliveriesOld=await n(`DELETE FROM deliveries d USING events e WHERE e.id=d.event_id AND (
    (d.state='delivered' AND e.created_at<now()-make_interval(days=>$1)) OR (d.state IN ('failed','cancelled') AND e.created_at<now()-make_interval(days=>$2)))`,[retention.deliveredDays,retention.errorDays]);
  // Invii WhatsApp: lo stesso numero ha inviato con successo dopo l'errore → l'errore non serve più.
  out.outboxRecovered=await n(`DELETE FROM outbox o WHERE o.state IN ('failed','uncertain','cancelled')
    AND EXISTS (SELECT 1 FROM outbox ok WHERE ok.session_id=o.session_id AND ok.state='sent' AND ok.created_at>o.created_at)`);
  out.outboxOld=await n(`DELETE FROM outbox WHERE (state IN ('failed','uncertain','cancelled') AND created_at<now()-make_interval(days=>$1))
    OR (state='sent' AND created_at<now()-make_interval(days=>$2))`,[retention.errorDays,retention.eventDays]);
  // Eventi già consegnati (o senza destinatari) più vecchi di 14 giorni: contengono anche gli allegati, pesano.
  await tx.query(`DELETE FROM deliveries d USING events e WHERE e.id=d.event_id AND e.created_at<now()-make_interval(days=>$1) AND d.state IN ('delivered','failed','cancelled')`,[retention.eventDays]);
  out.events=await n(`DELETE FROM events e WHERE e.created_at<now()-make_interval(days=>$1) AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id=e.id)`,[retention.eventDays]);
  return out;
 });
}
