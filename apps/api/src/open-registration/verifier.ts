import type { Database } from '../database.js';
import { SmsVerifier, WhatsAppVerifier } from './providers.js';

/**
 * Contratto fisso della registrazione aperta (EUL-2201): chi invia il codice di verifica al telefono.
 * Il nucleo (EUL-2214) usa soltanto questa interfaccia; i provider reali (WhatsApp della sessione Connect, SMS)
 * li aggiunge EUL-2215 (`providers.ts`) in `createPhoneVerifier`, dietro configurazione spenta.
 */
export interface PhoneVerifier {
  send(e164: string, code: string, ctx: {appId: string}): Promise<{channel: 'whatsapp'|'sms'|'test'; costCents?: number}>;
}

/** Token di iniezione Nest del verificatore attivo (può essere assente: registrazione non configurata). */
export const PHONE_VERIFIER = 'EULAB_PHONE_VERIFIER';

/** Provider `test`: non invia nulla fuori dal processo, conserva i codici per i test e per le prove locali. */
export class TestPhoneVerifier implements PhoneVerifier {
  readonly sent: {e164: string; code: string; appId: string}[] = [];
  async send(e164: string, code: string, ctx: {appId: string}) {
    this.sent.push({e164, code, appId: ctx.appId});
    return {channel: 'test' as const, costCents: 0};
  }
  last(e164?: string) { return [...this.sent].reverse().find(m => !e164 || m.e164 === e164); }
}

/**
 * Sceglie il provider da `OPEN_REGISTRATION_PROVIDER`. Senza valore la registrazione aperta non è configurata:
 * `start` risponde 503 e nessun codice parte. Il provider `test` è esplicito, mai predefinito.
 * `whatsapp` (sessione Connect, OPEN_REGISTRATION_WHATSAPP_SESSION) e `sms` (OPEN_REGISTRATION_SMS_URL e _TOKEN,
 * OPEN_REGISTRATION_SMS_COST_CENTS) esistono solo con OPEN_REGISTRATION_ALLOW_REAL_SEND=yes: senza, restano spenti
 * anche se configurati, e nessun messaggio reale o a pagamento parte.
 */
export function createPhoneVerifier(env: NodeJS.ProcessEnv = process.env, deps: { db?: Database; fetch?: typeof fetch } = {}): PhoneVerifier | null {
  const provider = (env.OPEN_REGISTRATION_PROVIDER || '').trim().toLowerCase();
  if (provider === 'test') return new TestPhoneVerifier();
  if (!provider) return null;
  if (provider !== 'whatsapp' && provider !== 'sms') { console.warn(JSON.stringify({ component: 'open-registration', message: 'provider_unknown', provider })); return null; }
  if ((env.OPEN_REGISTRATION_ALLOW_REAL_SEND || '').trim().toLowerCase() !== 'yes') {
    console.warn(JSON.stringify({ component: 'open-registration', message: 'provider_off', provider, hint: 'OPEN_REGISTRATION_ALLOW_REAL_SEND non è yes' }));
    return null;
  }
  if (provider === 'whatsapp') {
    const session = (env.OPEN_REGISTRATION_WHATSAPP_SESSION || '').trim();
    if (!deps.db || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) { console.warn(JSON.stringify({ component: 'open-registration', message: 'whatsapp_not_configured' })); return null; }
    return new WhatsAppVerifier(deps.db, session);
  }
  const url = (env.OPEN_REGISTRATION_SMS_URL || '').trim(), token = env.OPEN_REGISTRATION_SMS_TOKEN || '';
  const cost = Number(env.OPEN_REGISTRATION_SMS_COST_CENTS ?? 0);
  if (!/^https:\/\//.test(url) || !token || !Number.isFinite(cost) || cost < 0) { console.warn(JSON.stringify({ component: 'open-registration', message: 'sms_not_configured' })); return null; }
  return new SmsVerifier({ url, token, costCents: cost, fetch: deps.fetch });
}
