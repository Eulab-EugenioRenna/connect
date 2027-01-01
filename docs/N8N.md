# EULAB Connect e n8n

**EULAB Connect** decide chi può usare le funzioni di un'applicazione, compresi i numeri WhatsApp collegati. **n8n** è un programma per automatizzare passaggi (workflow). L'integrazione collega un numero WhatsApp di Connect a un workflow: arriva un messaggio e parte il workflow; il workflow può rispondere da quel numero.

Due nodi, nel pacchetto `n8n-nodes-eulab-connect` (versione 0.4.0):

- **EULAB Connect Trigger**: avvia il workflow a un evento WhatsApp o a un cambio di abbonamento.
- **EULAB Connect**: invia testo, legge lo stato, ritira, verifica un permesso, elenca le sessioni, legge le conversazioni (sola lettura).

## Stato al 02/01/2027

| Pezzo | Su `main` | In produzione |
|---|---|---|
| Connessione n8n (API e pagina admin), Trigger, invio, stato, ritiro, verifica, sessioni | presente | sì, dal commit `501fdf5` |
| Evento «Abbonamento aggiornato» (`n8n.billing`, migrazione 036) | presente | no |
| Nodo | 0.4.0 | 0.2.0 sul n8n di EULAB |
| Lettura delle conversazioni | presente, spenta finché `N8N_READ_ENABLED` non è `true` | no |
| Pacchetto su npm | non pubblicato | — |
| n8n Cloud | non disponibile | — |

Questa pagina descrive il codice su `main`. Le colonne «in produzione» vanno aggiornate a ogni pubblicazione.

## 1. Creare la connessione

La «Connessione n8n» è una credenziale dedicata, legata a **una persona** (chi la crea), **un'installazione** (una copia dell'applicazione di un cliente) e **un numero** WhatsApp già collegato. n8n non riceve né il segreto dell'installazione né il token di una persona.

Chi la crea deve avere il ruolo di amministratore EULAB **e**, sull'installazione, i diritti `whatsapp.manage` e `whatsapp.send` (ambiti predefiniti). Essere amministratore non basta.

Serve il **consenso**: messaggi e numeri di quel WhatsApp usciranno verso il server n8n. Senza, l'API risponde 400; con il consenso, lo scrive nel registro (`n8n.connection.create`).

La **lettura delle conversazioni** è spenta di default e ha un consenso a parte: nella pagina si accende con la casella dedicata; via API servono `"scopes":["n8n.events","n8n.send","n8n.verify","n8n.read"]` e `"readConsent":true`. Le connessioni già create non la ricevono, nemmeno ruotandole: per leggere se ne crea una nuova.

Gli **abbonamenti** (`billing.subscription.updated`) sono spenti di default e hanno un consenso a parte: nella pagina si accendono con «Avvisa n8n quando cambia un abbonamento»; via API servono `"scopes":["n8n.events","n8n.send","n8n.verify","n8n.billing"]` e `"billingConsent":true`. Come per la lettura, una connessione esistente non li riceve: se ne crea una nuova.

**Dalla pagina admin:** **Integrazioni · n8n** → installazione, numero, scadenza, consenso → **Crea connessione** → copia la stringa. Si vede **una volta sola**.

**Via API:**

```sh
curl -X POST https://<connect>/v1/admin/n8n-connections \
  -H "Authorization: Bearer <tuo token SSO>" -H 'Content-Type: application/json' \
  -d '{"installationId":"<uuid>","archiveId":"<uuid del numero>","label":"n8n","expiresInDays":90,"consent":true}'
```

`archiveId` si legge da `GET /v1/installations/<uuid>/whatsapp/archives`. La risposta contiene `connection.id` e `secret`. Componi la stringa, che il nodo accetta anche in chiaro:

```json
{"apiUrl":"https://<connect>","connectionId":"<connection.id>","secret":"<secret>"}
```

`apiUrl` è senza `/v1/n8n`. Serve HTTPS; HTTP è ammesso solo verso `localhost`.

**In n8n:** crea la credenziale **EULAB Connect API**, incolla la stringa, premi **Test** (chiama `GET /v1/n8n/me`).

