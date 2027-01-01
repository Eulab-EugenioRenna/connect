-- EUL-3066. Additiva. Numeri WhatsApp usati per la verifica in entrata: su di loro un messaggio in entrata con la forma del
-- codice non si archivia mai. Il segno è sul numero, non sulla sessione (ricollegando ne nasce una nuova) e non si toglie:
-- la cronologia del telefono si rilegge anche dopo aver spento o spostato la verifica.
CREATE TABLE IF NOT EXISTS inbound_verification_numbers (
 number text PRIMARY KEY,
 since timestamptz NOT NULL DEFAULT now()
);
-- Numeri già usati: scelta attuale, codici ancora presenti e accensioni nel registro.
INSERT INTO inbound_verification_numbers(number)
 SELECT w.number FROM wa_sessions w WHERE w.number IS NOT NULL AND (
     EXISTS (SELECT 1 FROM inbound_verification_settings s WHERE s.session_id=w.id)
  OR EXISTS (SELECT 1 FROM inbound_verifications v WHERE v.session_id=w.id)
  OR EXISTS (SELECT 1 FROM audit a WHERE a.action='inbound_verification.config' AND a.detail->>'sessionId'=w.id::text AND a.detail->>'enabled'='true'))
 ON CONFLICT DO NOTHING;
