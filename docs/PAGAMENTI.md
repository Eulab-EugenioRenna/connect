# Pagamenti: contratto fra Stripe, Connect e i prodotti EULAB

Versione **1 (bozza del 20/12/2026: catalogo dichiarato dal prodotto, una password sola in Connect)**. È l'unico testo di riferimento: Connect e i prodotti (Menu AI per primo, poi ALORA e NEXORA) si scrivono contro questo file. Chi ha bisogno di cambiarlo lo cambia qui, prima del codice.

Stato verificato il **26/12/2026** su `main` (`8db35f1`): il gateway Connect è implementato (catalogo, checkout, webhook Stripe, attivazione, portale, pausa/ripresa e admin Pagamenti; task EUL-2019 ed EUL-2020). La prova automatica usa Stripe simulato: non sostituisce il collaudo con Stripe autentico in modalità test. Secondo lo stato di progetto, in produzione la vendita online resta spenta e nessun catalogo è pubblicato sullo Stripe reale; questa verifica del codice non certifica la configurazione corrente del server.

**Parti del contratto ancora da completare:** `limits.users` è applicato (§ 3.1, dal 30/12/2026); il percorso amministrativo `source: "contract"` non è implementato. La revoca della singola app esiste nelle API e nel client server; la facciata `application.team` espone per ora solo `createUser`. Il ruolo del pagante è `owner`. Decisione del 29/12/2026: il primo rinnovo non pagato sospende le funzioni (§ 6); solo il titolare può entrare per pagare (§ 10). Confronto e piano residuo: [EUL-2019](https://paperclip.eulab.cloud/EUL/issues/EUL-2019#document-confronto-main).

## 1. Regole di fondo

1. **Un solo account Stripe (EULAB) e un solo webhook Stripe: quello di Connect.** I prodotti non hanno chiavi Stripe, non creano sessioni di pagamento e non ricevono webhook da Stripe.
2. **Connect è la fonte di verità** su piano, stato del pagamento e diritto di accesso. Il prodotto tiene una copia, aggiornata dagli eventi di Connect, e in caso di dubbio rilegge da Connect.
3. **Il prodotto decide cosa mostrare, Connect decide se si entra.** Il prodotto apre o chiude l'area cliente guardando un solo campo: `access`.
4. Il catalogo (piani, componenti aggiuntivi, prezzi e funzioni comprese) lo **dichiara il prodotto**, come oggi dichiara le funzioni; Connect lo approva e lo pubblica su Stripe. Il prodotto usa solo i **codici**, mai gli ID di Stripe.
5. Gli eventi sono a stato pieno e si possono riapplicare: ogni evento porta tutta la situazione dell'abbonamento, non una differenza.
6. **Una password sola, in Connect.** Il prodotto non conserva password: il login è «Accedi con EULAB» (SSO) e il prodotto tiene solo il profilo locale (§ 10).
7. La vendita a contratto usa lo stesso modello: un abbonamento con `source: "contract"`, inserito dall'admin di Connect, produce gli stessi eventi.

## 2. Nomi e identificativi

| Nome | Cos'è | Esempio |
|---|---|---|
| `appId` | il prodotto, in Connect | `menu-ai`, `alora` |
| `sourceId` | il deployment del prodotto che parla con Connect (credenziale backend) | `menu-ai-production` |
| `customerId` | l'azienda cliente in Connect (uuid). **È la chiave dell'abbonamento** | |
| `localTenantId` | la stessa azienda dentro il prodotto. Per un cliente nuovo lo assegna Connect all'attivazione e il prodotto lo crea in `provision()` (§ 10); per un cliente migrato è quello che il prodotto aveva già | `tenant-3f…` |
| `activationRequestId` | la richiesta di attivazione di un cliente nuovo, prima del pagamento (§ 10) | |
| `plan` | codice del piano, minuscolo | `base`, `pro`, `premium` |
| `cycle` | `month` oppure `year` | |
| `addons` | codici dei componenti aggiuntivi attivi | `["design-pro"]` |

Il legame `localTenantId` ↔ `customerId` è esplicito e lo tiene Connect (lo stesso delle pratiche di attivazione e migrazione). Non si deduce mai da email o nome.

## 3. Catalogo: lo dichiara il prodotto, come le funzioni

Connect è il **gateway**: non ha prezzi suoi. Ogni prodotto dichiara cosa vende nello stesso file in cui oggi dichiara le funzioni (`/.well-known/eulab-connect.json`, matrice delle funzioni), con `schemaVersion: 2` e una sezione `billing`:

```json
{
  "schemaVersion": 2,
  "appId": "menu-ai",
  "version": 8,
  "functions": [
    { "key": "menu.edit", "name": "Modifica menu" },
    { "key": "promo.own", "name": "Promozioni proprie" },
    { "key": "network.hide", "name": "Nascondi annunci della rete" },
    { "key": "design.pro", "name": "Design Pro" }
  ],
  "billing": {
    "currency": "eur",
    "taxBehavior": "inclusive",
    "plans": [
      { "key": "base",    "name": "Base",    "functions": ["menu.edit"],                               "prices": { "month": 2900, "year": 31320 } },
      { "key": "pro",     "name": "Pro",     "functions": ["menu.edit", "promo.own"],                  "prices": { "month": 4900, "year": 52920 } },
      { "key": "premium", "name": "Premium", "functions": ["menu.edit", "promo.own", "network.hide"],  "prices": { "month": 6900, "year": 74520 } }
    ],
    "addons": [
      { "key": "design-pro", "name": "Design Pro", "functions": ["design.pro"], "prices": { "month": 1499, "year": 16189 } }
    ]
  }
}
```

Regole della dichiarazione:

- importi in centesimi; `taxBehavior` dice se i prezzi includono l'IVA (oggi `"inclusive"`, forfettario senza IVA: vedi § 12);
- ogni funzione citata in `billing` deve esistere in `functions`;
- un piano o un addon non si cancella: si toglie dalla vendita con `"archived": true`, così chi lo ha già non perde nulla;
- `limits` (facoltativo, per esempio `{ "users": 5 }`): posti compresi nel piano, applicati da Connect (§ 3.1).

Cosa fa Connect con la dichiarazione:

1. la legge come oggi legge le funzioni e mostra le differenze nell'admin;
2. in **prova** la pubblica su Stripe da sola; in **produzione** serve l'ok di un amministratore EULAB, perché sono soldi veri;
3. su Stripe crea o aggiorna un prodotto per piano/addon con id `<appId codificato>__<codice>` (es. `menu-ai__pro`; `_`, `.` e `:` nell’ID app diventano `_u`, `_d` e `_c`) e un prezzo per ciclo con `lookup_key` = `<appId>.<codice>.<ciclo>` (es. `menu-ai.pro.year`);
4. Stripe non permette di cambiare l'importo di un prezzo: un prezzo nuovo diventa un nuovo prezzo Stripe, la `lookup_key` passa a lui, il vecchio viene archiviato. **Chi è già abbonato resta al vecchio prezzo** finché non si decide altrimenti;
5. aggiorna la configurazione del portale clienti dell'app (piani fra cui si può passare).

Un abbonamento = un piano + zero o più addon, tutti sullo stesso ciclo e nello **stesso** abbonamento Stripe (righe diverse).

**Piani e ruoli, stesso meccanismo.** Il piano pagato stabilisce le funzioni **comprate** dall'azienda (licenza ed `entitlements`, come oggi); i ruoli dati alle persone possono contenere solo funzioni comprate. Il controllo di accesso resta quello di oggi (`authorize`): licenza attiva, funzione comprata e abilitata, ruolo della persona.

`GET /v1/billing/catalog` restituisce il catalogo pubblicato con i prezzi, per la pagina prezzi del prodotto.

### 3.1 Posti del piano (`limits.users`)

Vale il limite del piano **pubblicato**, mai quello della dichiarazione ancora da pubblicare. Senza `limits.users` non c'è limite. I `limits` degli addon non sono applicati.

**Chi occupa un posto:** ogni persona con almeno un ruolo dell'app, contata una volta per azienda e app, **titolare compreso**, se l'appartenenza è abilitata, l'identità è attiva e l'accesso non è revocato. Revocare un accesso libera il posto. Più installazioni della stessa app non moltiplicano i posti.

**Dove si controlla** (con un lucchetto per azienda e app, quindi due richieste insieme non prendono lo stesso ultimo posto): creazione dal prodotto (`/v1/users/mirror` con `application`), assegnazione ruoli e ripristino della squadra, migrazione degli utenti, appartenenze e identità riattivate dall'amministratore, collegamento WordPress che riabilita un'appartenenza, sblocco di una persona della registrazione aperta. Oltre il limite: `409 seat_limit_reached` con `limit`; nulla resta a metà. Ripetere una richiesta già riuscita non occupa un secondo posto.

**Cambio piano e nuovo pagamento:** se la squadra attiva non sta nel piano richiesto, `change` e `checkout` rispondono `409 team_exceeds_plan` con `users` e `limit` **prima** di chiamare Stripe; pari capienza è valida. Nessuno viene espulso. Finché un cambio è in corso o in attesa di pagamento vale il limite più stretto fra piano attuale e richiesto. Per un'azienda senza abbonamento, una sessione di pagamento aperta (al massimo 24 ore) tiene il limite del suo piano.

**Cosa non è coperto**, per scelta:

- funzioni date alla singola persona e ruolo «Ospite» della registrazione aperta: non sono posti;
- utenti locali o collegamenti WordPress senza ruolo: non sono posti;
- licenze gestite a mano, senza abbonamento Stripe: nessun limite;
- cambi di piano fatti dalla Dashboard Stripe: Connect li conosce solo dopo, non può impedirli; il nuovo limite blocca le aggiunte successive, senza espulsioni. Lo stesso se il catalogo pubblicato abbassa il limite di un piano;
- il portale clienti non deve permettere il cambio piano: con limiti pubblicati Connect legge la configurazione e, se il cambio è acceso, non apre il portale (`503 portal_plan_change_enabled`).

## 4. Dal prodotto a Connect

Chiamate **solo dal backend** del prodotto, mai dal browser.

- Base: `https://connect.eulab.cloud`
- `Authorization: Bearer <segreto della sorgente>` e `X-Connect-Source: <sourceId>` (le stesse credenziali di `app-onboarding`, vedi [ATTIVAZIONE-MIGRAZIONE.md](ATTIVAZIONE-MIGRAZIONE.md))
- JSON, `Cache-Control: no-store`
- Le scritture vogliono `Idempotency-Key`: stessa chiave e stesso corpo = stessa risposta; stessa chiave e corpo diverso = `409 idempotency_conflict`
- Errori: `{ "code": "...", "message": "..." }` con stato HTTP coerente. Codici: `unknown_plan`, `unknown_addon`, `already_subscribed`, `no_subscription`, `billing_disabled`, `activation_closed`, `tenant_suspended`, `seat_limit_reached`, `team_exceeds_plan`, `portal_plan_change_enabled`, `idempotency_conflict`, `billing_unavailable`, `not_pausable`, `not_paused`, `subscription_paused`

### 4.1 `POST /v1/billing/checkout`

Avvia il pagamento. Due forme, mai insieme:

```json
{ "activationRequestId": "9c1e…", "plan": "pro", "cycle": "month", "addons": ["design-pro"],
  "successUrl": "https://menu.example/pagamento/esito?checkout={CHECKOUT_ID}", "cancelUrl": "https://menu.example/pagamento?annullato=1" }
```

cliente **nuovo**: la richiesta di attivazione creata alla registrazione (§ 10). Email e nome del titolare li prende Connect dalla richiesta.

```json
{ "localTenantId": "tenant-3f…", "plan": "pro", "cycle": "month", "addons": [], "successUrl": "…", "cancelUrl": "…" }
```

cliente **già attivo** senza abbonamento (per esempio un cliente migrato, o uno che aveva disdetto).

Risposta `201`: `{ "checkoutId": "co_…", "url": "https://checkout.stripe.com/…", "expiresAt": "…" }`. Il prodotto manda il cliente su `url`. `{CHECKOUT_ID}` in `successUrl` viene sostituito da Connect. `successUrl` e `cancelUrl` devono stare su un'origine registrata per la sorgente.

Errori: `409 already_subscribed` se c'è già un abbonamento con `access: true` (si usa `change`) o `past_due` (il titolare regolarizza il rinnovo dal portale, senza creare un abbonamento nuovo); `409 billing_disabled` se la vendita online dell'app è spenta; `404` se la richiesta di attivazione o il `localTenantId` non appartengono alla sorgente.

### 4.2 `POST /v1/billing/checkout/confirm`

`{ "checkoutId": "co_…" }` → `{ "paid": true|false, "subscription": <oggetto § 6> | null }`.

Serve al ritorno del cliente dalla pagina di pagamento, se l'evento non è ancora arrivato. Connect controlla con Stripe e, se pagato, applica lo stesso passaggio del webhook (una volta sola).

### 4.3 `POST /v1/billing/change`

`{ "localTenantId": "tenant-3f…", "plan": "premium", "cycle": "year", "addons": [] }` (si manda la situazione **voluta**, completa).

Connect aggiorna le righe dell'abbonamento; conguagli e date li calcola Stripe. Risposta `200` con l'oggetto § 6 aggiornato; lo stesso stato arriva anche come evento. Se il cambio richiede un pagamento che il cliente deve confermare, la risposta ha in più `"actionUrl"`.

### 4.4 `POST /v1/billing/portal`

`{ "localTenantId": "tenant-3f…", "returnUrl": "https://menu.example/app/impostazioni" }` → `{ "url": "…" }`. Portale di Stripe per carta, fatture e disdetta.

### 4.6 `POST /v1/billing/pause` e `POST /v1/billing/resume`

Decisione di Eugenio (21/12/2026): **la pausa spegne il servizio e conserva i giorni già pagati.**

`{ "localTenantId": "tenant-3f…" }`, con `Idempotency-Key`. Risposta `200` con l'oggetto § 6; lo stesso stato arriva anche come evento.

**Pausa:**
- Si può mettere in pausa solo un abbonamento `active` o `trialing` senza disdetta in corso. Altrimenti `409 not_pausable`: chi ha un rinnovo da pagare deve pagare prima, chi ha disdetto lascia scadere.
- Con la pausa diventa `status: "paused"` e `access: false`: licenza sospesa, menu e funzioni spenti ovunque.
- `pause.remainingDays` dice quanti giorni pagati restano da parte.
- Stripe non incassa più: le fatture del periodo in pausa vengono annullate.

**Ripresa:**
- Solo da `paused`, altrimenti `409 not_paused`.
- I giorni conservati tornano tutti, senza addebito: lo stato diventa `trialing` fino alla nuova `currentPeriodEnd`, poi i rinnovi ripartono da lì.
- Se restava meno di un'ora, il nuovo periodo parte subito e si paga alla ripresa.

**Durata:** non c'è una durata massima: la pausa finisce solo con la ripresa (o con la disdetta dal portale). Mentre è in pausa non si apre un secondo abbonamento: il pagamento nuovo (§ 4.1) risponde `409 subscription_paused`. Chi vuole un altro piano riprende e poi cambia (§ 4.3).

### 4.5 `GET /v1/billing/subscription?localTenantId=tenant-3f…`

L'oggetto § 6, oppure `404 no_subscription`. È la lettura di riallineamento: il prodotto la usa all'avvio, dopo un errore, o quando sospetta di aver perso un evento.

## 5. Da Stripe a Connect

`POST https://connect.eulab.cloud/v1/billing/stripe/webhook`, firma di Stripe verificata sul corpo grezzo. Eventi usati: `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.paid`, `invoice.payment_failed`. Ogni evento Stripe viene applicato una sola volta (registro per id evento) e l'ordine non conta: Connect rilegge sempre l'abbonamento da Stripe prima di scrivere.

Al **primo pagamento riuscito** di un cliente nuovo (`activationRequestId`), Connect completa da solo la pratica di attivazione, la stessa che oggi esegue un amministratore:

1. crea l'azienda (`customerId`) e il suo `localTenantId` per il prodotto;
2. crea l'identità Connect del titolare con la password scelta alla registrazione, collegata al suo utente locale, con il ruolo `owner` e tutte le funzioni del piano;
3. crea la licenza dell'app, attiva, con le funzioni del piano e degli addon;
4. scrive tutto nel registro operazioni.

**Email già di un account EULAB** (per esempio un cliente ALORA che compra Menu AI): Connect **aggiunge l'app a quell'account**, senza fermare il cliente. L'azienda è nuova e lui ne è l'unico titolare, quindi nessuno ottiene accesso ai dati di altri. La password scelta alla registrazione viene scartata: entra con la sua password EULAB di sempre, e Connect gli scrive un'email per dirglielo (avvisa anche chi non avesse fatto l'acquisto). Il prodotto, nel modulo di registrazione, scrive: «Hai già un account EULAB? Usa la stessa email: entrerai con la tua password di sempre».

