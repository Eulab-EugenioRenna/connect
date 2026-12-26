-- Additiva e rieseguibile: solo una tabella nuova. Nessun dato esistente viene letto o riscritto.
-- «Connessione n8n»: credenziale dedicata, legata a una persona reale (actor), a un'installazione e a un numero (archivio).
-- Il segreto non è conservato: solo il suo hash. I diritti dell'autore si ricontrollano a ogni uso (n8n/connection.service.ts).
CREATE TABLE IF NOT EXISTS n8n_connections (
 id uuid PRIMARY KEY,
 installation_id uuid NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
 app_id text NOT NULL REFERENCES applications(id),
 archive_id uuid NOT NULL REFERENCES wa_archives(id) ON DELETE CASCADE,
 actor text NOT NULL,
 label text NOT NULL DEFAULT '',
 scopes jsonb NOT NULL CHECK(jsonb_typeof(scopes)='array' AND jsonb_array_length(scopes)>0),
 secret_hash text NOT NULL,
 revision integer NOT NULL DEFAULT 1,
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 revoked_by text,
 rotated_at timestamptz,
 last_used_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS n8n_connections_installation ON n8n_connections(installation_id,created_at);
