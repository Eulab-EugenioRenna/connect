-- Additive: old outbox rows retain NULL n8n ownership. Keep the owner marker even if the connection is deleted.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS n8n_connection_id uuid;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS n8n_connection_revision integer;
ALTER TABLE n8n_connections ADD COLUMN IF NOT EXISTS daily_send_limit integer NOT NULL DEFAULT 200 CHECK (daily_send_limit >= 0);

-- Outbox retention can delete a cancelled/uncertain row as soon as a later command succeeds.
-- Keep the idempotency receipt and quota entry for the connection's lifetime, without a copy of the message.
CREATE TABLE IF NOT EXISTS n8n_message_commands (
 connection_id uuid NOT NULL REFERENCES n8n_connections(id) ON DELETE CASCADE,
 command_key text NOT NULL,
 outbox_id uuid NOT NULL UNIQUE,
 request_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 final_receipt jsonb,
 PRIMARY KEY(connection_id,command_key)
);
CREATE INDEX IF NOT EXISTS n8n_message_commands_daily ON n8n_message_commands(connection_id,created_at);

CREATE OR REPLACE FUNCTION preserve_n8n_message_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.n8n_connection_id IS NOT NULL THEN
  UPDATE n8n_message_commands SET final_receipt=jsonb_build_object(
   'id',OLD.id,'session_id',OLD.session_id,'state',
   CASE OLD.state WHEN 'queued' THEN 'cancelled' WHEN 'sending' THEN 'uncertain' ELSE OLD.state END,
   'provider_id',OLD.provider_id,'error',
   CASE OLD.state WHEN 'queued' THEN 'session_removed' WHEN 'sending' THEN 'delivery_unconfirmed' ELSE OLD.error END,
   'created_at',OLD.created_at)
   WHERE outbox_id=OLD.id;
 END IF;
 RETURN OLD;
END;
$$;
CREATE OR REPLACE TRIGGER n8n_message_receipt_before_delete
 BEFORE DELETE ON outbox FOR EACH ROW
 WHEN (OLD.n8n_connection_id IS NOT NULL)
 EXECUTE FUNCTION preserve_n8n_message_receipt();
