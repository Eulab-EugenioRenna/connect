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
 * `true` = il messaggio porta un codice di verifica creato su questo numero: non va in archivio, eventi, webhook né bot.
 * Si guarda solo un messaggio di testo diretto e in entrata; di un messaggio che combacia si tengono solo numero e nome profilo.
 */
export async function receiveInboundCode(db: Database, session: { id: string }, m: any, lidPhone?: LidPhone): Promise<boolean> {
  if (m.fromMe !== false || !['chat', 'text', undefined].includes(m.type) || typeof m.body !== 'string' || m.body.length > 1000 || m.isGroupMsg) return false;
  const from = wid(m.from);
  if (!from.endsWith('@c.us') && !from.endsWith('@lid')) return false;
  if (wid(m.chatId).endsWith('@g.us')) return false;
  const code = m.body.match(IN_TEXT)?.[0];
  if (!code) return false;
  return db.transaction(async tx => {
    const row = (await tx.query(
      `SELECT v.id,v.state,v.expires_at,COALESCE(s.enabled,false) AS enabled FROM inbound_verifications v
       LEFT JOIN inbound_verification_settings s ON s.installation_id=v.installation_id AND s.session_id=v.session_id
       WHERE v.code_hash=$1 AND v.session_id=$2 FOR UPDATE OF v`, [inboundCodeHash(code), session.id])).rows[0];
    if (!row) return false;
    // Vale il primo messaggio: un secondo mittente con lo stesso codice non cambia l'esito.
    if (row.state === 'pending' && row.enabled && new Date(row.expires_at) > new Date()) {
      const phone = senderPhone(m) ?? await phoneFromLid(m, lidPhone), name = senderName(m);
      await tx.query('UPDATE inbound_verifications SET state=$2,phone_cipher=$3,name_cipher=$4,received_at=now() WHERE id=$1',
        [row.id, phone ? 'received' : 'number_hidden', phone ? seal(phone) : null, name ? seal(name) : null]);
    }
    return true;
  });
}
