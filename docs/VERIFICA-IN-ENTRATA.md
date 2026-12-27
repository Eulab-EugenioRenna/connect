# Verifica in entrata da WhatsApp (EUL-2478)

La persona **scrive lei** al numero WhatsApp indicato, con un codice monouso nel messaggio. Il backend dell'app viene a sapere da quale numero è arrivato, e nient'altro. Il server non manda nessun messaggio e non risponde al mittente.

**Spenta di default.** Senza l'interruttore dell'installazione ogni chiamata risponde 403. Nessun messaggio reale è stato usato per provarla: vedi «Cosa resta da provare».

## Accenderla (solo admin)
1. Migrazione **030** (con le altre, `db:migrate`; backup prima).
2. Il numero che riceve è una sessione WhatsApp di Connect già collegata, meglio **dedicata**: è dell'attività, oppure serve già quell'installazione. Il numero personale di altri viene rifiutato.
3. `PUT /v1/installations/{id}/inbound-verification` con `{"enabled": true, "sessionId": "<sessione>", "hourlyLimit": 300}` (`hourlyLimit` facoltativo, 1–5000). `GET` sullo stesso percorso mostra stato, numero e se è collegato.
4. Se il numero viene scollegato e ricollegato nasce una sessione nuova: va scelta di nuovo (fino ad allora `create` risponde 503).

Serve anche la licenza attiva del cliente per l'app. Spegnere (`{"enabled": false}`) annulla i codici in giro.

## Come lo usa l'app
Solo dal **backend**, con `X-Installation-Id` e `X-Installation-Secret` e senza `Origin`. Dal browser risponde 403.

```ts
import {ConnectServer} from '@eulab/connect/server';
const connect = new ConnectServer({apiUrl, installationId, secret});

// 1. La persona tocca «Accedi con WhatsApp».
const {code, whatsappNumber, expiresAt} = await connect.createInboundVerification();
const testo = `Accedo a Prenotazione posti: ${code}`;
const link = `https://wa.me/${whatsappNumber.slice(1)}?text=${encodeURIComponent(testo)}`;

// 2. L'app chiede ogni 2 secondi, finché non scade.
const r = await connect.inboundVerificationResult(code);
// {status:'pending'} | {status:'received', phone:'+39…'} | {status:'number_hidden'} | {status:'expired'}
```

| Chiamata | Corpo | Risposta |
|---|---|---|
| `POST /v1/inbound-verification` | `{}` | `{code:'EULAB-XXXXXXXX', whatsappNumber:'+39…', expiresAt}` |
| `POST /v1/inbound-verification/result` | `{code}` | `{status}` e, solo con `received`, `phone` |

Cosa deve fare l'app:
- **legare il codice al dispositivo** che lo ha chiesto (il browser non deve poter chiedere l'esito di un codice non suo) e limitare quante verifiche apre un dispositivo o un IP: Connect vede solo il backend;
- **salvare il numero subito**: si riceve una volta sola, poi la risposta è `expired`;
- con `number_hidden` proporre l'altra via (nome e numero con codice inviato, o accoglienza);
- se vuole, controllare il prefisso (`+39`) prima di accettare;
- dire nel testo precompilato a cosa serve: chi manda il codice di un altro gli dà la propria identità.

## Regole
| Cosa | Valore |
|---|---|
| Codice | lo genera solo Connect: `EULAB-` + 8 caratteri senza 0/O e 1/I/L (31⁸ combinazioni), maiuscole o minuscole |
| Durata | 10 minuti; monouso; vale il primo messaggio che arriva |
| Tetto | `hourlyLimit` verifiche l'ora per installazione (300), poi 429 |
| Isolamento | un codice si legge solo dall'installazione che l'ha creato, anche se due usano lo stesso numero; per le altre è `expired` |
| Cosa si guarda | messaggi di testo diretti e in entrata, sul numero scelto, che contengono un codice creato lì |
| Messaggio con il codice | non entra in archivio, eventi, webhook, n8n né bot |
| Altri messaggi | seguono la strada di sempre di quella sessione: da qui non si leggono |
| Dati | del codice solo l'hash; il numero cifrato, cancellato alla consegna o alla scadenza; righe cancellate dopo un'ora; nel registro accensioni e consegne, senza numeri |

**Altri messaggi sul numero dedicato.** Connect li archivia come per ogni sessione collegata: li legge chi ha i permessi WhatsApp sull'installazione **che possiede quella sessione**. Con un numero dedicato, non assegnato all'app della chiesa, l'app non ha modo di leggerli. «Scartarli senza salvarli» (identita.md §4 della prenotazione) **non è implementato**.

## Identificativi nascosti (LID)
Verificato dal codice del gateway (openwaunlocked 1.0.0, `d8da5cb`) e del runner:
- il mittente arriva come `…@c.us` (il numero in chiaro) oppure `…@lid` (identificativo opaco, le cifre **non** sono un numero);
- il gateway **non traduce** un `@lid` in numero: nei suoi script non c'è nessuna ricerca LID → numero; conosce solo il «chiedi di condividere il numero» (`requestPhoneNumber`), che manda un messaggio e qui non si usa;
- il contatto del mittente passa così com'è dal modello di WhatsApp Web.

Connect quindi prende il numero solo se il mittente è `@c.us`, oppure se WhatsApp allega al contatto un `phoneNumber` (o `id`) `@c.us`. Altrimenti risponde `number_hidden`. Mai un numero ricavato da un LID, dal nome o dal testo.

## Cosa resta da provare (serve la sessione vera)
1. Che per un mittente `@lid` il contatto porti davvero `phoneNumber`: dal codice e dai test **non si può sapere**. Se arriva sempre `number_hidden` per quei mittenti, il passo successivo è chiedere il numero a WhatsApp Web nella pagina (come fa `openChatInPage`), da scrivere e provare sul numero vero.
2. Quanti mittenti arrivano come `@lid` scrivendo per la prima volta al numero EULAB.
3. Il tempo fra «Invia» e `received`, e il testo precompilato di `wa.me` su iPhone e Android.
4. Il rischio di blocco del numero da parte di Meta (sessione non ufficiale).

Prova minima, a interruttore acceso e con il sì di Eugenio: due telefoni, di cui uno che non ha mai scritto al numero; per ciascuno creare un codice, mandarlo, leggere l'esito.

Prove automatiche (messaggi passati a mano, nessun WhatsApp): `tests/inbound-verification.test.ts`.