Restano a un amministratore solo i casi rari: due account diversi per la stessa email, account disattivato, account amministrativo EULAB. Il pagamento resta valido e l'evento parte appena l'amministratore chiude la pratica. Password rifiutata dalle regole di sicurezza = `contact_admin`.

Questa attivazione senza amministratore vale **solo** per le app con la vendita online accesa in Connect; per le altre resta la pratica con l'ok manuale.

## 5.1 Funzioni e ruoli dopo il pagamento

Il piano decide le funzioni **comprate** dalla licenza; ogni cambio di piano o di addon le aggiorna. Una funzione che esce dal piano viene tolta anche dai ruoli dell'azienda. Il titolare dà ruoli alla squadra solo dentro le funzioni comprate.

## 6. L'abbonamento, come lo vede il prodotto

```json
{
  "appId": "menu-ai",
  "localTenantId": "tenant-3f…",
  "customerId": "6b0e…",
  "version": 7,
  "source": "stripe",
  "plan": "pro",
  "cycle": "month",
  "addons": ["design-pro"],
  "status": "active",
  "access": true,
  "currentPeriodEnd": "2027-01-20T10:00:00Z",
  "cancelAtPeriodEnd": false,
  "pause": null,
  "bundle": null,
  "lastPayment": { "amount": 6399, "currency": "eur", "at": "2026-12-20T10:00:00Z" }
}
```

