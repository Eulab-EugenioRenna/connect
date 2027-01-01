import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Database, audit } from '../database.js';
import { unseal } from '../security.js';
import { parse, uuid } from '../validation.js';
import { inboundCodeHash, isInboundCode, markVerificationNumber, newInboundCode } from './receive.js';

export const INBOUND_CODE_TTL_MS = 10 * 60_000;
export const INBOUND_DEFAULT_HOURLY_LIMIT = 300;
const SWEEP_EVERY_MS = 10 * 60_000;

export const settingsSchema = z.object({ enabled: z.boolean(), sessionId: uuid.optional(), hourlyLimit: z.number().int().min(1).max(5000).optional() }).strict();
export const createSchema = z.object({}).strict();
export const resultSchema = z.object({ code: z.string().refine(isInboundCode, 'Codice non valido') }).strict();
export type InboundResult = { status: 'pending' | 'expired' } | { status: 'number_hidden'; name?: string } | { status: 'received'; phone: string; name?: string };

const OFF = 'Verifica in entrata non attiva per questa installazione';

/** Verifica in entrata (EUL-2478): solo il backend dell'app (credenziali dell'installazione) e l'admin per accenderla. */
@Injectable()
export class InboundVerificationService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly db: Database) {}

  onApplicationBootstrap() {
    const run = () => void this.sweep().catch(e => console.error(JSON.stringify({ component: 'inbound-verification', message: 'sweep_failed', error: (e as Error).message })));
    this.timer = setInterval(run, SWEEP_EVERY_MS); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Numeri e nomi non letti via alla scadenza; righe via dopo un'ora (servono solo al tetto orario). */
  async sweep(db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } = this.db) {
    await db.query(`UPDATE inbound_verifications SET phone_cipher=NULL,name_cipher=NULL WHERE expires_at<=now() AND (phone_cipher IS NOT NULL OR name_cipher IS NOT NULL)`);
    await db.query(`DELETE FROM inbound_verifications WHERE expires_at<=now() AND created_at<=now() - interval '1 hour'`);
  }

  async settings(installationId: string) {
    parse(uuid, installationId);
    const [row] = await this.db.query(
      `SELECT i.id,v.enabled,v.session_id,v.hourly_limit,s.number,(s.state='connected' AND s.closed_at IS NULL) AS connected
       FROM installations i LEFT JOIN inbound_verification_settings v ON v.installation_id=i.id LEFT JOIN wa_sessions s ON s.id=v.session_id WHERE i.id=$1`, [installationId]);
    if (!row) throw new NotFoundException('Installazione non trovata');
    return { installationId, enabled: !!row.enabled, sessionId: row.session_id ?? null, hourlyLimit: row.hourly_limit ?? INBOUND_DEFAULT_HOURLY_LIMIT, number: row.number ? '+' + row.number : null, connected: !!row.connected };
  }

  async saveSettings(installationId: string, body: unknown, actor: string) {
    const b = parse(settingsSchema, body);
    const before = await this.settings(installationId);
    const sessionId = b.sessionId ?? before.sessionId, hourlyLimit = b.hourlyLimit ?? before.hourlyLimit;
    if (b.enabled && !sessionId) throw new BadRequestException('Scegli il numero WhatsApp che riceve i codici');
    await this.db.transaction(async tx => {
      if (b.enabled) {
        // Il numero personale di qualcun altro non si usa: o è dell'attività, o serve già questa installazione.
        const ok = (await tx.query('SELECT 1 FROM wa_sessions WHERE id=$1 AND closed_at IS NULL AND (owner_subject IS NULL OR wa_serves(id,$2::uuid))', [sessionId, installationId])).rows.length;
        if (!ok) throw new BadRequestException('Numero WhatsApp non utilizzabile per questa installazione');
        await tx.query(
          `INSERT INTO inbound_verification_settings(installation_id,enabled,session_id,hourly_limit) VALUES($1,true,$2,$3)
           ON CONFLICT(installation_id) DO UPDATE SET enabled=true,session_id=$2,hourly_limit=$3,updated_at=now()`, [installationId, sessionId, hourlyLimit]);
        await markVerificationNumber(tx as any, sessionId!);
      } else {
        await tx.query('UPDATE inbound_verification_settings SET enabled=false,hourly_limit=$2,updated_at=now() WHERE installation_id=$1', [installationId, hourlyLimit]);
        // I codici in giro smettono di valere: riaccendendo non tornano buoni.
        await tx.query(`UPDATE inbound_verifications SET state='consumed',phone_cipher=NULL,name_cipher=NULL WHERE installation_id=$1`, [installationId]);
      }
      await audit(tx as any, actor, 'inbound_verification.config', installationId, { enabled: b.enabled, sessionId: sessionId ?? null, hourlyLimit });
    });
    return this.settings(installationId);
  }

  /** Accesa, installazione e licenza attive. Il resto (installazione disabilitata, segreto) lo controlla la guardia. */
  private async active(installationId: string) {
    const [row] = await this.db.query(
      `SELECT v.session_id,v.hourly_limit FROM inbound_verification_settings v JOIN installations i ON i.id=v.installation_id
       JOIN licenses l ON l.customer_id=i.customer_id AND l.app_id=i.app_id
       WHERE v.installation_id=$1 AND v.enabled AND i.enabled AND l.state='active' AND (l.expires_at IS NULL OR l.expires_at>now())`, [installationId]);
    if (!row) throw new ForbiddenException(OFF);
    return row;
  }

  async create(installationId: string, body: unknown) {
    parse(createSchema, body ?? {});
    const settings = await this.active(installationId);
    const [session] = await this.db.query(`SELECT number FROM wa_sessions WHERE id=$1 AND state='connected' AND closed_at IS NULL AND NOT delete_requested AND number IS NOT NULL`, [settings.session_id]);
    if (!session) throw new ServiceUnavailableException('Numero WhatsApp di ricezione non collegato');
    const code = newInboundCode(), expiresAt = new Date(Date.now() + INBOUND_CODE_TTL_MS);
    const allowed = await this.db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['inbound-verification:' + installationId]);
      await this.sweep(tx);
      const n = (await tx.query(`SELECT count(*)::int AS n FROM inbound_verifications WHERE installation_id=$1 AND created_at > now() - interval '1 hour'`, [installationId])).rows[0].n;
      if (n >= settings.hourly_limit) return false;
      await markVerificationNumber(tx as any, settings.session_id);
      await tx.query('INSERT INTO inbound_verifications(id,installation_id,session_id,code_hash,expires_at) VALUES($1,$2,$3,$4,$5)',
        [randomUUID(), installationId, settings.session_id, inboundCodeHash(code), expiresAt]);
      return true;
    });
    if (!allowed) throw new HttpException({ statusCode: 429, error: 'Too Many Requests', message: 'Troppe verifiche: riprova più tardi' }, HttpStatus.TOO_MANY_REQUESTS);
    return { code, whatsappNumber: '+' + session.number, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Solo i codici di questa installazione. Numero e nome si consegnano una volta sola; codice sconosciuto, di un'altra
   * installazione, usato o scaduto hanno la stessa risposta.
   */
  async result(installationId: string, body: unknown): Promise<InboundResult> {
    const b = parse(resultSchema, body);
    await this.active(installationId);
    return this.db.transaction(async tx => {
      await this.sweep(tx);
      const row = (await tx.query(
        `SELECT id,state,phone_cipher,name_cipher,expires_at FROM inbound_verifications WHERE installation_id=$1 AND code_hash=$2 FOR UPDATE`,
        [installationId, inboundCodeHash(b.code)])).rows[0];
      if (!row || row.state === 'consumed' || new Date(row.expires_at) <= new Date()) return { status: 'expired' as const };
      if (row.state === 'pending') return { status: 'pending' as const };
      const name = row.name_cipher ? { name: unseal(row.name_cipher) } : {};
      const delivered = () => audit(tx as any, 'installation:' + installationId, 'inbound_verification.delivered', row.id, {});
      if (row.state === 'number_hidden') {
        // Lo stato resta leggibile fino alla scadenza, il nome no.
        if (row.name_cipher) {
          await tx.query('UPDATE inbound_verifications SET name_cipher=NULL WHERE id=$1', [row.id]);
          await delivered();
        }
        return { status: 'number_hidden' as const, ...name };
      }
      const phone = unseal(row.phone_cipher);
      await tx.query(`UPDATE inbound_verifications SET state='consumed',phone_cipher=NULL,name_cipher=NULL WHERE id=$1`, [row.id]);
      await delivered();
      return { status: 'received' as const, phone, ...name };
    });
  }
}
