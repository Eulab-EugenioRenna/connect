-- Gateway pagamenti (docs/PAGAMENTI.md). Il prodotto dichiara piani, addon e prezzi nella stessa
-- matrice delle funzioni; Connect li conserva qui e li pubblica su Stripe.
ALTER TABLE applications ADD COLUMN IF NOT EXISTS billing_enabled boolean NOT NULL DEFAULT false;

-- Ultima dichiarazione letta dal prodotto, e cosa è stato pubblicato su Stripe.
CREATE TABLE IF NOT EXISTS billing_catalogs (
 app_id text PRIMARY KEY REFERENCES applications(id),
 source_version integer NOT NULL,
 document jsonb NOT NULL,
 hash text NOT NULL,
 declared_at timestamptz NOT NULL DEFAULT now(),
 published_hash text,
 published_mode text CHECK(published_mode IN ('test','live')),
 published_at timestamptz,
 publish_error text
);

-- Piani e addon pubblicati. Non si cancellano: si archiviano.
CREATE TABLE IF NOT EXISTS billing_items (
 app_id text NOT NULL REFERENCES applications(id),
 code text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('plan','addon')),
 name text NOT NULL,
 functions jsonb NOT NULL DEFAULT '[]'::jsonb,
 archived boolean NOT NULL DEFAULT false,
 position integer NOT NULL DEFAULT 0,
 stripe_product_id text,
 PRIMARY KEY(app_id,code)
);

-- Prezzi: Stripe non cambia l'importo di un prezzo, quindi uno storico con un solo prezzo attivo per ciclo.
CREATE TABLE IF NOT EXISTS billing_prices (
 id uuid PRIMARY KEY,
 app_id text NOT NULL,
 code text NOT NULL,
 cycle text NOT NULL CHECK(cycle IN ('month','year')),
 currency text NOT NULL,
 amount integer NOT NULL CHECK(amount >= 0),
 tax_behavior text NOT NULL CHECK(tax_behavior IN ('inclusive','exclusive')),
 lookup_key text NOT NULL,
 stripe_price_id text UNIQUE,
 active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(app_id,code) REFERENCES billing_items(app_id,code)
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_prices_active ON billing_prices(app_id,code,cycle) WHERE active;
