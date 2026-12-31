-- EUL-2848. Additiva. Nome del profilo WhatsApp di chi ha mandato il codice: cifrato, cancellato come il numero.
ALTER TABLE inbound_verifications ADD COLUMN IF NOT EXISTS name_cipher text;
