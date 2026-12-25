/**
 * Normalizzazione in E.164 (EUL-2215). Accetta «+39 333 123 4567», «0039 333…», e il numero senza prefisso
 * («333 1234567»), a cui si aggiunge il prefisso del paese predefinito (+39). Lettere e simboli → null.
 * Qui si controlla solo la forma; cosa è ammesso (cellulari, prefissi a pagamento, paesi) lo decide `phone-rules.ts`.
 */
export const DEFAULT_COUNTRY = '39';

export function normalizePhone(raw: string, defaultCountry: string = DEFAULT_COUNTRY): string | null {
  const text = String(raw ?? '').trim();
  if (!/^\+?[0-9\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  let e164: string;
  if (text.startsWith('+')) e164 = '+' + digits;
  else if (digits.startsWith('00')) e164 = '+' + digits.slice(2);
  // Senza prefisso: in Italia un numero nazionale ha al massimo 10 cifre, quindi da 11 in su il «39» c'è già.
  else if (defaultCountry === '39' && digits.startsWith('39') && digits.length >= 11) e164 = '+' + digits;
  else e164 = '+' + defaultCountry + digits;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
}

/** +39•••••567: all'accoglienza basta riconoscere il numero, non leggerlo per intero. */
export function maskPhone(e164: string): string {
  if (e164.length < 8) return '•'.repeat(e164.length);
  return e164.slice(0, 3) + '•'.repeat(e164.length - 6) + e164.slice(-3);
}
