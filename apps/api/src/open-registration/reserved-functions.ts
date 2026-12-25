/**
 * Funzioni che una registrazione aperta non può mai rendere «apribili»: amministrazione della squadra, utenti, WhatsApp,
 * pagamenti, automazioni e ogni funzione che finisce in `.manage` o `.admin`. L'Ospite è una persona sconosciuta con un telefono:
 * non deve poter gestire né leggere altre persone (EUL-2249, voce 1).
 */
const RESERVED_PREFIX = /^(team|admin|eulab|whatsapp|users|billing|automation|security)([.:_-]|$)/;
const RESERVED_SUFFIX = /[.:_-](manage|admin|administrator)$/;
export function isReservedFunction(key: string): boolean {
  return key === 'team.manage' || RESERVED_PREFIX.test(key) || RESERVED_SUFFIX.test(key);
}