- Importi in **centesimi**, date ISO 8601 in UTC.
- `pause`: `null`, oppure `{ "since": "2026-12-21T10:00:00Z", "remainingDays": 12 }` quando `status` è `paused` (§ 4.6). Nuovo nella 0.16 del kit: chi usa la 0.15 lo ignora.
- `bundle`: `null`, oppure il codice del pacchetto che include questo piano (§ 11). Oggi è sempre `null`.
- `version` cresce di uno a ogni cambio. Il prodotto ignora ciò che ha `version` minore o uguale a quella che ha già salvato.
- `status` è quello di Stripe, senza traduzioni: `trialing`, `active`, `past_due`, `canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`. Per i contratti: `active` o `canceled`.
- `access` lo calcola Connect, ed è l'unico campo su cui il prodotto apre o chiude:

| `status` | `access` |
|---|---|
| `trialing`, `active` (con piano riconosciuto) | `true` |
| `past_due` e tutti gli altri | `false` |

Chi disdice mantiene l'accesso fino a `currentPeriodEnd` se resta in regola (`cancelAtPeriodEnd: true`), poi diventa `canceled`. Al primo rinnovo non pagato, appena Connect rileva `past_due`, le funzioni sono sospese. Stripe può ritentare l'incasso ma non concede accesso durante i tentativi; se il pagamento riesce e Stripe torna `active`, Connect ripristina le funzioni salvo sospensione amministrativa.

