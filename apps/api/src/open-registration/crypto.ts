import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { required } from '../config.js';

// Chiave dedicata derivata da DATA_ENCRYPTION_KEY: stesso segreto del server, usata solo per queste derivazioni.
const mac = (purpose: string, value: string) => createHmac('sha256', Buffer.from(required('DATA_ENCRYPTION_KEY'), 'hex')).update(`eulab-connect:open:${purpose}:${value}`).digest('hex');

/** Hash con chiave del numero (non invertibile senza il segreto del server): serve a riconoscere lo stesso numero. */
export const phoneHash = (appId: string, e164: string) => mac('phone', `${appId}\n${e164}`);
/** Identificativo opaco della persona per quell'app: nome utente SSO e id locale. Un'altra app, un altro id. */
export const opaqueId = (appId: string, e164: string) => 'op_' + mac('id', `${appId}\n${e164}`).slice(0, 24);
/** Hash con chiave dell'indirizzo del chiamante, per i limiti: l'IP non si conserva in chiaro. */
export const ipHash = (appId: string, ip: string) => mac('ip', `${appId}\n${ip}`);
export const codeHash = (challengeId: string, code: string) => mac('code', `${challengeId}\n${code}`);
export const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
export function sameHash(a: string, b: string) {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
