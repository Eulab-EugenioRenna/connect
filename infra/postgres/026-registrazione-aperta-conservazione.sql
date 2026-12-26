-- Registrazione aperta · conservazione dei dati (EUL-2353). Solo aggiunte.
-- Mesi senza accessi dopo i quali identità, numero e dispositivi di una persona si cancellano da soli (valore del pannello, default 12).
ALTER TABLE applications ADD COLUMN IF NOT EXISTS open_registration_retention_months integer NOT NULL DEFAULT 12 CHECK(open_registration_retention_months BETWEEN 1 AND 120);