Quando `access` è `false` Connect sospende anche la licenza: le funzioni cadono ovunque, non solo nel prodotto. L'accesso SSO cade per tutti tranne il **titolare**, che entra solo per pagare o riprendere (§ 10).

## 7. Da Connect al prodotto

Un solo tipo di evento: **`billing.subscription.updated`**, mandato a ogni cambio di `version`.

Consegna con il meccanismo dei webhook di Connect già in uso:

- `POST` all'indirizzo registrato dalla sorgente con `PUT /v1/billing/webhook` (§ 9), HTTPS, porta 443
- intestazioni `x-eulab-event-id`, `x-eulab-timestamp` (secondi), `x-eulab-signature` = HMAC-SHA256 in esadecimale di `<timestamp>.<corpo grezzo>` con il segreto del webhook
- verifica con `verifyWebhook(secret, rawBody, timestamp, signature)` di `@eulab/connect`; scarto oltre 5 minuti
- risposta `2xx` entro 10 secondi = consegnato; altrimenti Connect riprova con attese crescenti

Corpo:

```json
{
  "id": "evt-uuid",
  "kind": "billing.subscription.updated",
  "createdAt": "2026-12-20T10:00:02Z",
  "installationId": "uuid dell'installazione del cliente",
  "sessionId": null,
  "payload": {
    "reason": "checkout_completed",
    "subscription": { "…": "oggetto del § 6" }
  }
}
```

