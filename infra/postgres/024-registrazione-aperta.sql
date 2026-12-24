-- Registrazione aperta con il telefono (EUL-2214, piano EUL-2201).
-- Spenta di default: con open_registration=false nulla cambia per le app già collegate.
ALTER TABLE applications ADD COLUMN IF NOT EXISTS open_registration boolean NOT NULL DEFAULT false;
-- Funzioni che l'app dichiara apribili e che l'admin ha scelto per l'Ospite (chiavi di permissions).
ALTER TABLE applications ADD COLUMN IF NOT EXISTS open_registration_functions jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Tetto giornaliero di codici inviati per app: lo applica il verificatore (figlio B), qui è solo salvato.
ALTER TABLE applications ADD COLUMN IF NOT EXISTS open_registration_daily_cap integer NOT NULL DEFAULT 50 CHECK(open_registration_daily_cap BETWEEN 0 AND 100000);

-- Ruolo «Ospite» di un cliente per un'app: uno solo, contiene soltanto le funzioni apribili.
ALTER TABLE roles ADD COLUMN IF NOT EXISTS open_guest boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS roles_one_open_guest ON roles(customer_id,app_id) WHERE open_guest;

-- Identità aperta: una per (app, telefono). Il numero non è mai in chiaro: hash con chiave (ricerca) e cifrato (elenco accoglienza).
CREATE TABLE IF NOT EXISTS open_identities (
 subject text PRIMARY KEY REFERENCES identities(subject) ON DELETE CASCADE,
 app_id text NOT NULL REFERENCES applications(id),
 local_user_id text NOT NULL,
 phone_hash text NOT NULL,
 phone_cipher text NOT NULL,
 blocked boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz,
 UNIQUE(app_id,phone_hash),
 UNIQUE(app_id,local_user_id)
);

-- Sfide di verifica: codice solo come hash, scadenza, tentativi, monouso.
CREATE TABLE IF NOT EXISTS open_challenges (
 id uuid PRIMARY KEY,
 app_id text NOT NULL REFERENCES applications(id),
 installation_id uuid NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
 phone_hash text NOT NULL,
 phone_cipher text NOT NULL,
 display_name text NOT NULL,
 code_hash text NOT NULL,
 attempts integer NOT NULL DEFAULT 0,
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS open_challenges_expiry ON open_challenges(expires_at);
CREATE INDEX IF NOT EXISTS open_challenges_phone ON open_challenges(app_id,phone_hash,created_at DESC);

-- Token del dispositivo (180 giorni, revocabile): solo l'hash, legato a identità, app e installazione.
CREATE TABLE IF NOT EXISTS open_devices (
 id uuid PRIMARY KEY,
 token_hash text NOT NULL UNIQUE,
 subject text NOT NULL REFERENCES open_identities(subject) ON DELETE CASCADE,
 app_id text NOT NULL REFERENCES applications(id),
 installation_id uuid NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 last_used_at timestamptz,
 revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS open_devices_subject ON open_devices(subject);
