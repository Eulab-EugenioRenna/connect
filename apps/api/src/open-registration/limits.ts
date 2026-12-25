import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { Database, audit } from '../database.js';
import { ipHash, phoneHash } from './crypto.js';
import { checkDestination } from './phone-rules.js';
import type { OpenRegistrationGuard } from './open-registration.service.js';

/**
 * Difese della registrazione aperta (EUL-2215): si agganciano al nucleo come `OPEN_REGISTRATION_GUARD`.
 * Finestre mobili (ultima ora, ultime 24 ore). Il tetto giornaliero per app è `applications.open_registration_daily_cap`
 * (scelto dall'admin): 0 = nessun invio, quindi registrazione ferma. Ogni blocco e ogni invio finiscono nel registro (`audit`).
 */
export interface LimitConfig { phoneHour: number; phoneDay: number; ipHour: number; ipDay: number; appHour: number; appDay: number }
export const DEFAULT_LIMITS: LimitConfig = { phoneHour: 5, phoneDay: 10, ipHour: 30, ipDay: 200, appHour: 200, appDay: 2000 };
const ENV_NAMES: Record<keyof LimitConfig, string> = { phoneHour: 'PHONE_HOUR', phoneDay: 'PHONE_DAY', ipHour: 'IP_HOUR', ipDay: 'IP_DAY', appHour: 'APP_HOUR', appDay: 'APP_DAY' };

/** Limiti predefiniti, sostituibili con OPEN_REGISTRATION_LIMIT_<NOME> (numeri interi positivi). */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): LimitConfig {
  const out = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(ENV_NAMES) as (keyof LimitConfig)[]) {
    const raw = env[`OPEN_REGISTRATION_LIMIT_${ENV_NAMES[key]}`];
    if (raw !== undefined && /^\d{1,6}$/.test(raw) && Number(raw) > 0) out[key] = Number(raw);
  }
  return out;
}

/** Un invio ancora senza conferma conta comunque per questo tempo (poi si presume fallito e non pesa sul tetto). */
const IN_FLIGHT = '2 minutes';
const ACTOR = 'open-registration';
const MESSAGES = {
  phone: 'Troppe richieste per questo numero: riprova più tardi',
  ip: 'Troppe richieste da questa connessione: riprova più tardi',
  app: 'Registrazione momentaneamente non disponibile: riprova più tardi',
};

export type Block = { reason: 'phone_hour' | 'phone_day' | 'ip_hour' | 'ip_day' | 'app_hour' | 'app_day' | 'daily_cap'; scope: keyof typeof MESSAGES };

export class OpenRegistrationLimits implements OpenRegistrationGuard {
  constructor(private readonly db: Database, private readonly limits: LimitConfig = limitsFromEnv(), private readonly env: NodeJS.ProcessEnv = process.env) {}

