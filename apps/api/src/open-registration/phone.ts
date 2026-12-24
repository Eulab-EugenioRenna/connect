/**
 * Normalizzazione minima in E.164 per il nucleo. Il figlio B (verifica e antiabuso) la può sostituire
 * con regole per paese e blocco dei prefissi a pagamento: basta mantenere la firma.
 */
export function normalizePhone(raw: string): string | null {
  const compact = String(raw ?? '').trim().replace(/[\s().-]/g, '');
  const withPlus = compact.startsWith('00') ? '+' + compact.slice(2) : compact;
  return /^\+[1-9]\d{6,14}$/.test(withPlus) ? withPlus : null;
}

/** +39•••••567: all'accoglienza basta riconoscere il numero, non leggerlo per intero. */
export function maskPhone(e164: string): string {
  if (e164.length < 8) return '•'.repeat(e164.length);
  return e164.slice(0, 3) + '•'.repeat(e164.length - 6) + e164.slice(-3);
}
