import { createHmac, randomInt } from 'node:crypto';
import { required } from '../config.js';
import { seal } from '../security.js';
import type { Database } from '../database.js';

/**
 * Verifica in entrata (EUL-2478), lato ricezione: la usa il runner su ogni messaggio, senza dipendenze Nest.
 * Il codice lo genera solo Connect: un'app non può scegliere parole comuni per scoprire chi scrive altro.
 */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // senza 0/O, 1/I/L
const PREFIX = 'EULAB-', LENGTH = 8;
const IN_TEXT = new RegExp(`(?<![A-Z0-9])${PREFIX}[${ALPHABET}]{${LENGTH}}(?![A-Z0-9])`, 'i');

export const newInboundCode = () => PREFIX + Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const isInboundCode = (value: string) => value.length === PREFIX.length + LENGTH && IN_TEXT.test(value);
export const inboundCodeHash = (code: string) =>
  createHmac('sha256', Buffer.from(required('DATA_ENCRYPTION_KEY'), 'hex')).update(`eulab-connect:inbound-code:${code.toUpperCase()}`).digest('hex');

const wid = (v: any): string => typeof v === 'string' ? v : typeof v?._serialized === 'string' ? v._serialized : v?.user && v?.server ? `${v.user}@${v.server}` : '';
const phoneOf = (v: unknown) => { const m = wid(v).match(/^([1-9]\d{6,14})(?::\d+)?@c\.us$/); return m ? '+' + m[1] : null; };

/**
 * Il numero di chi ha scritto, solo se è WhatsApp a darlo. Con l'identificativo nascosto (`@lid`) le cifre non sono un numero:
 * vale soltanto il numero che WhatsApp allega al contatto del mittente, e se non c'è si risponde `null`.
 */
export function senderPhone(m: any): string | null {
  const from = wid(m.from);
  if (from.endsWith('@c.us')) return phoneOf(from);
  return phoneOf(m.sender?.phoneNumber) ?? phoneOf(m.sender?.id);
}

/** Il nome del profilo WhatsApp lo scrive la persona: è testo libero, mai un numero né una prova di identità. */
export function senderName(m: any): string | null {
  const name = m.sender?.pushname;
  if (typeof name !== 'string') return null;
  return Array.from(name.replace(/\p{Cc}+/gu, ' ').trim()).slice(0, 200).join('') || null;
}

/** La corrispondenza LID → numero che WhatsApp Web conosce già (runner): risponde un `…@c.us` o niente. */
export type LidPhone = (lid: string) => Promise<string | null>;
export const LID_LOOKUP_TIMEOUT_MS = 5000;

async function phoneFromLid(m: any, lidPhone?: LidPhone): Promise<string | null> {
  const from = wid(m.from);
  if (!lidPhone || !from.endsWith('@lid')) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return phoneOf(await Promise.race([lidPhone(from), new Promise<null>(done => { timer = setTimeout(done, LID_LOOKUP_TIMEOUT_MS, null); })]));
  } catch {
    // Niente dettagli dell'errore: potrebbero contenere l'identificativo del mittente.
    console.warn(JSON.stringify({ component: 'inbound-verification', level: 'warn', message: 'lid_lookup_failed' }));
    return null;
  } finally { clearTimeout(timer); }
}

/**
 * La sessione è di un numero usato per la verifica, anche se ora è spenta o spostata: lì la forma del codice non si
 * archivia mai. Il segno è sul numero (`inbound_verification_numbers`), perché ricollegando nasce una sessione nuova.
 */
async function verificationNumber(db: Database, sessionId: string) {
  return (await db.query(
    `SELECT 1 FROM wa_sessions w WHERE w.id=$1 AND (EXISTS(SELECT 1 FROM inbound_verification_numbers n WHERE n.number=w.number)
       OR EXISTS(SELECT 1 FROM inbound_verification_settings s WHERE s.session_id=w.id))`, [sessionId])).length > 0;
}

/** Testo o didascalia con la forma del codice, qualunque sia il tipo o la lunghezza del messaggio. */
export const hasInboundCode = (...values: unknown[]) => values.some(v => typeof v === 'string' && IN_TEXT.test(v));

/** Segna come usato per la verifica il numero della sessione (se già noto): da chiamare accendendo e creando un codice. */
export const markVerificationNumber = (tx: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, sessionId: string) =>
  tx.query('INSERT INTO inbound_verification_numbers(number) SELECT number FROM wa_sessions WHERE id=$1 AND number IS NOT NULL ON CONFLICT DO NOTHING', [sessionId]);

/** La risposta che cita un messaggio col codice si archivia senza la citazione, sui numeri della verifica. */
export async function hideQuotedCode(db: Database, session: { id: string }, quoted: string) {
  return hasInboundCode(quoted) && await verificationNumber(db, session.id);
}

/**
 * `true` = il messaggio non va in archivio, eventi, webhook né bot: porta un codice creato su questo numero, oppure è in
 * entrata su un numero usato per la verifica e ha la forma del codice (la riga del codice dura circa un'ora, la cronologia
 * del telefono si rilegge anche dopo). Il numero si raccoglie solo da un testo diretto, di cui restano numero e nome profilo.
 */
export async function receiveInboundCode(db: Database, session: { id: string }, m: any, lidPhone?: LidPhone): Promise<boolean> {
  if (m.fromMe === true || !hasInboundCode(m.body, m.caption)) return false;
  const row = await matchingCode(db, session, m);
  if (!row) return verificationNumber(db, session.id);
  // Vale il primo messaggio: lo si prenota con un solo UPDATE, così un secondo mittente non lo supera mentre si cerca il numero.
  const [claimed] = await db.query(
    `UPDATE inbound_verifications v SET received_at=now() WHERE id=$1 AND state='pending' AND received_at IS NULL AND expires_at>now()
       AND EXISTS(SELECT 1 FROM inbound_verification_settings s WHERE s.installation_id=v.installation_id AND s.session_id=v.session_id AND s.enabled)
     RETURNING id`, [row.id]);
  if (claimed) {
    // La ricerca del numero (fino a 5 s) sta fuori da ogni transazione: non tiene né la riga né una connessione.
    const phone = senderPhone(m) ?? await phoneFromLid(m, lidPhone), name = senderName(m);
    // Nel frattempo il codice può essere scaduto o annullato: allora non si scrive niente.
    await db.query(
      `UPDATE inbound_verifications SET state=$2,phone_cipher=$3,name_cipher=$4 WHERE id=$1 AND state='pending' AND expires_at>now()`,
      [claimed.id, phone ? 'received' : 'number_hidden', phone ? seal(phone) : null, name ? seal(name) : null]);
  }
  return true;
}

/** La riga del codice, se il messaggio è un testo diretto verso il numero per cui è stato creato. */
async function matchingCode(db: Database, session: { id: string }, m: any): Promise<{ id: string } | undefined> {
  if (m.fromMe !== false || !['chat', 'text', undefined].includes(m.type) || typeof m.body !== 'string' || m.body.length > 1000 || m.isGroupMsg) return;
  const from = wid(m.from);
  if (!from.endsWith('@c.us') && !from.endsWith('@lid')) return;
  if (wid(m.chatId).endsWith('@g.us')) return;
  const code = m.body.match(IN_TEXT)?.[0];
  if (!code) return;
  return (await db.query('SELECT id FROM inbound_verifications WHERE code_hash=$1 AND session_id=$2', [inboundCodeHash(code), session.id]))[0];
}
