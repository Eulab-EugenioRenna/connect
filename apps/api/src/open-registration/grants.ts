import { audit } from '../database.js';

/**
 * Chi perde l'accesso (rimosso dal cliente o revocato dall'app) perde anche le funzioni date a lui di persona (EUL-2478):
 * rientrando non tornano da sole. `appId` assente = tutte le app del cliente.
 */
export async function dropGrants(tx: any, actor: string, subject: string, customerId: string, appId?: string) {
  const rows = (await tx.query('DELETE FROM open_identity_functions WHERE subject=$1 AND customer_id=$2 AND ($3::text IS NULL OR app_id=$3) RETURNING app_id,permission_key', [subject, customerId, appId ?? null])).rows;
  for (const app of new Set<string>(rows.map((r: any) => r.app_id)))
    await audit(tx, actor, 'open_registration.functions', subject, { appId: app, customerId, added: [], removed: rows.filter((r: any) => r.app_id === app).map((r: any) => r.permission_key).sort(), reason: 'access_revoked' });
}
