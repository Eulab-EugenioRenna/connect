-- Una persona può avere più numeri WhatsApp sul suo account (per esempio uno per attività).
-- Ogni app ne usa al massimo uno alla volta: lo controlla l'API, sotto lo stesso lock delle connessioni.
DROP INDEX IF EXISTS wa_one_owner;
CREATE INDEX IF NOT EXISTS wa_sessions_owner ON wa_sessions(owner_subject) WHERE closed_at IS NULL AND owner_subject IS NOT NULL;
-- Per un numero di una persona, installation_id è solo l'appoggio tecnico dell'archivio (021): più numeri possono
-- appoggiarsi alla stessa app. Resta una sola connessione aperta per app tra quelle senza proprietario (numero dell'attività).
DROP INDEX IF EXISTS wa_one_installation;
CREATE UNIQUE INDEX IF NOT EXISTS wa_one_installation ON wa_sessions(installation_id) WHERE closed_at IS NULL AND owner_subject IS NULL;
