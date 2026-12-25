import type {Database} from '../../api/src/database.js';
import {isRegistrationCodeText,SYSTEM_PURPOSE} from '../../api/src/open-registration/providers.js';

/**
 * Codici di verifica della registrazione aperta (EUL-2253, voce 3): WhatsApp numera i messaggi `true_<numero>@c.us_<hash>`,
 * quindi ogni evento che porta l'id del messaggio porta anche il numero del destinatario. Per i nostri codici il runner
 * non emette `message.ack` (né deliveries, webhook, flusso realtime): qui si riconosce a quale messaggio appartiene un ack.
 */
const serialized=(value:any):string=>typeof value==='string'?value:typeof value?._serialized==='string'?value._serialized:'';
/** Chiave del messaggio: gli ack di WhatsApp Web portano solo «3EB0…», gli invii l'id completo. */
const keyOf=(id:string)=>id.slice(id.lastIndexOf('_')+1);

export class RegistrationCodeFilter {
 private readonly keys=new Set<string>();
 /** Un messaggio visto dal telefono: se è un nostro codice se ne ricorda la chiave (il messaggio precede sempre il suo ack). */
 note(m:any){
  if(m?.fromMe!==true||!isRegistrationCodeText(m.body??m.content))return;
  const id=serialized(m.id);if(id)this.remember(keyOf(id));
 }
 private remember(key:string){this.keys.add(key);if(this.keys.size>500)this.keys.delete(this.keys.values().next().value!);}
 /**
  * Questo ack riguarda un codice? Sì se la chiave è già nota, se coincide con `outbox.provider_id` di un invio di sistema,
  * o se un codice di questa sessione è in invio proprio ora (l'ack può arrivare prima che l'invio registri l'id).
  * Un errore del database non si traduce in «no»: l'ack non viene emesso.
  */
 async isCode(db:Pick<Database,'query'>,sessionId:string,ack:any):Promise<boolean>{
  const id=serialized(ack?.id);if(!id)return false;
  const key=keyOf(id);if(this.keys.has(key))return true;
  const rows=await db.query("SELECT 1 FROM outbox WHERE session_id=$1 AND system_purpose=$2 AND (state='sending' OR (provider_id IS NOT NULL AND substring(provider_id from '[^_]*$')=$3)) LIMIT 1",[sessionId,SYSTEM_PURPOSE,key]);
  if(rows.length)this.remember(key);
  return rows.length>0;
 }
}
