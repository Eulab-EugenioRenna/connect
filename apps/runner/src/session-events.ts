import {randomUUID} from 'node:crypto';

/**
 * Evento webhook `session.state`: lo stato della sessione WhatsApp, oltre che via WebSocket.
 * - `connected`: sessione collegata (archivio noto);
 * - `qr`: in attesa di abbinamento (il QR in sé non viene mai inviato nell'evento);
 * - `disconnected`: collegamento perso o fallito, la sessione resta aperta e può ripartire;
 * - `closed`: sessione chiusa in modo esplicito (credenziali rimosse, `closed_at` valorizzato).
 * Il payload non contiene il numero: solo gli identificativi già presenti negli altri eventi.
 */
export type SessionState='connected'|'qr'|'disconnected'|'closed';
export const SESSION_EVENT='session.state';

/** Solo ciò che serve: una transazione `pg` o PGlite. */
export interface Tx{query(sql:string,params?:unknown[]):Promise<{rows:any[]}>}

/**
 * Scrive l'evento nella stessa transazione del cambio di stato (da chiamare dopo l'UPDATE di `wa_sessions`)
 * e lo accoda agli endpoint webhook con le stesse regole degli altri eventi. Restituisce false se l'ultimo
 * `session.state` della sessione è già `state` (nessun duplicato, ad es. QR che ruota).
 */
export async function emitSessionState(tx:Tx,sessionId:string,state:SessionState,observedAt:Date=new Date()):Promise<boolean>{
 // Il blocco sulla riga serializza i cambi di stato della stessa sessione: il controllo dei duplicati è affidabile.
 const session=(await tx.query('SELECT id,installation_id,archive_id FROM wa_sessions WHERE id=$1 FOR UPDATE',[sessionId])).rows[0];
 if(!session)return false;
 const last=(await tx.query("SELECT payload->>'state' AS state FROM events WHERE session_id=$1 AND kind=$2 ORDER BY created_at DESC,id DESC LIMIT 1",[sessionId,SESSION_EVENT])).rows[0];
 if(last?.state===state)return false;
 const id=randomUUID(),payload={sessionId,archiveId:session.archive_id??null,state,observedAt:observedAt.toISOString()};
 // clock_timestamp(): più cambi nella stessa transazione restano ordinati.
 await tx.query('INSERT INTO events(id,installation_id,session_id,kind,payload,created_at) VALUES($1,$2,$3,$4,$5,clock_timestamp())',[id,session.installation_id,sessionId,SESSION_EVENT,JSON.stringify(payload)]);
 await tx.query("INSERT INTO deliveries(id,event_id,endpoint_id) SELECT gen_random_uuid(),$1,id FROM webhook_endpoints WHERE wa_serves($2::uuid,installation_id) AND enabled=true AND billing_source_id IS NULL",[id,sessionId]);
 return true;
}
