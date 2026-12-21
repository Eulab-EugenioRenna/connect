-- Pausa dell'abbonamento e accesso solo per pagare (docs/PAGAMENTI.md § 4.6 e § 10, decisione di Eugenio del 21/12/2026).
-- Chi ha sospeso la licenza: 'billing' (abbonamento chiuso o in pausa) oppure 'admin'. Solo la prima lascia entrare il titolare per pagare.
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS suspended_by text;
-- Pausa in corso: {"since": "...", "remainingDays": N}, null se non in pausa.
ALTER TABLE billing_subscriptions ADD COLUMN IF NOT EXISTS pause jsonb;
UPDATE licenses l SET suspended_by='billing' WHERE l.state='suspended' AND l.suspended_by IS NULL
 AND EXISTS(SELECT 1 FROM billing_subscriptions s WHERE s.customer_id=l.customer_id AND s.app_id=l.app_id AND NOT s.access);