  async beforeStart(ctx: { appId: string; installationId: string; e164: string; ip?: string }): Promise<void> {
    const phone = phoneHash(ctx.appId, ctx.e164), ip = ctx.ip ? ipHash(ctx.appId, ctx.ip) : null;
    const destination = checkDestination(ctx.e164, this.env);
    if (!destination.ok) {
      await this.record('open_registration.number_rejected', ctx.appId, destination.reason, phone.slice(0, 12));
      throw new BadRequestException(destination.message);
    }
    const block = await this.reserve(ctx.appId, phone, ip);
    if (block) {
      await this.record('open_registration.blocked', ctx.appId, block.reason, block.scope === 'phone' ? phone.slice(0, 12) : block.scope === 'ip' ? ip!.slice(0, 12) : null);
      throw new HttpException({ statusCode: 429, error: 'Too Many Requests', message: MESSAGES[block.scope] }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  async afterSend(ctx: { appId: string; installationId: string; e164: string; channel: string; costCents?: number }): Promise<void> {
    const phone = phoneHash(ctx.appId, ctx.e164);
    await this.db.transaction(async tx => {
      await tx.query(
        `UPDATE open_send_log SET confirmed_at=now(),channel=$3,cost_cents=$4 WHERE id=(SELECT id FROM open_send_log WHERE app_id=$1 AND phone_hash=$2 AND confirmed_at IS NULL ORDER BY id DESC LIMIT 1)`,
        [ctx.appId, phone, ctx.channel, ctx.costCents ?? null]);
      await audit(tx as any, ACTOR, 'open_registration.code_sent', ctx.appId, { channel: ctx.channel, costCents: ctx.costCents ?? 0, key: phone.slice(0, 12) });
    });
  }

  /** Controlla i limiti e, se tutto è in regola, prenota l'invio: controllo e inserimento sotto lo stesso lucchetto per app. */
  private async reserve(appId: string, phone: string, ip: string | null): Promise<Block | null> {
    return this.db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['open-registration:' + appId]);
      await tx.query(`DELETE FROM open_send_log WHERE created_at < now() - interval '3 days'`);
      const cap = (await tx.query('SELECT open_registration_daily_cap AS cap FROM applications WHERE id=$1', [appId])).rows[0]?.cap ?? 0;
      const c = (await tx.query(
        `SELECT
           count(*) FILTER (WHERE phone_hash=$2 AND created_at > now() - interval '1 hour')::int AS phone_hour,
           count(*) FILTER (WHERE phone_hash=$2)::int AS phone_day,
           count(*) FILTER (WHERE $3::text IS NOT NULL AND ip_hash=$3 AND created_at > now() - interval '1 hour')::int AS ip_hour,
           count(*) FILTER (WHERE $3::text IS NOT NULL AND ip_hash=$3)::int AS ip_day,
           count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS app_hour,
           count(*)::int AS app_day,
           count(*) FILTER (WHERE confirmed_at IS NOT NULL OR created_at > now() - interval '${IN_FLIGHT}')::int AS cap_used
         FROM open_send_log WHERE app_id=$1 AND created_at > now() - interval '24 hours'`, [appId, phone, ip])).rows[0];
      const l = this.limits;
      const block: Block | null =
        c.phone_hour >= l.phoneHour ? { reason: 'phone_hour', scope: 'phone' }
        : c.phone_day >= l.phoneDay ? { reason: 'phone_day', scope: 'phone' }
        : c.ip_hour >= l.ipHour ? { reason: 'ip_hour', scope: 'ip' }
        : c.ip_day >= l.ipDay ? { reason: 'ip_day', scope: 'ip' }
        : c.app_hour >= l.appHour ? { reason: 'app_hour', scope: 'app' }
        : c.app_day >= l.appDay ? { reason: 'app_day', scope: 'app' }
        : c.cap_used >= cap ? { reason: 'daily_cap', scope: 'app' }
        : null;
      if (block) return block;
      await tx.query('INSERT INTO open_send_log(app_id,phone_hash,ip_hash) VALUES($1,$2,$3)', [appId, phone, ip]);
      return null;
    });
  }

  /**
   * Scrive l'evento nel registro. Chi insiste non riempie la tabella: lo stesso motivo sulla stessa chiave
   * si registra una volta ogni 10 minuti. La chiave è un hash corto (mai numero o IP).
   */
  private async record(action: string, appId: string, reason: string, key: string | null) {
    try {
      await this.db.transaction(async tx => {
        const seen = (await tx.query(
          `SELECT 1 FROM audit WHERE action=$1 AND target=$2 AND detail->>'reason'=$3 AND detail->>'key' IS NOT DISTINCT FROM $4::text AND created_at > now() - interval '10 minutes' LIMIT 1`,
          [action, appId, reason, key])).rows.length;
        if (!seen) await audit(tx as any, ACTOR, action, appId, { reason, key });
      });
    } catch { /* il registro non deve nascondere la risposta di blocco */ }
  }
}
