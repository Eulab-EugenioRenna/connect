-- Additive, replayable. Existing event producers and webhook workers keep their tables and wire format.
CREATE TABLE IF NOT EXISTS n8n_subscriptions (
 endpoint_id uuid PRIMARY KEY REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
 connection_id uuid REFERENCES n8n_connections(id) ON DELETE SET NULL,
 event_kinds text[] NOT NULL CHECK(cardinality(event_kinds)>0),
 include_own_messages boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS n8n_subscriptions_connection ON n8n_subscriptions(connection_id);
CREATE INDEX IF NOT EXISTS n8n_events_connections_archive ON n8n_connections(archive_id) WHERE revoked_at IS NULL AND scopes ? 'n8n.events';

-- Poll uses an archive-local counter protected by a transactional row lock. Unlike a sequence,
-- position N+1 cannot be visible before N has committed, even when producers commit out of order.
-- Deleting an event by normal retention/privacy cleanup also deletes its index entry.
CREATE TABLE IF NOT EXISTS n8n_event_offsets (
 archive_id uuid PRIMARY KEY REFERENCES wa_archives(id) ON DELETE CASCADE,
 position bigint NOT NULL CHECK(position>0)
);
CREATE TABLE IF NOT EXISTS n8n_poll_events (
 archive_id uuid NOT NULL REFERENCES n8n_event_offsets(archive_id) ON DELETE CASCADE,
 position bigint NOT NULL,
 event_id uuid NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
 connection_ids uuid[] NOT NULL,
 PRIMARY KEY(archive_id,position)
);

CREATE OR REPLACE FUNCTION n8n_event_archive(p_session uuid,p_payload jsonb) RETURNS uuid LANGUAGE sql STABLE AS $$
 SELECT s.archive_id FROM wa_sessions s
 WHERE s.id=p_session AND NOT s.delete_requested
   AND (NOT (p_payload ? 'archiveId') OR s.archive_id::text=p_payload->>'archiveId')
$$;

CREATE OR REPLACE FUNCTION n8n_accepts_event(p_kind text,p_payload jsonb,p_kinds text[],p_own boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT COALESCE(p_kind=ANY(p_kinds)
   AND (p_kind NOT IN ('message.received','message.interactive_response')
     OR (p_payload->>'direction'='in' AND p_payload->'fromMe'='false'::jsonb)
     OR (p_own AND p_payload->>'direction'='out' AND p_payload->'fromMe'='true'::jsonb))
   AND NOT (p_kind='message.received' AND 'message.interactive_response'=ANY(p_kinds)
     AND COALESCE(p_payload->>'kind'='interactive_response' AND p_payload->>'direction'='in'
       AND length(p_payload->'body'->>'selectedButtonId')>0,false)),false)
$$;

CREATE OR REPLACE FUNCTION n8n_record_poll_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_archive uuid; event_position bigint; listeners uuid[];
BEGIN
 IF NOT n8n_accepts_event(NEW.kind,NEW.payload,ARRAY['message.received'],false) THEN RETURN NULL; END IF;
 event_archive:=n8n_event_archive(NEW.session_id,NEW.payload);
 IF event_archive IS NULL THEN RETURN NULL; END IF;
 SELECT array_agg(c.id) INTO listeners FROM n8n_connections c WHERE c.archive_id=event_archive
   AND c.scopes ? 'n8n.events' AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()
   AND wa_serves(NEW.session_id,c.installation_id);
 IF listeners IS NULL THEN RETURN NULL; END IF;
 INSERT INTO n8n_event_offsets(archive_id,position) VALUES(event_archive,1)
 ON CONFLICT(archive_id) DO UPDATE SET position=n8n_event_offsets.position+1
 RETURNING position INTO event_position;
 INSERT INTO n8n_poll_events(archive_id,position,event_id,connection_ids) VALUES(event_archive,event_position,NEW.id,listeners);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS n8n_record_poll_event ON events;
CREATE TRIGGER n8n_record_poll_event AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION n8n_record_poll_event();

-- Share the subscription/lifecycle gates between enqueue and the runner's attempt-time check.
CREATE OR REPLACE FUNCTION n8n_webhook_connection(p_endpoint uuid,p_event uuid)
RETURNS SETOF n8n_connections LANGUAGE sql VOLATILE AS $$
 SELECT c.* FROM n8n_subscriptions s JOIN n8n_connections c ON c.id=s.connection_id
 JOIN webhook_endpoints w ON w.id=s.endpoint_id JOIN events e ON e.id=p_event
 WHERE s.endpoint_id=p_endpoint AND s.deleted_at IS NULL AND w.enabled
  AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() AND c.scopes ? 'n8n.events'
  AND c.installation_id=w.installation_id AND wa_serves(e.session_id,c.installation_id)
  AND wa_archive_serves(c.archive_id,c.installation_id)
  AND n8n_event_archive(e.session_id,e.payload)=c.archive_id
  AND n8n_accepts_event(e.kind,e.payload,s.event_kinds,s.include_own_messages)
$$;

-- Existing producers fan out to all WhatsApp webhooks for the installation. Apply the extra gates
-- only to n8n endpoints before enqueue. Serialize repeated fanout for the same endpoint/event by
-- locking the connection row; non-n8n fanout and its existing uniqueness rule are unchanged.
CREATE OR REPLACE FUNCTION n8n_filter_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE connection uuid;
BEGIN
 SELECT connection_id INTO connection FROM n8n_subscriptions WHERE endpoint_id=NEW.endpoint_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 PERFORM 1 FROM n8n_connections WHERE id=connection FOR NO KEY UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF NOT EXISTS (SELECT 1 FROM n8n_webhook_connection(NEW.endpoint_id,NEW.event_id))
  OR EXISTS (SELECT 1 FROM deliveries WHERE endpoint_id=NEW.endpoint_id AND event_id=NEW.event_id)
 THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS n8n_filter_delivery ON deliveries;
CREATE TRIGGER n8n_filter_delivery BEFORE INSERT ON deliveries FOR EACH ROW EXECUTE FUNCTION n8n_filter_delivery();

CREATE OR REPLACE FUNCTION n8n_revoke_subscriptions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE n8n_subscriptions SET deleted_at=clock_timestamp()
 WHERE connection_id=NEW.id AND deleted_at IS NULL;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS n8n_revoke_subscriptions ON n8n_connections;
CREATE TRIGGER n8n_revoke_subscriptions AFTER UPDATE OF revoked_at ON n8n_connections
FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION n8n_revoke_subscriptions();

-- Keep an endpoint tombstone for existing delivery references. A queued job will see the endpoint
-- disabled; cancellation also keeps the runner from re-enqueueing its pending attempts.
CREATE OR REPLACE FUNCTION n8n_disable_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE webhook_endpoints SET enabled=false WHERE id=OLD.endpoint_id AND enabled;
 UPDATE deliveries SET state='cancelled' WHERE endpoint_id=OLD.endpoint_id AND state IN ('queued','retrying');
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS n8n_disable_endpoint_on_retire ON n8n_subscriptions;
CREATE TRIGGER n8n_disable_endpoint_on_retire AFTER UPDATE OF deleted_at,connection_id ON n8n_subscriptions
FOR EACH ROW WHEN ((OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
                OR (OLD.connection_id IS NOT NULL AND NEW.connection_id IS NULL))
EXECUTE FUNCTION n8n_disable_endpoint();

-- The legacy webhook API can toggle enabled. Never let it re-enable a retired n8n endpoint.
CREATE OR REPLACE FUNCTION n8n_guard_endpoint_enable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (
  SELECT 1 FROM n8n_subscriptions s LEFT JOIN n8n_connections c ON c.id=s.connection_id
  WHERE s.endpoint_id=NEW.id AND (s.deleted_at IS NOT NULL OR c.id IS NULL
    OR c.revoked_at IS NOT NULL OR c.expires_at<=clock_timestamp() OR NOT (c.scopes ? 'n8n.events'))
 ) THEN NEW.enabled:=false; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS n8n_guard_endpoint_enable ON webhook_endpoints;
CREATE TRIGGER n8n_guard_endpoint_enable BEFORE UPDATE OF enabled ON webhook_endpoints
FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION n8n_guard_endpoint_enable();
