/**
 * Contratto fisso della registrazione aperta (EUL-2201): chi invia il codice di verifica al telefono.
 * Il nucleo (EUL-2214) usa soltanto questa interfaccia; i provider reali (WhatsApp della sessione Connect, SMS)
 * li aggiunge il figlio B in `createPhoneVerifier`, dietro configurazione spenta.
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
 * Il figlio B estende questo switch con `whatsapp` e `sms`.
 */
export function createPhoneVerifier(env: NodeJS.ProcessEnv = process.env): PhoneVerifier | null {
  switch ((env.OPEN_REGISTRATION_PROVIDER || '').trim().toLowerCase()) {
    case 'test': return new TestPhoneVerifier();
    default: return null;
  }
}