`reason` è solo informativo (per messaggi ed email del prodotto): `checkout_completed`, `renewed`, `payment_failed`, `plan_changed`, `cancel_scheduled`, `cancel_reverted`, `canceled`, `reactivated`, `paused`, `resumed`, `contract`. **La logica del prodotto non deve dipendere da `reason`**, solo da `subscription`.

Lo stesso cambio arriva, come evento a parte, alle connessioni n8n con ambito `n8n.billing` ([N8N.md](N8N.md)): stesso `payload`, ma `installationId` è quello della connessione. Non dipende dal webhook della sorgente e non lo sostituisce.

Cosa fa il prodotto quando riceve l'evento:

1. verifica la firma; se non torna, `401`;
2. se ha già visto `x-eulab-event-id`, risponde `200` e basta;
3. se `subscription.version` è minore o uguale a quella salvata per quel `customerId`, risponde `200` e basta;
4. altrimenti salva l'oggetto così com'è e allinea il proprio stato (piano dei menu, componenti aggiuntivi, area cliente aperta o chiusa secondo `access`);
5. risponde `200`.

## 8. Ambienti e prova

- Connect usa le chiavi di prova di Stripe finché Eugenio non accende quelle vere; il contratto è identico.
- Ogni sorgente dichiara il proprio ambiente; una sorgente di sviluppo non vede gli abbonamenti di produzione.
- La «modalità prova senza addebito» di un prodotto (dati demo) resta **dentro il prodotto** e non chiama Connect.

