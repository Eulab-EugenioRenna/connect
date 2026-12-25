/**
 * Quali numeri possono ricevere il codice (EUL-2215). Il codice parte solo verso numeri che possono davvero riceverlo
 * e che non fanno spendere: niente numerazioni a sovrapprezzo, satellitari o «a un solo squillo» (frodi di traffico).
 * Prefissi senza «+». Si possono aggiungere con OPEN_REGISTRATION_BLOCKED_PREFIXES e restringere ai soli paesi
 * elencati in OPEN_REGISTRATION_COUNTRIES (es. «39» oppure «39,41»); predefinito: solo Italia.
 */
export type DestinationVerdict = { ok: true } | { ok: false; reason: 'premium' | 'not_mobile' | 'country' | 'blocked'; message: string };

const ITALIAN_MOBILE = /^\+393\d{8,9}$/;

/** Numerazioni a pagamento, condivise, personali e di reti speciali. */
const PREMIUM = [
  // Italia: sovrapprezzo (89x), servizi informativi (144, 166, 163, 178), condivise e a costo ripartito (199, 84x, 803)
  '39892', '39894', '39895', '39899', '39144', '39166', '39163', '39178', '39199', '39840', '39848', '39803', '39800',
  // Servizi internazionali: premium, personali, reti satellitari e marittime, numeri verdi/condivisi internazionali
  '979', '878', '881', '882', '883', '870', '871', '872', '873', '874', '800', '808', '888', '991',
  // Regno Unito: 09 premium, 070 personali, 084/087 a costo condiviso
  '449', '4470', '4484', '4487',
  // Nord America: 900 e 976 a pagamento
  '1900', '1976',
  // Caraibi: i prefissi dei «un solo squillo» (richiamata verso numeri a tariffa alta)
  '1242', '1246', '1264', '1268', '1284', '1345', '1441', '1473', '1649', '1664', '1721', '1758', '1767', '1784', '1809', '1829', '1849', '1868', '1869', '1876',
];

const list = (value?: string) => (value || '').split(',').map(v => v.trim().replace(/^\+/, '')).filter(v => /^\d+$/.test(v));

/**
 * Paesi ammessi. Senza OPEN_REGISTRATION_COUNTRIES vale solo l'Italia (39): chi vuole altri paesi li elenca («39,41»);
 * `any` toglie la restrizione (scelta esplicita, a proprio rischio di costi per i numeri esteri).
 */
export function allowedCountries(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (env.OPEN_REGISTRATION_COUNTRIES || '').trim().toLowerCase();
  if (raw === 'any') return [];
  const countries = list(raw);
  return countries.length ? countries : ['39'];
}

export function checkDestination(e164: string, env: NodeJS.ProcessEnv = process.env): DestinationVerdict {
  const digits = e164.replace(/^\+/, '');
  const hit = (prefixes: string[]) => prefixes.some(p => digits.startsWith(p));
  if (hit(PREMIUM) || hit(list(env.OPEN_REGISTRATION_BLOCKED_PREFIXES))) return { ok: false, reason: hit(PREMIUM) ? 'premium' : 'blocked', message: 'Questo tipo di numero non può essere usato: indica il tuo cellulare' };
  const countries = allowedCountries(env);
  if (countries.length && !hit(countries)) return { ok: false, reason: 'country', message: 'Numeri di questo paese non sono ammessi' };
  // In Italia solo i cellulari (3xx): un fisso non riceve né WhatsApp né SMS.
  if (digits.startsWith('39') && !ITALIAN_MOBILE.test(e164)) return { ok: false, reason: 'not_mobile', message: 'Serve un numero di cellulare, es. +39 333 1234567' };
  return { ok: true };
}
