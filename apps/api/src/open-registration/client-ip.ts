/**
 * Indirizzo del chiamante per i limiti (EUL-2215). Dietro nginx `req.ip` è quello del proxy: tutti gli utenti
 * sembrerebbero uno solo. Con OPEN_REGISTRATION_PROXY_HOPS = n proxy fidati (predefinito 1: l'nginx di Connect) si usa
 * la n-esima voce da destra di X-Forwarded-For, quella che il proxy ha visto davvero; le voci a sinistra le scrive il client.
 * Senza intestazione si usa l'indirizzo della connessione. Gli IPv6 si raggruppano per /64 (un abbonato ne ha milioni).
 */
export function normalizeIp(raw: string): string {
  let ip = raw.trim().replace(/^::ffff:/i, '');
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return groups.slice(0, 4).map(g => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

export function clientIp(req: any, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.OPEN_REGISTRATION_PROXY_HOPS;
  const hops = configured === undefined || configured === '' || !Number.isFinite(Number(configured)) ? 1 : Math.max(0, Math.floor(Number(configured)));
  const forwarded = String(req?.headers?.['x-forwarded-for'] ?? '').split(',').map(v => v.trim()).filter(Boolean);
  const chosen = hops > 0 ? forwarded[forwarded.length - hops] : undefined;
  const ip = chosen || req?.socket?.remoteAddress || req?.ip;
  return ip ? normalizeIp(String(ip)) : undefined;
}
