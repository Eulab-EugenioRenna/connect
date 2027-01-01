# Verifica in entrata da WhatsApp (EUL-2478, EUL-2848)

La persona **scrive lei** al numero WhatsApp indicato, con un codice monouso nel messaggio. Il backend dell'app viene a sapere da quale numero è arrivato e con quale nome profilo WhatsApp, e nient'altro. Il server non manda nessun messaggio e non risponde al mittente.

**Spenta di default.** Senza l'interruttore dell'installazione ogni chiamata risponde 403. Nessun messaggio reale è stato usato per provarla: vedi «Cosa resta da provare».

## Accenderla (solo admin)
1. Migrazioni **030** e **032** (con le altre, `db:migrate`; backup prima). La 032 aggiunge la colonna del nome: va applicata prima di avviare API e runner nuovi.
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
// {status:'pending'} | {status:'received', phone:'+39…', name?} | {status:'number_hidden', name?} | {status:'expired'}
```

| Chiamata | Corpo | Risposta |
|---|---|---|
| `POST /v1/inbound-verification` | `{}` | `{code:'EULAB-XXXXXXXX', whatsappNumber:'+39…', expiresAt}` |
| `POST /v1/inbound-verification/result` | `{code}` | `{status}`; `phone` solo con `received`; `name` (facoltativo) con `received` e `number_hidden` |

Cosa deve fare l'app:
- **legare il codice al dispositivo** che lo ha chiesto (il browser non deve poter chiedere l'esito di un codice non suo) e limitare quante verifiche apre un dispositivo o un IP: Connect vede solo il backend;
- **salvare numero e nome subito**: si ricevono una volta sola. Dopo `received` la risposta è `expired`; dopo `number_hidden` resta `number_hidden` fino alla scadenza, **senza più `name`**;
- trattare `name` come un suggerimento scritto dalla persona: può mancare, essere un soprannome, emoji o anche un numero. Va mostrato come testo (mai come HTML), lasciato correggere, e non prova chi è;
- con `number_hidden` proporre l'altra via (numero con codice inviato, o accoglienza), chiedendo solo ciò che manca;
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
| Nome | `sender.pushname` del messaggio con il codice (il primo), senza caratteri di controllo, fino a 200 caratteri; se WhatsApp non lo dà il campo non c'è |
| Dati | del codice solo l'hash; numero e nome cifrati, cancellati alla consegna, alla scadenza o spegnendo; righe cancellate dopo un'ora; nel registro accensioni e consegne, senza numeri né nomi |

**Altri messaggi sul numero dedicato.** Connect li archivia come per ogni sessione collegata: li legge chi ha i permessi WhatsApp sull'installazione **che possiede quella sessione**. Con un numero dedicato, non assegnato all'app della chiesa, l'app non ha modo di leggerli. «Scartarli senza salvarli» (identita.md §4 della prenotazione) **non è implementato**.

## Identificativi nascosti (LID)
Verificato dal codice del gateway e della libreria installata (`@eulab/openwaunlocked-core` 1.0.0: `wapi.js` e la patch di `patches.json`, offuscata, letta decodificandone le stringhe) e del runner:
- il mittente arriva come `…@c.us` (il numero in chiaro) oppure `…@lid` (identificativo opaco, le cifre **non** sono un numero);
- il contatto del mittente porta il numero in `phoneNumber` (e `id`) **solo se WhatsApp Web lo ha già sul contatto**; altrimenti vi ripete il `@lid`;
- esiste una seconda strada: la tabella LID → numero di WhatsApp Web (`WAWebLidMigrationUtils.toPn`), che il gateway usa per i propri invii. Non manda nulla e non interroga il mittente.

Connect prende il numero, nell'ordine: dal mittente `@c.us`; dal contatto, se porta un `…@c.us`; dalla tabella di WhatsApp Web (solo per un codice valido e ancora in attesa, con un limite di 5 secondi). Se nessuna lo dà risponde `number_hidden`. Mai un numero ricavato dalle cifre del LID, dal nome o dal testo. Il «chiedi di condividere il numero» del gateway (`requestPhoneNumber`) manda un messaggio e non si usa.

## Cosa resta da provare (serve la sessione vera)
1. Per quanti mittenti `@lid` il contatto o la tabella di WhatsApp Web danno davvero il numero, in particolare per chi scrive **per la prima volta** e non è in rubrica: la tabella si riempie con ciò che il server di WhatsApp comunica al telefono, e dal codice non si può sapere. Si vede anche se il modulo `WAWebLidMigrationUtils` c'è nella versione di WhatsApp Web in uso (se manca, il risultato è `number_hidden`).
2. Quanti mittenti arrivano come `@lid` scrivendo per la prima volta al numero EULAB.
3. Se `sender.pushname` è presente al primo messaggio di un numero mai visto.
4. Il tempo fra «Invia» e `received`, e il testo precompilato di `wa.me` su iPhone e Android.
5. Il rischio di blocco del numero da parte di Meta (sessione non ufficiale).

Prova minima, a interruttore acceso e con il sì di Eugenio: due telefoni, di cui uno che non ha mai scritto al numero; per ciascuno creare un codice, mandarlo, leggere l'esito.

Prove automatiche (messaggi passati a mano, nessun WhatsApp): `tests/inbound-verification.test.ts` e, per la funzione eseguita nella pagina, `tests/openwa-adapter.test.ts`.
