-- Una connessione WhatsApp appartiene alla persona che l'ha collegata e può servire più app EULAB.
-- L'app dove è nata resta la «casa» (wa_sessions.installation_id, archivio dei messaggi, bot);
-- le altre app della stessa persona la usano tramite wa_session_apps, ognuna con i suoi permessi,
-- i suoi webhook e le sue automazioni.
ALTER TABLE wa_sessions ADD COLUMN IF NOT EXISTS owner_subject text;
CREATE TABLE IF NOT EXISTS wa_session_apps (
 session_id uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
 installation_id uuid NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
 added_by text NOT NULL,
 added_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(session_id,installation_id)
);
CREATE INDEX IF NOT EXISTS wa_session_apps_installation ON wa_session_apps(installation_id);

-- Proprietario delle connessioni aperte: chi le ha collegate, se è una persona con una sola connessione aperta.
-- Le altre (collegate da un amministratore per il cliente, o più di una per la stessa persona) restano senza proprietario.
WITH first_connect AS (
 SELECT DISTINCT ON (target) target,actor FROM audit WHERE action='whatsapp.connect' ORDER BY target,id
), candidates AS (
 SELECT s.id,f.actor FROM wa_sessions s JOIN first_connect f ON f.target=s.id::text
 WHERE s.closed_at IS NULL AND s.owner_subject IS NULL AND f.actor !~ ':'
   AND EXISTS (SELECT 1 FROM identities i WHERE i.subject=f.actor AND i.enabled)
), single AS (
 SELECT actor FROM candidates GROUP BY actor HAVING count(*)=1
)
UPDATE wa_sessions s SET owner_subject=c.actor FROM candidates c JOIN single USING(actor) WHERE s.id=c.id;
CREATE UNIQUE INDEX IF NOT EXISTS wa_one_owner ON wa_sessions(owner_subject) WHERE closed_at IS NULL AND owner_subject IS NOT NULL;

-- La connessione serve questa installazione? (casa oppure app aggiunta)
CREATE OR REPLACE FUNCTION wa_serves(session uuid, installation uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS (SELECT 1 FROM wa_sessions s WHERE s.id=session AND s.installation_id=installation)
     OR EXISTS (SELECT 1 FROM wa_session_apps x WHERE x.session_id=session AND x.installation_id=installation)
$$;
-- L'archivio dei messaggi è leggibile da questa installazione? (suo, oppure di una connessione che usa)
CREATE OR REPLACE FUNCTION wa_archive_serves(archive uuid, installation uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS (SELECT 1 FROM wa_archives a WHERE a.id=archive AND a.installation_id=installation)
     OR EXISTS (SELECT 1 FROM wa_session_apps x JOIN wa_sessions s ON s.id=x.session_id WHERE s.archive_id=archive AND x.installation_id=installation)
$$;