**Gestione:**

- Scadenza: 90 giorni se non indichi altro, massimo 366.
- Rotazione (`POST /v1/admin/n8n-connections/<id>/rotate`): solo chi l'ha creata. Il segreto precedente smette subito di valere. Senza `expiresInDays` riparte da 90 giorni.
- Revoca (`DELETE /v1/admin/n8n-connections/<id>`): qualunque amministratore. Immediata.

## 2. Installare il nodo

### n8n self-hosted

Il pacchetto non è su npm: si costruisce dal repository.

```sh
cd packages/n8n-nodes-eulab-connect
npm ci && npm run build && npm pack      # crea n8n-nodes-eulab-connect-0.4.0.tgz
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
npm install /percorso/n8n-nodes-eulab-connect-0.4.0.tgz --omit=peer
# riavvia n8n
```

L'installazione interroga il **registro npm** anche con `--omit=peer` (per la dipendenza peer): la macchina deve raggiungerlo.

Versioni provate con [`tests/n8n-e2e`](../tests/n8n-e2e/RAPPORTO.md), con Docker (cartella `/home/node/.n8n/nodes` dentro il volume): n8n **1.123.112** (Node.js 24) e **3.7.6** (Node.js 26).

Dopo la pubblicazione si installerà da **Settings → Community nodes**.

### n8n Cloud

Non si può. n8n Cloud installa solo nodi verificati da n8n: questo non è pubblicato né candidato.

### Raggiungibilità (per il Trigger e per il ripiego)

È Connect che chiama n8n. L'indirizzo del webhook deve essere **HTTPS sulla porta 443**, con un indirizzo **IPv4 pubblico**: reti private, `localhost` e host solo IPv6 sono rifiutati. Dietro un proxy o un tunnel (es. Cloudflare Tunnel) imposta sull'indirizzo pubblico `N8N_WEBHOOK_URL` (n8n 3) oppure `WEBHOOK_URL` (n8n 1 e 2; in n8n 3 è deprecata). Connect ha anche la lettura degli eventi a intervalli (`GET /v1/n8n/events`), ma il nodo Trigger non la usa: senza un indirizzo raggiungibile il Trigger non si attiva.

## 3. Permessi

La connessione ha degli ambiti. Ognuno richiede che **chi l'ha creata** abbia, in quel momento, il diritto corrispondente:

| Ambito | Predefinito | Serve per | Diritto richiesto |
|---|---|---|---|
| `n8n.events` | sì | Trigger | `whatsapp.manage` |
| `n8n.send` | sì | invio, stato, ritiro | `whatsapp.manage`, `whatsapp.send` |
| `n8n.verify` | sì | verifica permesso, sessioni | `whatsapp.manage` |
| `n8n.read` | no | lettura conversazioni (sola lettura, solo testo) | `whatsapp.read`; il server deve avere `N8N_READ_ENABLED=true` |
| `n8n.billing` | no | Trigger degli abbonamenti, di **tutti i clienti** | `whatsapp.manage` e ruolo **amministratore Connect**; vuole anche `n8n.events` |

A ogni richiesta Connect ricontrolla identità, appartenenza, ruolo, funzioni acquistate e licenza di quella persona. Se ne perde uno, le richieste vengono rifiutate con il motivo (per esempio `license_expired`). Le richieste da browser sono rifiutate. Ogni uso, riuscito o negato, finisce nel registro operazioni.

## 4. I nodi

**Trigger** — eventi: Message Received (predefinito), Interactive Response, Message Sent, Message Delivery Status, Bot Step, Bot Completed, Session State, Subscription Updated (vedi sotto). Opzioni: Archive ID, Include Own Messages (spenta), Private Chats Only (accesa: ignora gruppi, stati e canali). Verifica la firma, scarta le richieste più vecchie di 5 minuti e le riconsegne dello stesso evento (per 24 ore, fino a 1000 eventi). Campi in uscita: [OUTPUT.md](../packages/n8n-nodes-eulab-connect/nodes/EulabConnectTrigger/OUTPUT.md).

### Abbonamento aggiornato

