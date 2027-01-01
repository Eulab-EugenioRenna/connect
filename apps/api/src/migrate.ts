import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { Database } from './database.js';
const database = new Database();
try {
  await database.transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(901271)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='001'")).rowCount) {
      await db.query(await readFile('infra/postgres/001-connect.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('001')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='002'")).rowCount) {
      await db.query(await readFile('infra/postgres/002-admin.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('002')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='003'")).rowCount) {
      await db.query(await readFile('infra/postgres/003-wordpress-users.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('003')");
    }

    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='004'")).rowCount) {
      await db.query(await readFile('infra/postgres/004-function-sources.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('004')");
    }

    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='005'")).rowCount) {
      await db.query(await readFile('infra/postgres/005-wordpress-guardian.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('005')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='006'")).rowCount) {
      await db.query(await readFile('infra/postgres/006-notifications.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('006')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='007'")).rowCount) {
      await db.query(await readFile('infra/postgres/007-whatsapp-bots.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('007')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='008'")).rowCount) {
      await db.query(await readFile('infra/postgres/008-whatsapp-realtime.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('008')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='009'")).rowCount) {
      await db.query(await readFile('infra/postgres/009-whatsapp-unlocked.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('009')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='010'")).rowCount) {
      await db.query(await readFile('infra/postgres/010-team-delegation.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('010')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='011'")).rowCount) {
      await db.query(await readFile('infra/postgres/011-app-onboarding.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('011')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='012'")).rowCount) {
      await db.query(await readFile('infra/postgres/012-onboarding-recovery.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('012')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='013'")).rowCount) {
      await db.query(await readFile('infra/postgres/013-onboarding-presenters.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('013')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='014'")).rowCount) {
      await db.query(await readFile('infra/postgres/014-delegated-accounts.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('014')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='015'")).rowCount) {
      await db.query(await readFile('infra/postgres/015-automation-delegations.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('015')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='016'")).rowCount) {
      await db.query(await readFile('infra/postgres/016-whatsapp-link-code.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('016')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='017'")).rowCount) {
      await db.query(await readFile('infra/postgres/017-outbox-verified-retry.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('017')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='018'")).rowCount) {
      await db.query(await readFile('infra/postgres/018-whatsapp-history-per-number.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('018')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='019'")).rowCount) {
      await db.query(await readFile('infra/postgres/019-billing.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('019')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='020'")).rowCount) {
      await db.query(await readFile('infra/postgres/020-billing-subscriptions.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('020')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='021'")).rowCount) {
      await db.query(await readFile('infra/postgres/021-whatsapp-condivisa.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('021')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='022'")).rowCount) {
      await db.query(await readFile('infra/postgres/022-billing-pausa.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('022')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='023'")).rowCount) {
      await db.query(await readFile('infra/postgres/023-whatsapp-piu-numeri.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('023')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='024'")).rowCount) {
      await db.query(await readFile('infra/postgres/024-registrazione-aperta.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('024')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='025'")).rowCount) {
      await db.query(await readFile('infra/postgres/025-registrazione-aperta-limiti.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('025')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='026'")).rowCount) {
      await db.query(await readFile('infra/postgres/026-registrazione-aperta-conservazione.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('026')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='027'")).rowCount) {
      await db.query(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('027')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='028'")).rowCount) {
      await db.query(await readFile('infra/postgres/028-n8n-subscriptions.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('028')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='029'")).rowCount) {
      await db.query(await readFile('infra/postgres/029-n8n-message-commands.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('029')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='030'")).rowCount) {
      await db.query(await readFile('infra/postgres/030-funzioni-identita-e-verifica-in-entrata.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('030')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='031'")).rowCount) {
      await db.query(await readFile('infra/postgres/031-posti-piano.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('031')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='032'")).rowCount) {
      await db.query(await readFile('infra/postgres/032-verifica-in-entrata-nome.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('032')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='033'")).rowCount) {
      await db.query(await readFile('infra/postgres/033-scadenza-credenziali.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('033')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='034'")).rowCount) {
      await db.query(await readFile('infra/postgres/034-whatsapp-gruppi.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('034')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='035'")).rowCount) {
      await db.query(await readFile('infra/postgres/035-verifica-in-entrata-numeri.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('035')");
    }
    if (!(await db.query("SELECT 1 FROM schema_migrations WHERE version='036'")).rowCount) {
      await db.query(await readFile('infra/postgres/036-n8n-billing.sql','utf8'));
      await db.query("INSERT INTO schema_migrations(version) VALUES('036')");
    }
  });
  console.log('Migrazioni verificate (ultima: 036)');
} finally { await database.onModuleDestroy(); }
