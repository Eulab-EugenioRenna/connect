-- Membri dei gruppi del numero collegato, in sola lettura. Additiva. Segue l'archivio: se si cancella lo storico, spariscono anche questi.
CREATE TABLE IF NOT EXISTS wa_groups(
 archive_id uuid NOT NULL REFERENCES wa_archives(id) ON DELETE CASCADE,
 chat_id text NOT NULL,
 name text,
 members jsonb NOT NULL DEFAULT '[]',
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(archive_id,chat_id)
);
