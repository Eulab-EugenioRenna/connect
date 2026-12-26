# EULAB Connect e n8n

**EULAB Connect** decide chi può usare le funzioni di un'applicazione, compresi i numeri WhatsApp collegati. **n8n** è un programma per automatizzare passaggi (workflow). L'integrazione collega un numero WhatsApp di Connect a un workflow: arriva un messaggio e parte il workflow; il workflow può rispondere da quel numero.

Due nodi, nel pacchetto `n8n-nodes-eulab-connect` (versione 0.1.0):

- **EULAB Connect Trigger**: avvia il workflow a un evento.
- **EULAB Connect**: invia testo, legge lo stato, ritira, verifica un permesso, elenca le sessioni.

## Stato al 27/12/2026: l'integrazione non è ancora utilizzabile

| Pezzo | Su `main` |
|---|---|
| Connessione n8n: creazione via API, rotazione, revoca, `GET /v1/n8n/me` | presente |
| Pagina admin: «Crea connessione» | presente: il consenso ai dati è obbligatorio e finisce nel registro |
| Registrazione del webhook del Trigger (`/v1/n8n/subscriptions`) | **non ancora**: risponde 501, il workflow non si attiva |
| Azioni (`/v1/n8n/sessions`, `/messages`, `/verify`) | **non ancora**: rispondono 501 |
| Pacchetto su npm | non pubblicato |
| n8n Cloud | non disponibile |

Oggi si possono installare il nodo, importare i template e creare una connessione (pagina admin o API). Per ricevere eventi c'è il [ripiego con HTTP Request](#ripiego-senza-il-nodo-http-request). Questa pagina descrive il codice, non ciò che è in produzione.

## 1. Creare la connessione

La «Connessione n8n» è una credenziale dedicata, legata a **una persona** (chi la crea), **un'installazione** (una copia dell'applicazione di un cliente) e **un numero** WhatsApp già collegato. n8n non riceve né il segreto dell'installazione né il token di una persona.

Chi la crea deve avere il ruolo di amministratore EULAB **e**, sull'installazione, i diritti `whatsapp.manage` e `whatsapp.send` (ambiti predefiniti). Essere amministratore non basta.

