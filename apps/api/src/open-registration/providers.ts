import { randomUUID } from 'node:crypto';
import { Database } from '../database.js';
import { hash } from '../security.js';
import { whatsappRecipient } from '../validation.js';
import type { PhoneVerifier } from './verifier.js';

/**
 * Provider reali del codice (EUL-2215). Entrambi nascono spenti: `createPhoneVerifier` li crea solo con il provider
 * scelto E con OPEN_REGISTRATION_ALLOW_REAL_SEND=yes (l'ok di Eugenio alla spesa/uso). Nei test si usano finti.
 */
const CODE_PREFIX = 'EULAB · il tuo codice di verifica è ';
export const CODE_TEXT = (code: string) => `${CODE_PREFIX}${code}\nVale 10 minuti. Non condividerlo con nessuno.`;
export const SYSTEM_PURPOSE = 'open_registration_code';
const REMOVED = '[codice rimosso]';
const NUMBER_REMOVED = '[numero rimosso]';
/** Il messaggio è un nostro codice di verifica? Il runner non lo archivia né lo gira ai webhook (porterebbe numero e codice). */
export const isRegistrationCodeText = (text: unknown) => typeof text === 'string' && text.startsWith(CODE_PREFIX);

/** Codici rimasti in coda oltre un'ora (mai partiti, runner fermo): numero e testo sostituiti. Su `send` e su `verify`. */
export const scrubStaleRegistrationCodes = (db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, at: Date = new Date()) => db.query(
  `UPDATE outbox SET payload=jsonb_build_object('kind','text','to',$3::text,'text',$1::text) WHERE system_purpose=$2 AND created_at < $4::timestamptz - interval '1 hour' AND (payload->>'text' IS DISTINCT FROM $1::text OR payload->>'to' IS DISTINCT FROM $3::text)`, [REMOVED, SYSTEM_PURPOSE, NUMBER_REMOVED, at]);

/**
 * WhatsApp dalla sessione Connect già collegata (nessun costo per messaggio). Il codice entra nella coda `outbox`
 * come invio di sistema: il runner lo autorizza solo se la registrazione aperta dell'app è accesa e il codice non è scaduto,
 * lo spedisce con le stesse regole di verifica e ripetizione degli altri messaggi. Appena inviato (o non più in coda) il runner sostituisce numero e testo; per i rimasti in coda, dopo un'ora.
 */
export class WhatsAppVerifier implements PhoneVerifier {
  constructor(private readonly db: Database, private readonly sessionId: string) {}
  async send(e164: string, code: string, ctx: { appId: string }) {
    await scrubStaleRegistrationCodes(this.db);
    const [session] = await this.db.query(
      `SELECT s.id,s.installation_id FROM wa_sessions s JOIN installations i ON i.id=s.installation_id WHERE s.id=$1 AND s.state='connected' AND s.closed_at IS NULL AND NOT s.delete_requested AND i.enabled`, [this.sessionId]);
    if (!session) throw new Error('Sessione WhatsApp di Connect non collegata');
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO outbox(id,installation_id,session_id,idempotency_key,request_hash,payload,actor,authorization_cipher,system_purpose) VALUES($1,$2,$3,$4,$5,$6,$7,'',$8)`,
      [id, session.installation_id, session.id, `open-registration:${id}`, hash(id), JSON.stringify({ kind: 'text', to: whatsappRecipient(e164), text: CODE_TEXT(code) }), `open-registration:${ctx.appId}`, SYSTEM_PURPOSE]);
    return { channel: 'whatsapp' as const, costCents: 0 };
  }
}

export interface SmsConfig { url: string; token: string; costCents: number; fetch?: typeof fetch }

/**
 * SMS tramite un gateway HTTP a scelta (POST JSON `{to,text,reference}` con `Authorization: Bearer`). Il fornitore non è
 * scelto: finché Eugenio non approva preventivo e iscrizione l'ambiente resta senza URL e questo provider non esiste.
 */
export class SmsVerifier implements PhoneVerifier {
  private readonly call: typeof fetch;
  constructor(private readonly config: SmsConfig) { this.call = config.fetch ?? fetch; }
  async send(e164: string, code: string, _ctx: { appId: string }) {
    const response = await this.call(this.config.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.config.token}` },
      body: JSON.stringify({ to: e164, text: CODE_TEXT(code), reference: randomUUID() }),
    });
    if (!response.ok) throw new Error(`SMS_GATEWAY_${response.status}`);
    return { channel: 'sms' as const, costCents: this.config.costCents };
  }
}