Evento `billing.subscription.updated` (nel nodo: **Subscription Updated**). Parte a ogni cambio di abbonamento nato dai pagamenti di Connect, **di qualunque cliente e app**: l'installazione e il numero della connessione non lo filtrano. Arriva anche se l'app non ha registrato un proprio webhook di billing; i webhook di billing delle app non cambiano.

- **Contenuto:** `payload.reason` e `payload.subscription`, l'oggetto di [PAGAMENTI.md § 6](PAGAMENTI.md). Nessun dato di carta. Il nodo porta in alto `reason`, `appId`, `customerId`, `localTenantId`, `plan`, `status`, `access`, `currentPeriodEnd`, `cancelAtPeriodEnd`.
- `installationId` è quello della connessione: il cliente si riconosce da `customerId` o `localTenantId`.
- Firma, tentativi e scarto dei doppioni sono quelli degli altri eventi. A **ogni tentativo** Connect ricontrolla connessione, ambito, diritti dell'autore e il suo ruolo di amministratore; se manca, la consegna si annulla.
- Non c'è un avviso «sta per scadere» a distanza di giorni: la scadenza si conosce quando il cliente disdice (`cancel_scheduled`, con `currentPeriodEnd`).
- Solo dal Trigger: la lettura a intervalli (`GET /v1/n8n/events`) non lo include. Gli eventi persi mentre il workflow è spento non si recuperano.

**Azioni** — Conversation: Get Many, Get Messages. Message: Send Text, Get Delivery Status, Withdraw. Permission: Verify. Session: Get Many. Il nodo si può usare anche come strumento di un agente AI, **esclusa la lettura** delle conversazioni: la variante strumento non la offre e la rifiuta anche se scritta a mano nel workflow.

**Quando un invio fallisce:** senza impostazioni il nodo si ferma con il motivo. Con **On Error → Continue** l'elemento porta `error`, `errorCode` (es. `license_expired`, `n8n_daily_send_limit_reached`) e `httpStatus`: si riconosce perché non ha `state`. Con **Continue (Using Error Output)** arriva sull'uscita di errore, ma n8n tiene solo il messaggio in `error`.

**Chiave di idempotenza:** due invii con la stessa chiave devono produrre un solo messaggio. Il nodo la ricava da esecuzione, nodo ed elemento, così un nuovo tentativo di n8n non duplica e una nuova esecuzione invia di nuovo. Puoi fissarne una tua (8–128 caratteri: lettere, cifre, `_`, `-`).

**Esiti:** `queued`, `sending`, `sent`, `cancelled`, `failed`, `uncertain`. `uncertain` significa che il messaggio potrebbe essere partito: né Connect né il nodo lo rimandano. `failed` e `uncertain` non generano eventi: vanno letti con Get Delivery Status.

### Lettura delle conversazioni

Serve per rileggere ciò che Connect ha già archiviato per il numero della connessione, storico compreso. **Sola lettura:** non segna come letto, non cancella, non modifica.

Per accenderla servono tre cose: `N8N_READ_ENABLED=true` nell'ambiente dell'**API** di Connect (poi riavviala); una connessione creata con la lettura e il suo consenso; il diritto `whatsapp.read` di chi l'ha creata.

| Operazione | Rotta | Dà |
|---|---|---|
| Conversation → Get Many | `GET /v1/n8n/archives/:id/conversations?limit=&after=` | `chatId`, `name`, `kind` (`contact` o `group`), `lastMessageAt`, `lastMessageKind`, `lastMessageDirection`, `lastMessageText` |
| Conversation → Get Messages | `GET /v1/n8n/archives/:id/messages?chat=&limit=&after=` | `id`, `chatId`, `direction`, `kind`, `text`, `senderName`, `occurredAt` |

