-- EUL-2478. Additiva: senza righe in queste tabelle nulla cambia.

-- Funzioni date dall'admin a UNA identità della registrazione aperta, per un cliente. Chi si registra non ne riceve.
CREATE TABLE IF NOT EXISTS open_identity_functions (
 subject text NOT NULL REFERENCES open_identities(subject) ON DELETE CASCADE,
 customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 app_id text NOT NULL,
 permission_key text NOT NULL,
 granted_by text NOT NULL,
 granted_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(subject,customer_id,permission_key),
 FOREIGN KEY(app_id,permission_key) REFERENCES permissions(app_id,key) ON DELETE CASCADE
);

-- Verifica in entrata da WhatsApp: spenta finché l'admin non accende un'installazione scegliendo il numero che riceve.
CREATE TABLE IF NOT EXISTS inbound_verification_settings (
 installation_id uuid PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT false,
 session_id uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
 hourly_limit integer NOT NULL DEFAULT 300 CHECK(hourly_limit BETWEEN 1 AND 5000),
 updated_at timestamptz NOT NULL DEFAULT now()
);

-- Codici monouso: solo l'hash; il numero di chi ha scritto è cifrato e si cancella alla consegna o alla scadenza.
CREATE TABLE IF NOT EXISTS inbound_verifications (
 id uuid PRIMARY KEY,
 installation_id uuid NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
 session_id uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
 code_hash text NOT NULL UNIQUE,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','received','number_hidden','consumed')),
 phone_cipher text,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 received_at timestamptz
);
CREATE INDEX IF NOT EXISTS inbound_verifications_installation ON inbound_verifications(installation_id,created_at);
