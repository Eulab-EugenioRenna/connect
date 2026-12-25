-- Registrazione aperta · verifica del telefono e antiabuso (EUL-2215). Solo aggiunte.
-- Registro degli invii del codice: serve a contare (per numero, IP, app; ora e giorno) e a far rispettare il tetto giornaliero.
-- Nessun dato in chiaro: numero e IP sono HMAC con la chiave del server, il codice non compare.
CREATE TABLE IF NOT EXISTS open_send_log (
 id bigserial PRIMARY KEY,
 app_id text NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
 phone_hash text NOT NULL,
 ip_hash text,
 channel text,
 cost_cents integer,
 confirmed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS open_send_log_app ON open_send_log(app_id,created_at DESC);
CREATE INDEX IF NOT EXISTS open_send_log_phone ON open_send_log(app_id,phone_hash,created_at DESC);
CREATE INDEX IF NOT EXISTS open_send_log_ip ON open_send_log(app_id,ip_hash,created_at DESC) WHERE ip_hash IS NOT NULL;

-- Invii di sistema (non di una persona): il codice di verifica spedito dalla sessione WhatsApp di Connect.
-- Il runner li autorizza solo finché la registrazione aperta dell'app è accesa e il codice non è scaduto.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS system_purpose text;