- `:id` è il numero della connessione (`archiveId` di `GET /v1/n8n/me`): qualunque altro risponde 403. Il nodo lo ricava da sé.
- Dal più recente, **al massimo 100 per pagina** (predefinito 50); `cursor` nella risposta va ripassato come `after`, `null` = fine. Il nodo legge le pagine da sé (Return All o Limit).
- **Solo testo:** niente foto, audio, video, documenti né miniature. Di un allegato resta il tipo (`kind`), con `text` vuoto se Connect non ha un testo. Solo chat private e gruppi: stati e canali sono esclusi.
- A **ogni chiamata** Connect ricontrolla licenza, ruolo, identità e `whatsapp.read` dell'autore; con la connessione revocata o scaduta non esce nessun dato.
- Ogni lettura finisce nel registro operazioni (`n8n.conversations.read`, `n8n.messages.read`) con il numero di righe; della chat si salva un'impronta, mai numero o testo.
- n8n conserva ciò che legge nei log delle esecuzioni: vedi § 7.

## 5. Template

In [`examples/n8n/`](../examples/n8n/). In n8n: **Import from File**, oppure:

```sh
n8n import:workflow --separate --input=examples/n8n
```

| File | Cosa fa | Da completare |
|---|---|---|
| `01-messaggio-ricevuto-risposta.json` | risponde a chi scrive, solo a quella chat | credenziale, testo |
| `02-evento-esterno-invio-idempotente.json` | un sistema esterno chiama n8n e parte un messaggio; lo stesso ordine usa la stessa chiave; se l'invio è rifiutato il chiamante riceve un codice di errore HTTP con `errore` e `messaggio`, mai un 200 | credenziale EULAB, credenziale Header Auth, percorso, testo |
| `03-esito-invio-foglio.json` | scrive inviato / consegnato / letto in un Google Sheet, una riga per messaggio | credenziale EULAB, credenziale Google, ID del documento |
| `04-abbonamento-avviso.json` | avvisa un numero interno se un pagamento fallisce o un cliente disdice | credenziale EULAB con `n8n.billing`, numero o gruppo dell'avviso |

Ogni template ha una nota con i passi. Si importano spenti e non contengono dati reali.

## 6. Limiti

- Solo testo: niente allegati né pulsanti in uscita.
- La lettura delle conversazioni è solo testo e solo dal nodo azioni: nessun evento o template.
- Dei pagamenti c'è solo «Abbonamento aggiornato»; niente eventi di appuntamenti o registrazioni, né per le licenze gestite a mano.
- Niente creazione di sessioni o QR da n8n, niente gestione del bot.
- **Tetto di invii:** 200 al giorno per connessione (giorno UTC). Oltre, Connect risponde `429 n8n_daily_send_limit_reached` e non accoda nulla. Oggi si cambia solo nel database (`n8n_connections.daily_send_limit`).
- Al massimo 5 webhook (Trigger attivi) per connessione.
- Connect tenta la consegna di un evento fino a 8 volte, aspettando la risposta 10 secondi.

## 7. Rischi

Dalla specifica, §8. Leggi prima di collegare un numero vero.

| Rischio | Cosa c'è | Cosa fare tu |
|---|---|---|
| **Segreto in n8n:** chi modifica i workflow può usare la credenziale | ambiti, scadenza, rotazione, revoca, registro | limita l'accesso a n8n; nel dubbio revoca |
| **Aggirare i controlli** | diritti ricontrollati a ogni richiesta, nessuna scorciatoia da amministratore | niente |
| **Blocco del numero:** il motore WhatsApp non è l'API ufficiale di Meta, il ban è possibile | chiave di idempotenza, nessun reinvio automatico | niente invii di massa o non richiesti |
| **Cicli:** la risposta genera eventi che riavviano il workflow | il Trigger esclude i messaggi propri | lascia spento Include Own Messages; attento ad altri risponditori automatici |
| **Richieste false o ripetute** | firma, limite di 5 minuti, scarto dei doppioni | nel ripiego sono a carico tuo |
| **Dati personali:** testi, nomi e numeri escono verso il server n8n | consenso obbligatorio (pagina admin e API) e registrato, solo HTTPS | informa il titolare del trattamento, specie se il server non è tuo |
| **Lettura delle conversazioni:** dati di terzi su larga scala | spenta di default, consenso a parte, solo l'archivio della connessione, solo testo, a pagine, registrata; non disponibile agli agenti AI | accendila solo se serve; revoca quando non serve più; se un workflow passa i testi letti a un agente AI che può inviare, accendi Reply Only to the Sender |
| **Prompt injection:** un interlocutore scrive un testo che manovra un agente AI | opzione Reply Only to the Sender | accendila; non far compilare il destinatario al modello; non dare all'agente strumenti di lettura |
| **Catena di fornitura npm** | nessuna dipendenza a runtime; pubblicazione solo da GitHub Actions con provenienza | installa solo da fonte nota |
| **Abbonamenti di tutti i clienti** su un server n8n | spento di default, consenso a parte, solo amministratori, ruolo ricontrollato a ogni consegna, nessun dato di carta | accendilo solo su un n8n tuo; revoca quando non serve più |
| **Log di n8n:** le esecuzioni conservano testi e numeri | — | riduci la conservazione (`EXECUTIONS_DATA_MAX_AGE`), salva solo gli errori |
| **n8n non raggiungibile:** eventi persi dopo i tentativi | — | vedi § 2, Raggiungibilità |

