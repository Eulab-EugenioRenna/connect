-- Additiva e rieseguibile (EUL-2932): ridefinisce solo il filtro delle consegne n8n, nessun dato viene letto o riscritto.
-- `billing.subscription.updated` non ha sessione né numero: vale l'ambito `n8n.billing`, e l'evento è registrato
-- sull'installazione della connessione. Per tutti gli altri eventi restano i controlli della 028.
-- Il ruolo di amministratore Connect dell'autore lo ricontrolla l'applicazione a ogni tentativo (n8n/events.service.ts).
CREATE OR REPLACE FUNCTION n8n_webhook_connection(p_endpoint uuid,p_event uuid)
RETURNS SETOF n8n_connections LANGUAGE sql VOLATILE AS $$
 SELECT c.* FROM n8n_subscriptions s JOIN n8n_connections c ON c.id=s.connection_id
 JOIN webhook_endpoints w ON w.id=s.endpoint_id JOIN events e ON e.id=p_event
 WHERE s.endpoint_id=p_endpoint AND s.deleted_at IS NULL AND w.enabled
  AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() AND c.scopes ? 'n8n.events'
  AND c.installation_id=w.installation_id AND wa_archive_serves(c.archive_id,c.installation_id)
  AND CASE WHEN e.kind='billing.subscription.updated' THEN
    c.scopes ? 'n8n.billing' AND e.installation_id=c.installation_id AND e.session_id IS NULL AND e.kind=ANY(s.event_kinds)
   ELSE
    wa_serves(e.session_id,c.installation_id) AND n8n_event_archive(e.session_id,e.payload)=c.archive_id
    AND n8n_accepts_event(e.kind,e.payload,s.event_kinds,s.include_own_messages)
   END
$$;