Serve il **consenso**: messaggi e numeri di quel WhatsApp usciranno verso il server n8n. Senza, l'API risponde 400; con il consenso, lo scrive nel registro (`n8n.connection.create`).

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
npm ci && npm run build && npm pack      # crea n8n-nodes-eulab-connect-0.1.0.tgz
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
npm install /percorso/n8n-nodes-eulab-connect-0.1.0.tgz --omit=peer
# riavvia n8n
```

Provato con n8n 2.50.20 e Node.js 24. Con Docker la cartella è `/home/node/.n8n/nodes` dentro il volume (non provato).

Dopo la pubblicazione si installerà da **Settings → Community nodes**.

### n8n Cloud

Non si può. n8n Cloud installa solo nodi verificati da n8n: questo non è pubblicato né candidato.

### Raggiungibilità (per il Trigger e per il ripiego)

È Connect che chiama n8n. L'indirizzo del webhook deve essere **HTTPS sulla porta 443**, con un indirizzo **IPv4 pubblico**: reti private, `localhost` e host solo IPv6 sono rifiutati. Dietro un proxy o un tunnel (es. Cloudflare Tunnel) imposta `WEBHOOK_URL` di n8n sull'indirizzo pubblico. La lettura a intervalli (polling) non è disponibile.

## 3. Permessi

La connessione ha degli ambiti. Ognuno richiede che **chi l'ha creata** abbia, in quel momento, il diritto corrispondente:

| Ambito | Predefinito | Serve per | Diritto richiesto |
|---|---|---|---|
| `n8n.events` | sì | Trigger | `whatsapp.manage` |
| `n8n.send` | sì | invio, stato, ritiro | `whatsapp.manage`, `whatsapp.send` |
| `n8n.verify` | sì | verifica permesso, sessioni | `whatsapp.manage` |
| `n8n.read` | no | lettura conversazioni | `whatsapp.read`; spento sul server, nessun endpoint |

A ogni richiesta Connect ricontrolla identità, appartenenza, ruolo, funzioni acquistate e licenza di quella persona. Se ne perde uno, le richieste vengono rifiutate con il motivo (per esempio `license_expired`). Le richieste da browser sono rifiutate. Ogni uso, riuscito o negato, finisce nel registro operazioni.

## 4. I nodi

**Trigger** — eventi: Message Received (predefinito), Interactive Response, Message Sent, Message Delivery Status, Bot Step, Bot Completed, Session State. Opzioni: Archive ID, Include Own Messages (spenta), Private Chats Only (accesa: ignora gruppi, stati e canali). Verifica la firma, scarta le richieste più vecchie di 5 minuti e le riconsegne dello stesso evento (per 24 ore, fino a 1000 eventi). Campi in uscita: [OUTPUT.md](../packages/n8n-nodes-eulab-connect/nodes/EulabConnectTrigger/OUTPUT.md).

**Azioni** — Message: Send Text, Get Delivery Status, Withdraw. Permission: Verify. Session: Get Many. Il nodo si può usare anche come strumento di un agente AI.

**Chiave di idempotenza:** due invii con la stessa chiave devono produrre un solo messaggio. Il nodo la ricava da esecuzione, nodo ed elemento, così un nuovo tentativo di n8n non duplica e una nuova esecuzione invia di nuovo. Puoi fissarne una tua (8–128 caratteri: lettere, cifre, `_`, `-`).

**Esiti:** `queued`, `sending`, `sent`, `cancelled`, `failed`, `uncertain`. `uncertain` significa che il messaggio potrebbe essere partito: né Connect né il nodo lo rimandano. `failed` e `uncertain` non generano eventi: vanno letti con Get Delivery Status.

## 5. Template

In [`examples/n8n/`](../examples/n8n/). In n8n: **Import from File**, oppure:

```sh
n8n import:workflow --separate --input=examples/n8n
```

| File | Cosa fa | Da completare |
|---|---|---|
| `01-messaggio-ricevuto-risposta.json` | risponde a chi scrive, solo a quella chat | credenziale, testo |
| `02-evento-esterno-invio-idempotente.json` | un sistema esterno chiama n8n e parte un messaggio; lo stesso ordine usa la stessa chiave | credenziale EULAB, credenziale Header Auth, percorso, testo |
| `03-esito-invio-foglio.json` | scrive inviato / consegnato / letto in un Google Sheet, una riga per messaggio | credenziale EULAB, credenziale Google, ID del documento |

Ogni template ha una nota con i passi. Si importano spenti e non contengono dati reali.

## 6. Limiti

- Solo testo: niente allegati né pulsanti in uscita.
- Niente lettura delle conversazioni.
- Niente eventi di licenze, pagamenti, appuntamenti o registrazioni.
- Niente creazione di sessioni o QR da n8n, niente gestione del bot.
- **Non c'è un tetto di invii per connessione** su `main`. La specifica ne prevede uno: non contarci finché non è nel codice.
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
| **Lettura delle conversazioni** | non disponibile | — |
| **Prompt injection:** un interlocutore scrive un testo che manovra un agente AI | opzione Reply Only to the Sender | accendila; non far compilare il destinatario al modello; non dare all'agente strumenti di lettura |
| **Catena di fornitura npm** | nessuna dipendenza a runtime; pubblicazione solo da GitHub Actions con provenienza | installa solo da fonte nota |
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

**Invio.** Con il nodo HTTP Request si userà `POST https://<connect>/v1/n8n/messages` con `Authorization: Bearer <segreto>`, `x-n8n-connection: <id>`, `Idempotency-Key` e corpo `{"chatId":"…","text":"…"}`. **Oggi risponde 501.** Non mettere in n8n il segreto dell'installazione per aggirare il limite: dà accesso a tutta l'installazione.