## Ripiego senza il nodo: HTTP Request

Per chi non può installare il nodo. Usa i webhook generali di Connect, che **funzionano già**: ricevono **tutti** gli eventi dell'installazione, di tutti i numeri, compresi i messaggi propri.

**1. Workflow.** Nodo **Webhook** (POST, **Options → Raw Body** acceso), poi nodo **Code**. Avvia n8n con `NODE_FUNCTION_ALLOW_BUILTIN=crypto`.

**2. Registrazione.** Con il token di una persona che ha `whatsapp.manage`:

```sh
curl -X POST https://<connect>/v1/installations/<uuid>/whatsapp/webhooks \
  -H "Authorization: Bearer <token SSO>" -H 'Content-Type: application/json' \
  -d '{"url":"https://<n8n>/webhook/<percorso>"}'
```

La risposta contiene `id` e `secret`. Per spegnerlo: `PUT …/webhooks/<id>` con `{"enabled":false}`.

**3. Verifica della firma.** Connect firma `<timestamp>.<corpo grezzo>` con HMAC-SHA256. Codice del nodo Code:

```js
const crypto = require('crypto');
const SEGRETO = 'SOSTITUISCI_SEGRETO_WEBHOOK';

const { headers } = $input.first().json;
const corpo = await this.helpers.getBinaryDataBuffer(0, 'data'); // byte originali
const ts = headers['x-eulab-timestamp'] ?? '';
const firma = headers['x-eulab-signature'] ?? '';

if (!/^\d+$/.test(ts) || !/^[a-f0-9]{64}$/.test(firma) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
  throw new Error('Richiesta rifiutata: intestazioni mancanti o scadute');
}
const attesa = crypto.createHmac('sha256', SEGRETO).update(`${ts}.`).update(corpo).digest();
if (!crypto.timingSafeEqual(attesa, Buffer.from(firma, 'hex'))) {
  throw new Error('Richiesta rifiutata: firma non valida');
}

const evento = JSON.parse(corpo.toString('utf8'));
// Connect può riconsegnare lo stesso evento: tieni gli id per 24 ore.
const dati = $getWorkflowStaticData('global');
const ora = Date.now();
const visti = Object.fromEntries(Object.entries(dati.visti ?? {}).filter(([, t]) => ora - t < 86400000));
if (visti[evento.id]) return [];
dati.visti = { ...visti, [evento.id]: ora };
return [{ json: evento }];
```

Il filtro dei doppioni conserva i dati solo con il workflow pubblicato, non nelle prove manuali. n8n risponde 200 appena riceve: una richiesta rifiutata compare come esecuzione fallita.

**4. Filtro.** Dopo il nodo Code usa un nodo **If**: per i soli messaggi in arrivo, `kind` = `message.received`, `payload.direction` = `in`, `payload.fromMe` diverso da `true`.

**Invio.** Con il nodo HTTP Request: `POST https://<connect>/v1/n8n/messages` con `Authorization: Bearer <segreto>`, `x-n8n-connection: <id>`, `Idempotency-Key` e corpo `{"chatId":"…","text":"…"}`, con la credenziale della connessione. Non mettere in n8n il segreto dell'installazione: dà accesso a tutta l'installazione.