## 9. Cosa serve a un prodotto per collegarsi

Glielo dà Connect (dall'admin, una volta sola):

```
CONNECT_API_URL=https://connect.eulab.cloud
CONNECT_SOURCE_ID=menu-ai-production
CONNECT_SOURCE_SECRET=…        # credenziale backend della sorgente
CONNECT_WEBHOOK_SECRET=…       # per verificare gli eventi di Connect
```

Per l'accesso (§ 10) servono in più le impostazioni della facciata applicativa (`ConnectApplication`): store PostgreSQL del prodotto, chiave di cifratura, adattatori `verifyLegacy`, `provision`, `restrict`. Elenco completo in `packages/sdk/INTEGRATION.md`.

Le origini ammesse per `successUrl`, `cancelUrl`, `returnUrl` e per il ricevitore di eventi sono quelle della sorgente, registrate in Connect.

L'indirizzo del ricevitore di eventi lo registra il prodotto stesso, dal backend, con le credenziali della sorgente:

```
PUT /v1/billing/webhook   { "url": "https://menu.example/api/connect/events" }   →   { "url": "…", "secret": "…" }
```

Il `secret` è `CONNECT_WEBHOOK_SECRET`: si vede **solo in questa risposta**. Richiamare l'endpoint genera un segreto nuovo (rotazione) e vale da subito per tutti i clienti della sorgente.

## 10. Accesso: una password sola, in Connect

Decisione di Eugenio (20/12/2026): **la password vive solo in Connect**. Il prodotto non salva password né hash; il login è «Accedi con EULAB» e il prodotto tiene il **profilo locale** (dati dell'azienda, menu, impostazioni) collegato all'identità Connect. Una password per tutti i prodotti EULAB, e togliere un accesso vale subito ovunque.

Il prodotto usa la facciata applicativa di `@eulab/connect` (`ConnectApplication`, vedi `packages/sdk/INTEGRATION.md`), la stessa di ALORA. I tre casi:

**Cliente nuovo: registrazione, pagamento, accesso.**
1. Il modulo di registrazione del prodotto raccoglie nome dell'attività, nome, cognome, email e password, e chiama `activation.submit({kind:'activation',companyName,applicant,initialPassword,consentVersion,idempotencyKey},ctx)`. La password passa dal backend del prodotto a Connect, cifrata e con scadenza; il prodotto non la salva. Risposta: `requestId` (= `activationRequestId`).
2. Il prodotto chiama il pagamento (§ 4.1) con `activationRequestId` e manda il cliente su Stripe.
3. Pagato: Connect completa l'attivazione (§ 5) e manda l'evento (§ 7).
4. Il cliente entra con «Accedi con EULAB», **email e password scelte alla registrazione**. Al primo accesso `provision()` del prodotto crea il profilo locale con `localTenantId` e `localUserId` assegnati da Connect.

**Cliente già registrato nel prodotto (prima di Connect).** Al login `auth.signIn({email,password})` risponde `migration_required`: il cliente dà il consenso e **la password che usava diventa la sua password Connect**; il profilo locale resta quello di prima. Poi, se non ha un abbonamento, `checkout` con il suo `localTenantId`.

**Persone della squadra.** Le aggiunge il titolare dal prodotto con `application.team.createUser(sessionId,input)`: identità Connect collegata al profilo locale, ruolo scelto, dentro le funzioni comprate e il numero di utenti del piano.

Il kit `@eulab/connect` 0.16 aggiunge `application.billing.pause|resume` e il campo `pause` (§ 4.6). La 0.15 aggiunge i metodi dei pagamenti (`application.billing.checkout|confirm|change|portal|subscription`) e i tipi del catalogo e dell'evento: il prodotto li usa invece delle chiamate HTTP del § 4, che restano il riferimento.

**Accesso solo per pagare.** Decisione di Eugenio (21/12/2026): chi ha già un profilo e ha l'abbonamento chiuso (disdetto, non pagato, in pausa) deve poter rientrare per pagare o riprendere.

**Quando vale.** Una licenza sospesa **dai pagamenti** (Connect lo registra in `licenses.suspended_by = 'billing'`) non blocca il login del **titolare** (ruolo locale `owner`).

**Cosa riceve il titolare.** Il login riesce con `permissions: []`, e `/v1/access` risponde `canLogin: true`, `reason: "billing_only"` e nessuna funzione.

**Cosa deve fare il prodotto.**
- Lo riconosce da `access: false` sull'abbonamento.
- Gli mostra solo la pagina di pagamento: nuovo pagamento con `localTenantId` (§ 4.1) oppure ripresa (§ 4.6).

**Chi resta fuori.**
- Le persone della squadra restano fuori.
- Una sospensione decisa da un amministratore (`suspended_by = 'admin'`) blocca tutti, e un pagamento non la toglie.

## 11. Pensato per EULAB One (pacchetto, in futuro)

Idea di Eugenio (20/12/2026): un giorno **EULAB One**, un pagamento per tutti i prodotti EULAB. Non si costruisce ora, ma il modello non deve impedirlo:

- **Dentro Connect un abbonamento dà licenze, al plurale.** Un abbonamento normale ne dà una (app + piano); un pacchetto ne dà più di una (`menu-ai.pro`, `alora.pro`, …). Le tabelle si fanno così fin dall'inizio, anche se oggi c'è una sola riga.
- **Il pacchetto non lo dichiara un prodotto**: è un catalogo di EULAB, gestito nell'admin di Connect, che cita piani già dichiarati dai prodotti (stesse funzioni, nessuna copia).
- **La chiave comune è l'azienda (`customerId`), non il `localTenantId`**, che vale dentro un solo prodotto. Un'azienda con EULAB One che apre un secondo prodotto viene riconosciuta tramite l'accesso Connect (SSO) e il legame esplicito azienda ↔ tenant locale che Connect già gestisce. Per questo il pacchetto arriva dopo l'SSO nei prodotti.
- **Per il prodotto non cambia nulla**: riceve lo stesso `billing.subscription.updated` con il suo `plan` e il suo `access`. Un campo in più, `bundle` (per esempio `"eulab-one"` oppure `null`), serve solo per scrivere «incluso in EULAB One» e nascondere il pulsante «cambia piano».

## 12. Punti aperti

- **Fiscalità (decisione di Eugenio, 26/12/2026, EUL-2085).**
  - Regime forfettario: i prezzi del catalogo sono finali, senza IVA (`taxBehavior: "inclusive"` vuol dire solo «l'importo è quello pagato»). Stripe Tax resta spento.
  - Marca da bollo da 2 € sulle fatture oltre 77,47 €: la paga EULAB, il cliente non paga nulla in più e i prezzi non cambiano.
  - Fattura elettronica (SDI): per ora **nessuna fattura e nessuna integrazione in Connect**. EULAB usa già i suoi sistemi di fatturazione, fuori da Connect. Connect non emette fatture, non sceglie né attiva un servizio SDI e non raccoglie ancora i dati di fatturazione al checkout.
  - Quando si riprenderà: la proposta con testo, regole e confronto dei servizi SDI è nel documento `proposta-fiscalita` di EUL-2085 (da riconfermare con il commercialista: N2.2, bollo virtuale, fattura ai privati, soglie 85.000/100.000 €).
  - Soglia di 85.000 € di ricavi: sopra si esce dal forfettario e serve l'IVA; il catalogo passerebbe a prezzi con IVA (cambio di questo contratto e dei prezzi pubblicati). Il controllo della soglia non è in Connect.
- Prova gratuita: non prevista in questa versione.
- Si usano anche le «Entitlements» di Stripe (funzioni agganciate ai prodotti)? Proposta: no, le funzioni comprate le calcola Connect, per non avere due fonti di verità.
- Cambio prezzo per chi è già abbonato: proposta, resta al vecchio prezzo.
- Per quanto restano i dati di chi ha `access: false`: lo decide ogni prodotto, non questo contratto.
- ~~Numero massimo di utenti per piano~~: deciso il 29/12/2026 e applicato (§ 3.1).


## Configurazione Stripe live (20/12/2026)

Account Stripe «Eulab» `acct_1U0IToDgVDuDVXY8`, attivo (incassi e accrediti abilitati).
- Webhook `we_1UoYVtDgVDuDVXY8xKQomF63` → `https://connect.eulab.cloud/v1/billing/stripe/webhook`, API `2026-12-16.endive`, eventi: checkout.session.completed, customer.subscription.created/updated/deleted/paused/resumed, invoice.paid, invoice.payment_failed. La firma è in `STRIPE_WEBHOOK_SECRET` sul server (mai stampata).
- Portale clienti di Connect `bpc_1UoYW5DgVDuDVXY8YLjGPtuK` (`STRIPE_PORTAL_CONFIGURATION`): carta, fatture, dati di fatturazione, disdetta a fine periodo con motivo. Il cambio piano è spento nel portale: passa da Connect (`billing.change`). Il portale predefinito dell'account resta a PortfolioHub.
- `STRIPE_SECRET_KEY`: chiave con permessi limitati creata da Eugenio nella dashboard e copiata sul server senza passare dall'assistente.
- L'account ha anche il webhook e il prodotto di PortfolioHub: non toccarli.
