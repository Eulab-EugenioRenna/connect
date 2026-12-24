import { randomUUID } from 'node:crypto';

type Tx = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Il ruolo «Ospite» di un cliente per un'app: uno solo, con esattamente le funzioni apribili attive del catalogo.
 * Mai altri permessi: ogni chiamata riallinea il ruolo all'elenco scelto dall'admin.
 */
export async function ensureGuestRole(tx: Tx, customerId: string, appId: string, functions: string[]): Promise<string> {
  await tx.query(
    `INSERT INTO roles(id,customer_id,app_id,name,open_guest) VALUES($1,$2,$3,'Ospite',true) ON CONFLICT(customer_id,app_id) WHERE open_guest DO NOTHING`,
    [randomUUID(), customerId, appId]);
  const role = (await tx.query('SELECT id FROM roles WHERE customer_id=$1 AND app_id=$2 AND open_guest', [customerId, appId])).rows[0].id as string;
  await syncGuestPermissions(tx, role, appId, functions);
  return role;
}

export async function syncGuestPermissions(tx: Tx, roleId: string, appId: string, functions: string[]) {
  const wanted = JSON.stringify(functions);
  await tx.query(`DELETE FROM role_permissions WHERE role_id=$1 AND permission_key NOT IN (SELECT jsonb_array_elements_text($2::jsonb))`, [roleId, wanted]);
  await tx.query(
    `INSERT INTO role_permissions(role_id,app_id,permission_key)
     SELECT $1,p.app_id,p.key FROM permissions p JOIN features f ON f.app_id=p.app_id AND f.key=p.feature_key
     WHERE p.app_id=$3 AND p.active AND f.active AND p.key IN (SELECT jsonb_array_elements_text($2::jsonb)) ON CONFLICT DO NOTHING`,
    [roleId, wanted, appId]);
}
