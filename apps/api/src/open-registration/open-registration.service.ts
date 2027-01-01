import { OnApplicationBootstrap, OnModuleDestroy, BadRequestException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { guardSubjectSeats } from '../seats.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Database, audit } from '../database.js';
import { IdentitiesService } from '../identities.service.js';
import { hash, seal, secret, unseal } from '../security.js';
import { parse, uuid, key } from '../validation.js';
import { whatsappRecipient } from '../validation.js';
import { codeHash, newCode, opaqueId, phoneHash, sameHash } from './crypto.js';
import { ensureGuestRole, syncGuestPermissions } from './guest-role.js';
import { maskPhone, normalizePhone } from './phone.js';
import { SYSTEM_PURPOSE, scrubStaleRegistrationCodes } from './providers.js';
import { isPlatformFunction, isReservedFunction } from './reserved-functions.js';
import { PHONE_VERIFIER, type PhoneVerifier, createPhoneVerifier } from './verifier.js';

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_ATTEMPTS = 5;
export const DEVICE_TTL_MS = 180 * 86_400_000;
/** Sfide mai completate: nome e numero cifrato si cancellano dopo poche ore (non il giorno dopo). */
export const CHALLENGE_KEEP_HOURS = 3;
/** Dopo un `resume` il vecchio token del dispositivo vale ancora poco (due schede aperte insieme); poi solo il nuovo. */
export const DEVICE_ROTATION_GRACE_SECONDS = 300;
export const LINK_LIMIT_PER_HOUR = 20;
/** Mesi senza accessi dopo i quali la persona si cancella da sola, se il pannello non dice altro (EUL-2353). */
export const RETENTION_DEFAULT_MONTHS = 12;
/** Accessi e iscrizioni nel registro tecnico: dopo 90 giorni si cancellano (restano le cancellazioni). */
export const AUDIT_KEEP_DAYS = 90;
/** Registro delle ricerche dei nomi fatte dall'amministrazione: un anno. */
export const ACCESS_LOG_KEEP_DAYS = 365;
/** Ogni quanto gira la pulizia periodica. */
export const SWEEP_EVERY_MS = 10 * 60_000;

/**
 * Punto di aggancio per i limiti di EUL-2215 (`limits.ts`: per numero, IP, app, giorno, prefissi a pagamento, registro eventi).
 * Il nucleo lo chiama prima di creare la sfida e dopo l'invio; senza implementazione non fa nulla.
 */
export interface OpenRegistrationGuard {
  beforeStart?(ctx: { appId: string; installationId: string; e164: string; ip?: string }): Promise<void>;
  afterSend?(ctx: { appId: string; installationId: string; e164: string; channel: string; costCents?: number }): Promise<void>;
}
export const OPEN_REGISTRATION_GUARD = 'EULAB_OPEN_REGISTRATION_GUARD';

export const startSchema = z.object({ appId: key, installationId: uuid, name: z.string().trim().min(1).max(80).refine(v => !/[\u0000-\u001f\u007f]/.test(v), 'Nome non valido'), phone: z.string().min(5).max(40) }).strict();
export const verifySchema = z.object({ challengeId: uuid, code: z.string().regex(/^\d{6}$/) }).strict();
export const resumeSchema = z.object({ deviceToken: z.string().min(20).max(200) }).strict();
export const logoutSchema = resumeSchema;
export const linkSchema = z.object({ phones: z.array(z.string().min(5).max(40)).min(1).max(200) }).strict();
export const configSchema = z.object({ enabled: z.boolean(), functions: z.array(key).max(200), dailyCap: z.number().int().min(0).max(100000), retentionMonths: z.number().int().min(1).max(120).optional() }).strict();
export const blockSchema = z.object({ blocked: z.boolean() }).strict();
/** L'elenco completo delle funzioni date a quella persona per quel cliente: ciò che manca viene tolto. */
export const grantSchema = z.object({ customerId: uuid, functions: z.array(key).max(200) }).strict();

const INVALID = 'Codice non valido o scaduto';
const INACTIVE = 'Registrazione aperta non attiva per questa app';

@Injectable()
export class OpenRegistrationService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  verifier: PhoneVerifier | null;
  guard: OpenRegistrationGuard | null;
  constructor(
    private readonly db: Database,
    private readonly identities: IdentitiesService,
    @Optional() @Inject(PHONE_VERIFIER) verifier?: PhoneVerifier | null,
    @Optional() @Inject(OPEN_REGISTRATION_GUARD) guard?: OpenRegistrationGuard | null,
  ) { this.verifier = verifier === undefined ? createPhoneVerifier(process.env, { db }) : verifier; this.guard = guard ?? null; }

  /** Pulizia a tempo: gira da sola, non aspetta un `start` o un riavvio. Ogni errore resta nel registro e non ferma il servizio. */
  onApplicationBootstrap() {
    const run = () => void this.sweep().catch(e => console.error(JSON.stringify({ component: 'open-registration', message: 'sweep_failed', error: (e as Error).message })));
    this.timer = setInterval(run, SWEEP_EVERY_MS); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /**
   * Pulizia periodica (EUL-2353). `at` è l'orologio: nei test si passa un istante simulato, in produzione è adesso.
   * - sfide mai completate (nome e numero cifrato): cancellate `CHALLENGE_KEEP_HOURS` ore dopo la scadenza del codice;
   * - codici rimasti in coda: numero e testo sostituiti dopo un'ora;
   * - token di dispositivo scaduti o revocati;
   * - persone senza accessi da più dei mesi scelti per l'app: identità, numero, dispositivi e righe collegate;
   * - iscrizioni e accessi nel registro tecnico oltre 90 giorni; ricerche dei nomi oltre un anno.
   */
  async sweep(at: Date = new Date()) {
    const out = { challenges: 0, devices: 0, audit: 0, sendLog: 0, inactive: 0, errors: 0 };
    const gone = (rows: unknown[]) => rows.length;
    out.challenges = gone(await this.db.query(`DELETE FROM open_challenges WHERE expires_at < $2::timestamptz - make_interval(hours => $1::int) RETURNING 1`, [CHALLENGE_KEEP_HOURS, at]));
    await scrubStaleRegistrationCodes(this.db, at);
    out.devices = gone(await this.db.query(
      `DELETE FROM open_devices WHERE expires_at < $1::timestamptz - interval '1 hour' OR revoked_at < $1::timestamptz - interval '1 day' RETURNING 1`, [at]));
    out.audit = gone(await this.db.query(
      `DELETE FROM audit WHERE (action IN ('open_registration.signin','open_registration.create') AND created_at < $1::timestamptz - make_interval(days => $2::int))
          OR (action='open_registration.people.view' AND created_at < $1::timestamptz - make_interval(days => $3::int)) RETURNING 1`, [at, AUDIT_KEEP_DAYS, ACCESS_LOG_KEEP_DAYS]));
    out.sendLog = gone(await this.db.query(`DELETE FROM open_send_log WHERE created_at < $1::timestamptz - interval '3 days' RETURNING 1`, [at]));
    const inactive = await this.db.query(
      `SELECT oi.subject,oi.app_id FROM open_identities oi JOIN applications a ON a.id=oi.app_id
       WHERE COALESCE(oi.last_seen_at,oi.created_at) < $1::timestamptz - make_interval(months => a.open_registration_retention_months)`, [at]);
    for (const p of inactive) {
      try { await this.erase(p.app_id, p.subject, 'open-registration:retention', 'inactive'); out.inactive++; }
      catch (e) { out.errors++; console.error(JSON.stringify({ component: 'open-registration', message: 'retention_erase_failed', subject: p.subject, error: (e as Error).message })); }
    }
    return out;
  }

  private async target(appId: string, installationId: string) {
    const [row] = await this.db.query(
      `SELECT i.id,i.app_id,i.customer_id,i.domain,i.enabled,a.open_registration,a.open_registration_functions AS functions,l.state AS license_state,l.expires_at
       FROM installations i JOIN applications a ON a.id=i.app_id LEFT JOIN licenses l ON l.customer_id=i.customer_id AND l.app_id=i.app_id WHERE i.id=$1`, [installationId]);
    const functions: string[] = Array.isArray(row?.functions) ? row.functions : [];
    const ok = row && row.app_id === appId && row.enabled && row.open_registration && functions.length > 0
      && row.license_state === 'active' && (!row.expires_at || new Date(row.expires_at) > new Date());
    if (!ok) throw new ForbiddenException(INACTIVE);
    return { ...row, functions };
  }

  /** Risposta identica per numero nuovo ed esistente: parte sempre un codice e si risponde solo con la sfida. */
  async start(body: unknown, ctx: { origin?: string; ip?: string } = {}) {
    const b = parse(startSchema, body);
    const e164 = normalizePhone(b.phone);
    if (!e164) throw new BadRequestException('Numero di telefono non valido: usa il prefisso internazionale, es. +39 333 1234567');
    if (!this.verifier) throw new ServiceUnavailableException('Registrazione aperta non configurata');
    const target = await this.target(b.appId, b.installationId);
    if (ctx.origin && ctx.origin !== target.domain) throw new ForbiddenException('Origine non autorizzata');
    await this.guard?.beforeStart?.({ appId: b.appId, installationId: b.installationId, e164, ip: ctx.ip });
    await this.purgeChallenges(this.db);
    const id = randomUUID(), code = newCode();
    await this.db.query(
      `INSERT INTO open_challenges(id,app_id,installation_id,phone_hash,phone_cipher,display_name,code_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, b.appId, b.installationId, phoneHash(b.appId, e164), seal(e164), b.name, codeHash(id, code), new Date(Date.now() + CODE_TTL_MS)]);
    try {
      const sent = await this.verifier.send(e164, code, { appId: b.appId });
      await this.guard?.afterSend?.({ appId: b.appId, installationId: b.installationId, e164, channel: sent.channel, costCents: sent.costCents });
    } catch (error) {
      await this.db.query('DELETE FROM open_challenges WHERE id=$1', [id]);
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('Invio del codice non riuscito: riprova tra poco');
    }
    return { challengeId: id };
  }

  private async purgeChallenges(db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, at: Date = new Date()) {
    await db.query(`DELETE FROM open_challenges WHERE expires_at < $2::timestamptz - make_interval(hours => $1::int)`, [CHALLENGE_KEEP_HOURS, at]);
    // I codici rimasti in coda non tengono il numero fino al prossimo invio: si ripuliscono anche qui.
    await scrubStaleRegistrationCodes(db, at);
  }

  /** Installazione abilitata, registrazione accesa, funzioni apribili e licenza attiva: la stessa regola per `start`, `verify` e `resume`. */
  private async openInstallation(query: (sql: string, params: unknown[]) => Promise<any[]>, installationId: string) {
    const inst = (await query(
      `SELECT i.id,i.app_id,i.customer_id,i.enabled,a.open_registration,a.open_registration_functions AS functions,l.state AS license_state,l.expires_at
       FROM installations i JOIN applications a ON a.id=i.app_id LEFT JOIN licenses l ON l.customer_id=i.customer_id AND l.app_id=i.app_id WHERE i.id=$1`, [installationId]))[0];
    const functions: string[] = Array.isArray(inst?.functions) ? inst.functions : [];
    if (!inst || !inst.enabled || !inst.open_registration || !functions.length || inst.license_state !== 'active' || (inst.expires_at && new Date(inst.expires_at) <= new Date())) return null;
    return { ...inst, functions };
  }

  /** Il cliente ha revocato la persona (membro disattivato o accesso all'app revocato)? Chi non è membro conta come non ammesso. */
  private async revokedByCustomer(query: (sql: string, params: unknown[]) => Promise<any[]>, subject: string, customerId: string, appId: string) {
    return (await query(
      `SELECT 1 FROM memberships m WHERE m.subject=$1 AND m.customer_id=$2 AND NOT m.enabled UNION ALL
       SELECT 1 FROM app_access_revocations WHERE subject=$1 AND customer_id=$2 AND app_id=$3`, [subject, customerId, appId])).length > 0;
  }

  async verify(body: unknown) {
    const b = parse(verifySchema, body);
    const outcome = await this.db.transaction(async (tx): Promise<{ error: 'invalid' | 'inactive' } | { ok: any }> => {
      await this.purgeChallenges(tx);
      const ch = (await tx.query('SELECT * FROM open_challenges WHERE id=$1 FOR UPDATE', [b.challengeId])).rows[0];
      if (!ch || ch.consumed_at || new Date(ch.expires_at) <= new Date() || ch.attempts >= MAX_ATTEMPTS) return { error: 'invalid' };
      if (!sameHash(codeHash(ch.id, b.code), ch.code_hash)) {
        await tx.query('UPDATE open_challenges SET attempts=attempts+1 WHERE id=$1', [ch.id]);
        return { error: 'invalid' };
      }
      const run = async (sql: string, params: unknown[]) => (await tx.query(sql, params)).rows;
      const inst = await this.openInstallation(run, ch.installation_id);
      if (!inst) return { error: 'inactive' };
      const e164 = unseal(ch.phone_cipher);
      let created = false, person = (await tx.query('SELECT * FROM open_identities WHERE app_id=$1 AND phone_hash=$2 FOR UPDATE', [ch.app_id, ch.phone_hash])).rows[0];
      if (person) {
        const identity = (await tx.query('SELECT enabled,display_name FROM identities WHERE subject=$1', [person.subject])).rows[0];
        if (person.blocked || !identity?.enabled) return { error: 'invalid' };
      } else {
        const localUserId = opaqueId(ch.app_id, e164);
        const { subject } = await this.identities.createOpenUser({ username: localUserId, displayName: ch.display_name, appId: ch.app_id });
        await tx.query('INSERT INTO identities(subject,display_name,enabled) VALUES($1,$2,true) ON CONFLICT(subject) DO UPDATE SET display_name=$2,enabled=true', [subject, ch.display_name]);
        await tx.query('INSERT INTO open_identities(subject,app_id,local_user_id,phone_hash,phone_cipher) VALUES($1,$2,$3,$4,$5)', [subject, ch.app_id, localUserId, ch.phone_hash, ch.phone_cipher]);
        person = { subject, local_user_id: localUserId };
        created = true;
      }
      // Membro del cliente con il solo ruolo Ospite; il collegamento riguarda solo questa installazione.
      await tx.query('INSERT INTO memberships(subject,customer_id,enabled) VALUES($1,$2,true) ON CONFLICT(subject,customer_id) DO NOTHING', [person.subject, inst.customer_id]);
      if (await this.revokedByCustomer(run, person.subject, inst.customer_id, inst.app_id)) return { error: 'invalid' };
      const role = await ensureGuestRole(tx, inst.customer_id, inst.app_id, inst.functions);
      await tx.query('INSERT INTO assignments(subject,customer_id,app_id,role_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [person.subject, inst.customer_id, inst.app_id, role]);
      await tx.query('INSERT INTO local_links(installation_id,local_user_id,subject) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [inst.id, person.local_user_id, person.subject]);
      await tx.query('UPDATE open_challenges SET consumed_at=now() WHERE id=$1', [ch.id]);
      // Se la sessione non si ottiene, la transazione torna indietro e il codice resta usabile.
      const session = await this.identities.sessionFor(person.subject);
      const deviceToken = secret(), deviceExpires = new Date(Date.now() + DEVICE_TTL_MS);
      await tx.query('INSERT INTO open_devices(id,token_hash,subject,app_id,installation_id,expires_at) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), hash(deviceToken), person.subject, inst.app_id, inst.id, deviceExpires]);
      await tx.query('UPDATE open_identities SET last_seen_at=now() WHERE subject=$1', [person.subject]);
      await audit(tx as any, 'open-registration', created ? 'open_registration.create' : 'open_registration.signin', person.subject, { appId: inst.app_id, installationId: inst.id });
      const display = (await tx.query('SELECT display_name FROM identities WHERE subject=$1', [person.subject])).rows[0].display_name;
      return { ok: this.response(person.subject, display, person.local_user_id, inst.app_id, inst.id, session, { deviceToken, deviceTokenExpiresAt: deviceExpires.toISOString() }) };
    });
    if ('error' in outcome) { if (outcome.error === 'inactive') throw new ForbiddenException(INACTIVE); throw new BadRequestException(INVALID); }
    return outcome.ok;
  }

  async resume(body: unknown) {
    const b = parse(resumeSchema, body);
    const deny = () => new UnauthorizedException('Dispositivo non riconosciuto');
    const outcome = await this.db.transaction(async tx => {
      const run = async (sql: string, params: unknown[]) => (await tx.query(sql, params)).rows;
      const d = (await run(
        `SELECT d.id,d.subject,d.app_id,d.installation_id,oi.local_user_id,oi.blocked,u.enabled,u.display_name
         FROM open_devices d JOIN open_identities oi ON oi.subject=d.subject JOIN identities u ON u.subject=d.subject
         WHERE d.token_hash=$1 AND d.revoked_at IS NULL AND d.expires_at>now() FOR UPDATE OF d`, [hash(b.deviceToken)]))[0];
      if (!d || d.blocked || !d.enabled) return null;
      // Stesse regole di `verify`: installazione, flag, funzioni apribili, licenza, appartenenza e revoche del cliente.
      const inst = await this.openInstallation(run, d.installation_id);
      if (!inst || inst.app_id !== d.app_id) return null;
      const member = (await run('SELECT 1 FROM memberships WHERE subject=$1 AND customer_id=$2 AND enabled', [d.subject, inst.customer_id])).length > 0
        && (await run('SELECT 1 FROM local_links WHERE installation_id=$1 AND subject=$2', [d.installation_id, d.subject])).length > 0;
      if (!member || await this.revokedByCustomer(run, d.subject, inst.customer_id, inst.app_id)) return null;
      const session = await this.identities.sessionFor(d.subject);
      // Il token cambia a ogni uso: il vecchio resta valido pochi minuti (due schede insieme, risposta persa), poi solo il nuovo.
      // Un token rubato e riusato dopo che il proprietario ha ripreso la sessione non vale più, e il proprietario se ne accorge.
      const deviceToken = secret(), deviceExpires = new Date(Date.now() + DEVICE_TTL_MS);
      await tx.query('UPDATE open_devices SET last_used_at=now(), expires_at=LEAST(expires_at, now() + make_interval(secs => $2::int)) WHERE id=$1', [d.id, DEVICE_ROTATION_GRACE_SECONDS]);
      await tx.query('INSERT INTO open_devices(id,token_hash,subject,app_id,installation_id,expires_at) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), hash(deviceToken), d.subject, d.app_id, d.installation_id, deviceExpires]);
      await tx.query(`DELETE FROM open_devices WHERE subject=$1 AND expires_at < now() - interval '1 hour'`, [d.subject]);
      await tx.query('UPDATE open_identities SET last_seen_at=now() WHERE subject=$1', [d.subject]);
      return this.response(d.subject, d.display_name, d.local_user_id, d.app_id, d.installation_id, session, { deviceToken, deviceTokenExpiresAt: deviceExpires.toISOString() });
    });
    if (!outcome) throw deny();
    return outcome;
  }

  /**
   * Passaggio dalla riserva (EUL-2172): il backend dell'app, con le credenziali dell'installazione, chiede quali numeri che
   * già conosce sono registrati in questa app e riceve solo gli identificativi opachi (mai numeri che non ha mandato lui).
   * Solo le persone collegate a QUESTA installazione (`local_links`): un altro cliente della stessa app non si vede.
   * Limite per installazione all'ora; ogni chiamata lascia una riga nel registro (quanti numeri, quanti trovati, mai i numeri).
   */
  async link(installationId: string, body: unknown) {
    const b = parse(linkSchema, body);
    const [inst] = await this.db.query('SELECT app_id FROM installations WHERE id=$1 AND enabled', [installationId]);
    if (!inst) throw new ForbiddenException(INACTIVE);
    const used = await this.db.transaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['open-registration-link:' + installationId]);
      const n = (await tx.query(`SELECT count(*)::int AS n FROM audit WHERE action='open_registration.link' AND target=$1 AND created_at > now() - interval '1 hour'`, [installationId])).rows[0].n;
      if (n >= LINK_LIMIT_PER_HOUR) return null;
      await audit(tx as any, 'open-registration', 'open_registration.link', installationId, { appId: inst.app_id, requested: b.phones.length });
      return n + 1;
    });
    if (used === null) throw new HttpException({ statusCode: 429, error: 'Too Many Requests', message: 'Troppe richieste di collegamento: riprova più tardi' }, HttpStatus.TOO_MANY_REQUESTS);
    const items = [];
    for (const phone of b.phones) {
      const e164 = normalizePhone(phone);
      const [row] = e164 ? await this.db.query(
        `SELECT oi.local_user_id FROM open_identities oi JOIN local_links lk ON lk.subject=oi.subject AND lk.installation_id=$3
         WHERE oi.app_id=$1 AND oi.phone_hash=$2`, [inst.app_id, phoneHash(inst.app_id, e164), installationId]) : [];
      items.push({ phone, localUserId: row?.local_user_id ?? null });
    }
    return { items };
  }

  /** «Esci da questo dispositivo»: revoca il token. Risposta identica se il token non esiste (non rivela nulla). */
  async logout(body: unknown) {
    const b = parse(logoutSchema, body);
    await this.db.query('UPDATE open_devices SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL', [hash(b.deviceToken)]);
    return { ok: true };
  }

  private response(subject: string, displayName: string, localUserId: string, appId: string, installationId: string, session: { accessToken: string; expiresIn: number }, device?: { deviceToken: string; deviceTokenExpiresAt: string }) {
    // All'app arriva soltanto nome e identificativo opaco: mai il telefono.
    return { subject, localUserId, displayName, appId, installationId, session: { accessToken: session.accessToken, tokenType: 'Bearer', expiresIn: session.expiresIn }, ...(device || {}) };
  }

  // ---- Amministrazione (solo EULAB Admin) ----

  private async app(id: string) {
    const [a] = await this.db.query('SELECT id,open_registration,open_registration_functions,open_registration_daily_cap,open_registration_retention_months FROM applications WHERE id=$1', [id]);
    if (!a) throw new NotFoundException('App non trovata');
    return a;
  }

  async getConfig(appId: string) {
    parse(key, appId);
    const a = await this.app(appId);
    const available = await this.db.query(`SELECT p.key,p.name FROM permissions p JOIN features f ON f.app_id=p.app_id AND f.key=p.feature_key WHERE p.app_id=$1 AND p.active AND f.active ORDER BY p.name,p.key`, [appId]);
    return { appId, enabled: a.open_registration, functions: a.open_registration_functions as string[], dailyCap: a.open_registration_daily_cap, retentionMonths: a.open_registration_retention_months as number, available };
  }

  async putConfig(appId: string, body: unknown, actor: string) {
    parse(key, appId);
    const b = parse(configSchema, body);
    await this.app(appId);
    const functions = [...new Set(b.functions)];
    if (b.enabled && !functions.length) throw new BadRequestException('Scegli almeno una funzione apribile prima di attivare la registrazione');
    const reserved = functions.filter(isReservedFunction);
    if (reserved.length) throw new BadRequestException('Funzioni di amministrazione non apribili: ' + reserved.join(', '));
    await this.db.transaction(async tx => {
      const valid = (await tx.query(`SELECT p.key FROM permissions p JOIN features f ON f.app_id=p.app_id AND f.key=p.feature_key WHERE p.app_id=$1 AND p.active AND f.active AND p.key IN (SELECT jsonb_array_elements_text($2::jsonb))`, [appId, JSON.stringify(functions)])).rows.map(r => r.key);
      const unknown = functions.filter(f => !valid.includes(f));
      if (unknown.length) throw new BadRequestException('Funzioni non apribili per questa app: ' + unknown.join(', '));
      await tx.query('UPDATE applications SET open_registration=$2,open_registration_functions=$3::jsonb,open_registration_daily_cap=$4,open_registration_retention_months=COALESCE($5::int,open_registration_retention_months) WHERE id=$1', [appId, b.enabled, JSON.stringify(functions), b.dailyCap, b.retentionMonths ?? null]);
      // I ruoli Ospite già creati seguono subito la nuova scelta.
      for (const role of (await tx.query('SELECT id FROM roles WHERE app_id=$1 AND open_guest', [appId])).rows) await syncGuestPermissions(tx, role.id, appId, functions);
      await audit(tx as any, actor, 'open_registration.config', appId, { enabled: b.enabled, functions, dailyCap: b.dailyCap, retentionMonths: b.retentionMonths ?? null });
    });
    return this.getConfig(appId);
  }

  async people(appId: string, query: { installationId?: string; search?: string; page?: number }, actor: string) {
    parse(key, appId);
    await this.app(appId);
    const q = parse(z.object({ installationId: uuid.optional(), search: z.string().max(100).default(''), page: z.coerce.number().int().min(1).max(100000).default(1) }).strict(), query);
    const from = `FROM open_identities oi JOIN identities u ON u.subject=oi.subject JOIN local_links lk ON lk.subject=oi.subject JOIN installations i ON i.id=lk.installation_id AND i.app_id=oi.app_id JOIN customers c ON c.id=i.customer_id
      WHERE oi.app_id=$1 AND ($2::uuid IS NULL OR i.id=$2::uuid) AND ($3='' OR position(lower($3) in lower(u.display_name))>0)`;
    const args = [appId, q.installationId ?? null, q.search];
    const [rows, count] = await Promise.all([
      this.db.query(`SELECT oi.subject,oi.local_user_id AS "localUserId",u.display_name AS "displayName",oi.phone_cipher,oi.blocked,oi.created_at AS "createdAt",oi.last_seen_at AS "lastSeenAt",i.id AS "installationId",i.domain,c.id AS "customerId",c.name AS "customerName"
        ${from} ORDER BY lower(u.display_name),oi.subject LIMIT 50 OFFSET $4`, [...args, (q.page - 1) * 50]),
      this.db.query(`SELECT count(*)::int AS total ${from}`, args),
    ]);
    // Registro degli accessi ai nomi: chi ha cercato cosa e quanti nomi ha visto (mai i nomi né i numeri).
    await this.db.transaction(tx => audit(tx as any, actor, 'open_registration.people.view', appId, { search: q.search, page: q.page, installationId: q.installationId ?? null, shown: rows.length, total: count[0].total }));
    return { items: rows.map(({ phone_cipher, ...r }: any) => ({ ...r, phoneMasked: maskPhone(unseal(phone_cipher)) })), total: count[0].total, page: q.page };
  }

  private async person(appId: string, subject: string) {
    parse(key, appId); parse(z.string().uuid(), subject);
    const [p] = await this.db.query('SELECT subject,phone_hash,phone_cipher FROM open_identities WHERE subject=$1 AND app_id=$2', [subject, appId]);
    if (!p) throw new NotFoundException('Persona non trovata');
    return p;
  }

  async setBlocked(appId: string, subject: string, body: unknown, actor: string) {
    const b = parse(blockSchema, body);
    await this.person(appId, subject);
    await this.db.transaction(tx => audit(tx as any, actor, 'open_registration.block.requested', subject, { appId, blocked: b.blocked }));
    // Prima il provider (chiude le sessioni), poi i dati: se fallisce il provider non resta una persona a metà.
    const provider = async () => {
      const user = (await this.identities.request(`/users/${encodeURIComponent(subject)}`)).body;
      await this.identities.request(`/users/${encodeURIComponent(subject)}`, 'PUT', { ...user, enabled: !b.blocked });
      if (b.blocked) await this.identities.request(`/users/${encodeURIComponent(subject)}/logout`, 'POST');
    };
    if (b.blocked) await provider();
    await this.db.transaction(async tx => {
      const checkSeats = b.blocked ? null : await guardSubjectSeats(tx, subject);
      await tx.query('UPDATE open_identities SET blocked=$2 WHERE subject=$1', [subject, b.blocked]);
      await tx.query('UPDATE identities SET enabled=$2 WHERE subject=$1', [subject, !b.blocked]);
      if (b.blocked) await tx.query('UPDATE open_devices SET revoked_at=now() WHERE subject=$1 AND revoked_at IS NULL', [subject]);
      await audit(tx as any, actor, b.blocked ? 'open_registration.block' : 'open_registration.unblock', subject, { appId });
      // Sblocco: i posti del piano si controllano prima di riaprire l'accesso nel provider.
      if (checkSeats) { await checkSeats(); await provider(); }
    });
    return { subject, blocked: b.blocked };
  }

  /** Funzioni date alla singola persona (EUL-2478) e chi le ha date, per ogni cliente in cui è registrata. */
  async personFunctions(appId: string, subject: string) {
    await this.person(appId, subject);
    const rows = await this.db.query(
      `SELECT DISTINCT c.id AS "customerId",c.name AS "customerName",g.permission_key AS key,g.granted_by AS "grantedBy",g.granted_at AS "grantedAt"
       FROM local_links lk JOIN installations i ON i.id=lk.installation_id AND i.app_id=$2 JOIN customers c ON c.id=i.customer_id
       LEFT JOIN open_identity_functions g ON g.subject=lk.subject AND g.customer_id=c.id
       WHERE lk.subject=$1 ORDER BY c.name,c.id,g.permission_key`, [subject, appId]);
    type Customer = { customerId: string; customerName: string; functions: { key: string; grantedBy: string; grantedAt: string }[] };
    const customers = new Map<string, Customer>();
    for (const r of rows) {
      const c: Customer = customers.get(r.customerId) ?? { customerId: r.customerId, customerName: r.customerName, functions: [] };
      if (r.key) c.functions.push({ key: r.key, grantedBy: r.grantedBy, grantedAt: r.grantedAt });
      customers.set(r.customerId, c);
    }
    const catalog = await this.db.query(`SELECT p.key,p.name FROM permissions p JOIN features f ON f.app_id=p.app_id AND f.key=p.feature_key WHERE p.app_id=$1 AND p.active AND f.active ORDER BY p.name,p.key`, [appId]);
    return { subject, available: catalog.filter((p: any) => !isPlatformFunction(p.key)), customers: [...customers.values()] };
  }

  async setPersonFunctions(appId: string, subject: string, body: unknown, actor: string) {
    const b = parse(grantSchema, body);
    await this.person(appId, subject);
    const functions = [...new Set(b.functions)];
    await this.db.transaction(async tx => {
      // La riga della persona serializza due modifiche insieme.
      await tx.query('SELECT 1 FROM open_identities WHERE subject=$1 FOR UPDATE', [subject]);
      const linked = (await tx.query('SELECT 1 FROM local_links lk JOIN installations i ON i.id=lk.installation_id WHERE lk.subject=$1 AND i.customer_id=$2 AND i.app_id=$3', [subject, b.customerId, appId])).rows.length;
      if (!linked) throw new NotFoundException('Persona non registrata presso questo cliente');
      const valid = (await tx.query(`SELECT p.key FROM permissions p JOIN features f ON f.app_id=p.app_id AND f.key=p.feature_key WHERE p.app_id=$1 AND p.active AND f.active AND p.key IN (SELECT jsonb_array_elements_text($2::jsonb))`, [appId, JSON.stringify(functions)])).rows.map(r => r.key);
      const refused = functions.filter(f => !valid.includes(f) || isPlatformFunction(f));
      if (refused.length) throw new BadRequestException('Funzioni non assegnabili: ' + refused.join(', '));
      const current: string[] = (await tx.query('SELECT permission_key FROM open_identity_functions WHERE subject=$1 AND customer_id=$2', [subject, b.customerId])).rows.map(r => r.permission_key);
      const added = functions.filter(f => !current.includes(f)).sort(), removed = current.filter(f => !functions.includes(f)).sort();
      for (const f of removed) await tx.query('DELETE FROM open_identity_functions WHERE subject=$1 AND customer_id=$2 AND permission_key=$3', [subject, b.customerId, f]);
      for (const f of added) await tx.query('INSERT INTO open_identity_functions(subject,customer_id,app_id,permission_key,granted_by) VALUES($1,$2,$3,$4,$5)', [subject, b.customerId, appId, f, actor]);
      if (added.length || removed.length) await audit(tx as any, actor, 'open_registration.functions', subject, { appId, customerId: b.customerId, added, removed });
    });
    return this.personFunctions(appId, subject);
  }

  /** Cancella identità e numero: dal provider, da Connect e dalle sfide pendenti. Non si torna indietro. */
  async remove(appId: string, subject: string, actor: string) { return this.erase(appId, subject, actor, 'admin'); }

  /** «Cancella i miei dati»: la persona, dal suo dispositivo, toglie identità, numero e dispositivi. Risponde 401 se il token non vale. */
  async forget(body: unknown) {
    const b = parse(logoutSchema, body);
    const d = (await this.db.query('SELECT subject,app_id FROM open_devices WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', [hash(b.deviceToken)]))[0];
    if (!d) throw new UnauthorizedException('Dispositivo non riconosciuto');
    return this.erase(d.app_id, d.subject, 'open-registration:self', 'self');
  }

  private async erase(appId: string, subject: string, actor: string, reason: 'admin' | 'self' | 'inactive') {
    const p = await this.person(appId, subject);
    await this.db.transaction(tx => audit(tx as any, actor, 'open_registration.delete.requested', subject, { appId, reason }));
    await this.identities.removeOpenUser(subject);
    // Numero nel formato dell'invio WhatsApp: serve per trovare invii, eventi e consegne rimasti da prima della sostituzione immediata.
    let recipient: string | null = null;
    try { recipient = whatsappRecipient(unseal(p.phone_cipher)); } catch { recipient = null; }
    await this.db.transaction(async tx => {
      await tx.query('DELETE FROM open_challenges WHERE app_id=$1 AND phone_hash=$2', [appId, p.phone_hash]);
      await tx.query('DELETE FROM open_send_log WHERE app_id=$1 AND phone_hash=$2', [appId, p.phone_hash]);
      if (recipient) {
        const stale = `SELECT id FROM events WHERE kind='message.sent' AND payload->>'recipientId'=$1 AND payload->>'outboxId' IN (SELECT id::text FROM outbox WHERE system_purpose=$2)`;
        await tx.query(`DELETE FROM deliveries WHERE event_id IN (${stale})`, [recipient, SYSTEM_PURPOSE]);
        await tx.query(`DELETE FROM events WHERE id IN (${stale})`, [recipient, SYSTEM_PURPOSE]);
        // Gli ack di un codice portano l'id del messaggio `true_<numero>@c.us_<chiave>` (EUL-2253): si trovano con la chiave
        // dell'invio, o con il numero e la chiave di un qualunque codice. Prima dell'outbox, che ne conserva la chiave.
        const staleAck = `SELECT e.id FROM events e WHERE e.kind='message.ack' AND EXISTS (SELECT 1 FROM outbox o WHERE o.system_purpose=$2 AND o.provider_id IS NOT NULL AND length(substring(o.provider_id from '[^_]*$'))>=8 AND e.payload::text LIKE '%'||substring(o.provider_id from '[^_]*$')||'%' AND (o.payload->>'to'=$1 OR o.provider_id LIKE '%'||$1||'%' OR e.payload::text LIKE '%'||$1||'%'))`;
        await tx.query(`DELETE FROM deliveries WHERE event_id IN (${staleAck})`, [recipient, SYSTEM_PURPOSE]);
        await tx.query(`DELETE FROM events WHERE id IN (${staleAck})`, [recipient, SYSTEM_PURPOSE]);
        await tx.query(`DELETE FROM outbox WHERE system_purpose=$2 AND (payload->>'to'=$1 OR provider_id LIKE '%'||$1||'%')`, [recipient, SYSTEM_PURPOSE]);
      }
      for (const table of ['open_devices', 'notifications', 'assignments', 'app_access_revocations', 'local_links', 'app_local_users', 'memberships', 'open_identities', 'identities'])
        await tx.query(`DELETE FROM ${table} WHERE subject=$1`, [subject]);
      // Il registro tecnico non deve ricordare che la persona usava l'app: restano solo le righe di cancellazione.
      await tx.query(`DELETE FROM audit WHERE target=$1 AND action LIKE 'open_registration.%' AND action NOT LIKE 'open_registration.delete%'`, [subject]);
      await audit(tx as any, actor, 'open_registration.delete', subject, { appId, reason });
    });
    return { removed: true };
  }
}
