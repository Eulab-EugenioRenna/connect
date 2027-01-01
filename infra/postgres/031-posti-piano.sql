-- Posti del piano (EUL-2729, docs/PAGAMENTI.md § 3.1). Additiva: senza limits.users nulla cambia.

-- limits.users per piano, scritto insieme al segno di pubblicazione: la bozza dichiarata dal prodotto non conta.
ALTER TABLE billing_catalogs ADD COLUMN IF NOT EXISTS published_user_limits jsonb NOT NULL DEFAULT '{}'::jsonb;
-- Piano richiesto a Stripe e non ancora applicato (pagamento da confermare).
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS pending_plan text;
-- Cambio piano in corso: tiene il limite del piano richiesto finché Stripe non ha risposto.
ALTER TABLE billing_requests ADD COLUMN IF NOT EXISTS customer_id uuid;
ALTER TABLE billing_requests ADD COLUMN IF NOT EXISTS app_id text;
ALTER TABLE billing_requests ADD COLUMN IF NOT EXISTS hold_plan text;
ALTER TABLE billing_requests ADD COLUMN IF NOT EXISTS held_at timestamptz;

-- Cataloghi già pubblicati: la dichiarazione uscita è quella della versione registrata dall'ultima pubblicazione
-- (la bozza in billing_catalogs può essere più nuova).
WITH published AS (
 SELECT c.app_id, CASE WHEN c.published_hash=c.hash THEN c.document ELSE
   (SELECT v.document->'billing' FROM catalogs v WHERE v.app_id=c.app_id AND v.document->>'version'=
     (SELECT a.detail->>'sourceVersion' FROM audit a WHERE a.action='billing.publish' AND a.target=c.app_id ORDER BY a.id DESC LIMIT 1)
    ORDER BY v.version DESC LIMIT 1) END AS document
 FROM billing_catalogs c WHERE c.published_at IS NOT NULL)
UPDATE billing_catalogs c SET published_user_limits=COALESCE(
  (SELECT jsonb_object_agg(p->>'key',p->'limits'->'users') FROM jsonb_array_elements(published.document->'plans') p WHERE p->'limits'->'users' IS NOT NULL),
  '{}'::jsonb)
 FROM published WHERE published.app_id=c.app_id;
