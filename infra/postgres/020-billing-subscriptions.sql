-- Gateway pagamenti, parte 2 (docs/PAGAMENTI.md § 4-7): pagamenti avviati, abbonamenti, eventi Stripe.

-- Gli eventi verso le app non sono più solo WhatsApp: un evento di pagamento non ha sessione.
ALTER TABLE events ALTER COLUMN session_id DROP NOT NULL;

-- Indirizzo a cui il prodotto riceve gli eventi di pagamento, uno per deployment (sorgente).
ALTER TABLE connect_sources ADD COLUMN IF NOT EXISTS billing_webhook_url text;
ALTER TABLE connect_sources ADD COLUMN IF NOT EXISTS billing_webhook_secret_cipher text;
-- Endpoint creati da Connect per le installazioni di una sorgente, a partire dall'indirizzo qui sopra.
ALTER TABLE webhook_endpoints ADD COLUMN IF NOT EXISTS billing_source_id text;

CREATE TABLE IF NOT EXISTS billing_checkouts (
 id text PRIMARY KEY,
 source_id text NOT NULL,
 app_id text NOT NULL REFERENCES applications(id),
 activation_request_id uuid,
 customer_id uuid REFERENCES customers(id),
 local_tenant_id text,
 plan text NOT NULL,
 cycle text NOT NULL CHECK(cycle IN ('month','year')),
 addons jsonb NOT NULL DEFAULT '[]'::jsonb,
 stripe_session_id text UNIQUE,
 url text,
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','completed','expired')),
 idempotency_key text NOT NULL,
 request_hash text NOT NULL,
 expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(source_id,idempotency_key),
 CHECK((activation_request_id IS NULL) <> (customer_id IS NULL))
);

-- Un abbonamento Stripe = una riga. customer_id resta vuoto finché l'attivazione di un cliente nuovo non è completata.
CREATE TABLE IF NOT EXISTS billing_subscriptions (
 id uuid PRIMARY KEY,
 app_id text NOT NULL REFERENCES applications(id),
 source_id text NOT NULL,
 checkout_id text REFERENCES billing_checkouts(id),
 customer_id uuid REFERENCES customers(id),
 local_tenant_id text,
 installation_id uuid REFERENCES installations(id),
 stripe_customer_id text,
 stripe_subscription_id text NOT NULL UNIQUE,
 status text NOT NULL,
 access boolean NOT NULL DEFAULT false,
 plan text,
 cycle text,
 addons jsonb NOT NULL DEFAULT '[]'::jsonb,
 current_period_end timestamptz,
 cancel_at_period_end boolean NOT NULL DEFAULT false,
 last_payment jsonb,
 version integer NOT NULL DEFAULT 0,
 activation_state text NOT NULL DEFAULT 'not_needed' CHECK(activation_state IN ('not_needed','pending','done','needs_admin')),
 activation_error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
-- Un solo abbonamento vivo per azienda e app.
CREATE UNIQUE INDEX IF NOT EXISTS billing_subscriptions_live ON billing_subscriptions(customer_id,app_id) WHERE customer_id IS NOT NULL AND status NOT IN ('canceled','incomplete_expired');

-- Eventi Stripe già visti: Stripe può mandare lo stesso evento più volte.
CREATE TABLE IF NOT EXISTS billing_stripe_events (
 id text PRIMARY KEY,
 type text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),
 processed_at timestamptz,
 error text
);

-- Risposte già date alle scritture del prodotto (Idempotency-Key) diverse dal pagamento: cambio piano.
CREATE TABLE IF NOT EXISTS billing_requests (
 source_id text NOT NULL,
 idempotency_key text NOT NULL,
 kind text NOT NULL,
 request_hash text NOT NULL,
 response jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(source_id,idempotency_key)
);
