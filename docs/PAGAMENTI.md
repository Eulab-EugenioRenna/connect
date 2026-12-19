# Pagamenti: contratto fra Stripe, Connect e i prodotti EULAB

Versione **1 (bozza del 20/12/2026)**. È l'unico testo di riferimento: Connect e i prodotti (Menu AI per primo, poi ALORA e NEXORA) si scrivono contro questo file. Chi ha bisogno di cambiarlo lo cambia qui, prima del codice.

Stato: contratto da confermare con Eugenio; lato Connect non ancora implementato (task EUL-2019 e EUL-2020).

## 1. Regole di fondo

1. **Un solo account Stripe (EULAB) e un solo webhook Stripe: quello di Connect.** I prodotti non hanno chiavi Stripe, non creano sessioni di pagamento e non ricevono webhook da Stripe.
2. **Connect è la fonte di verità** su piano, stato del pagamento e diritto di accesso. Il prodotto tiene una copia, aggiornata dagli eventi di Connect, e in caso di dubbio rilegge da Connect.
3. **Il prodotto decide cosa mostrare, Connect decide se si entra.** Il prodotto apre o chiude l'area cliente guardando un solo campo: `access`.
4. Il catalogo (piani, cicli, componenti aggiuntivi, prezzi) vive in Connect, collegato ai prezzi di Stripe. Il prodotto usa solo i **codici**, mai gli ID di Stripe.
5. Gli eventi sono a stato pieno e si possono riapplicare: ogni evento porta tutta la situazione dell'abbonamento, non una differenza.
6. La vendita a contratto usa lo stesso modello: un abbonamento con `source: "contract"`, inserito dall'admin di Connect, produce gli stessi eventi.

## 2. Nomi e identificativi

| Nome | Cos'è | Esempio |
|---|---|---|
| `appId` | il prodotto, in Connect | `menu-ai`, `alora` |
| `sourceId` | il deployment del prodotto che parla con Connect (credenziale backend) | `menu-ai-production` |
| `localTenantId` | il cliente pagante **come lo conosce il prodotto**. Stabile, mai riusato | in Menu AI: l'id dell'utente cliente titolare |
| `customerId` | l'azienda in Connect (uuid). La crea Connect, il prodotto la conserva | |
| `plan` | codice del piano, minuscolo | `base`, `pro`, `premium` |
| `cycle` | `month` oppure `year` | |
| `addons` | codici dei componenti aggiuntivi attivi | `["design-pro"]` |

`localTenantId` → `customerId` è un legame esplicito creato da Connect al primo pagamento riuscito. Non si deduce mai da email o nome.

## 3. Catalogo

Ogni prezzo di Stripe ha `lookup_key` = `<appId>.<plan|addon>.<cycle>`, per esempio `menu-ai.pro.year`, `menu-ai.design-pro.month`.

Menu AI (prezzi dal catalogo attuale di Menu AI, IVA da definire con Eugenio):

| Codice | Tipo | Mese | Anno (-10%) |
|---|---|---|---|
| `base` | piano | 29,00 € | 313,20 € |
| `pro` | piano | 49,00 € | 529,20 € |
| `premium` | piano | 69,00 € | 745,20 € |
| `design-pro` | componente aggiuntivo | 14,99 € | 161,89 € |

Un abbonamento = un piano + zero o più componenti aggiuntivi, tutti sullo stesso ciclo e nello **stesso** abbonamento Stripe (righe diverse). Non esistono abbonamenti separati per i componenti aggiuntivi.

`GET /v1/billing/catalog` restituisce il catalogo dell'app con i prezzi, così il prodotto può mostrare la pagina prezzi senza copiarli a mano.

## 4. Dal prodotto a Connect

Chiamate **solo dal backend** del prodotto, mai dal browser.

- Base: `https://connect.eulab.cloud`
- `Authorization: Bearer <segreto della sorgente>` e `X-Connect-Source: <sourceId>` (le stesse credenziali di `app-onboarding`, vedi [ATTIVAZIONE-MIGRAZIONE.md](ATTIVAZIONE-MIGRAZIONE.md))
- JSON, `Cache-Control: no-store`
- Le scritture vogliono `Idempotency-Key`: stessa chiave e stesso corpo = stessa risposta; stessa chiave e corpo diverso = `409 idempotency_conflict`
- Errori: `{ "code": "...", "message": "..." }` con stato HTTP coerente. Codici: `unknown_plan`, `unknown_addon`, `already_subscribed`, `no_subscription`, `tenant_suspended`, `idempotency_conflict`, `billing_unavailable`

### 4.1 `POST /v1/billing/checkout`

Avvia il primo pagamento di un cliente.

```json
{
  "localTenantId": "u_8f3a",
  "tenantName": "Pizzeria Da Mario",
  "owner": { "localUserId": "u_8f3a", "email": "mario@example.it", "firstName": "Mario", "lastName": "Rossi" },
  "plan": "pro",
  "cycle": "month",
  "addons": ["design-pro"],
  "successUrl": "https://menu.example/pagamento/esito?checkout={CHECKOUT_ID}",
  "cancelUrl": "https://menu.example/pagamento?annullato=1"
}
```

Risposta `201`: `{ "checkoutId": "co_…", "url": "https://checkout.stripe.com/…", "expiresAt": "…" }`. Il prodotto manda il cliente su `url`. `{CHECKOUT_ID}` in `successUrl` viene sostituito da Connect. `successUrl` e `cancelUrl` devono stare su un'origine registrata per la sorgente.

Se il cliente ha già un abbonamento con `access: true` → `409 already_subscribed` (si usa `change`).

### 4.2 `POST /v1/billing/checkout/confirm`

`{ "checkoutId": "co_…" }` → `{ "paid": true|false, "subscription": <oggetto § 6> | null }`.

Serve al ritorno del cliente dalla pagina di pagamento, se l'evento non è ancora arrivato. Connect controlla con Stripe e, se pagato, applica lo stesso passaggio del webhook (una volta sola).

### 4.3 `POST /v1/billing/change`

`{ "localTenantId": "u_8f3a", "plan": "premium", "cycle": "year", "addons": [] }` (si manda la situazione **voluta**, completa).

Connect aggiorna le righe dell'abbonamento; conguagli e date li calcola Stripe. Risposta `200` con l'oggetto § 6 aggiornato; lo stesso stato arriva anche come evento. Se il cambio richiede un pagamento che il cliente deve confermare, la risposta ha in più `"actionUrl"`.

### 4.4 `POST /v1/billing/portal`

`{ "localTenantId": "u_8f3a", "returnUrl": "https://menu.example/app/impostazioni" }` → `{ "url": "…" }`. Portale di Stripe per carta, fatture e disdetta.

### 4.5 `GET /v1/billing/subscription?localTenantId=u_8f3a`

L'oggetto § 6, oppure `404 no_subscription`. È la lettura di riallineamento: il prodotto la usa all'avvio, dopo un errore, o quando sospetta di aver perso un evento.

## 5. Da Stripe a Connect

`POST https://connect.eulab.cloud/v1/billing/stripe/webhook`, firma di Stripe verificata sul corpo grezzo. Eventi usati: `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.paid`, `invoice.payment_failed`. Ogni evento Stripe viene applicato una sola volta (registro per id evento) e l'ordine non conta: Connect rilegge sempre l'abbonamento da Stripe prima di scrivere.

Al **primo pagamento riuscito** di un `localTenantId`, Connect da solo:

1. crea l'azienda (`customerId`) e il legame `sourceId + localTenantId → customerId`;
2. crea la licenza dell'app, attiva, con le funzioni del piano;
3. registra il titolare (`owner`) come persona di riferimento dell'azienda;
4. scrive tutto nel registro operazioni.

Questa attivazione senza amministratore vale **solo** per le app con la vendita online abilitata in Connect; per le altre resta la pratica con l'ok manuale.

## 6. L'abbonamento, come lo vede il prodotto

```json
{
  "appId": "menu-ai",
  "localTenantId": "u_8f3a",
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
  "lastPayment": { "amount": 6399, "currency": "eur", "at": "2026-12-20T10:00:00Z" }
}
```

- Importi in **centesimi**, date ISO 8601 in UTC.
- `version` cresce di uno a ogni cambio. Il prodotto ignora ciò che ha `version` minore o uguale a quella che ha già salvato.
- `status` è quello di Stripe, senza traduzioni: `trialing`, `active`, `past_due`, `canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`. Per i contratti: `active` o `canceled`.
- `access` lo calcola Connect, ed è l'unico campo su cui il prodotto apre o chiude:

| `status` | `access` |
|---|---|
| `trialing`, `active`, `past_due` | `true` |
| tutti gli altri | `false` |

Chi disdice resta `active` con `cancelAtPeriodEnd: true` fino a `currentPeriodEnd`, poi diventa `canceled`. Chi non paga un rinnovo resta `past_due` finché Stripe riprova (tempi impostati nella Dashboard di Stripe), poi `canceled` o `unpaid`: la tolleranza si regola lì, non nel codice.

Quando `access` è `false` Connect sospende anche la licenza: l'accesso SSO e le funzioni cadono ovunque, non solo nel prodotto.

## 7. Da Connect al prodotto

Un solo tipo di evento: **`billing.subscription.updated`**, mandato a ogni cambio di `version`.

Consegna con il meccanismo dei webhook di Connect già in uso:

- `POST` all'indirizzo registrato per la sorgente (HTTPS, porta 443)
- intestazioni `x-eulab-event-id`, `x-eulab-timestamp` (secondi), `x-eulab-signature` = HMAC-SHA256 in esadecimale di `<timestamp>.<corpo grezzo>` con il segreto del webhook
- verifica con `verifyWebhook(secret, rawBody, timestamp, signature)` di `@eulab/connect`; scarto oltre 5 minuti
- risposta `2xx` entro 10 secondi = consegnato; altrimenti Connect riprova con attese crescenti

Corpo:

```json
{
  "id": "evt-uuid",
  "kind": "billing.subscription.updated",
  "createdAt": "2026-12-20T10:00:02Z",
  "installationId": null,
  "sessionId": null,
  "payload": {
    "reason": "checkout_completed",
    "subscription": { "…": "oggetto del § 6" }
  }
}
```

`reason` è solo informativo (per messaggi ed email del prodotto): `checkout_completed`, `renewed`, `payment_failed`, `plan_changed`, `cancel_scheduled`, `cancel_reverted`, `canceled`, `reactivated`, `contract`. **La logica del prodotto non deve dipendere da `reason`**, solo da `subscription`.

Cosa fa il prodotto quando riceve l'evento:

1. verifica la firma; se non torna, `401`;
2. se ha già visto `x-eulab-event-id`, risponde `200` e basta;
3. se `subscription.version` è minore o uguale a quella salvata per quel `localTenantId`, risponde `200` e basta;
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

Il prodotto comunica a Connect: l'indirizzo del proprio ricevitore di eventi e le origini ammesse per `successUrl`, `cancelUrl`, `returnUrl`.

## 10. Accesso con Connect (SSO)

È un contratto a parte, già esistente: `packages/sdk/INTEGRATION.md` (`@eulab/connect`, `ConnectApplication`), lo stesso usato da ALORA. I pagamenti di questo file funzionano anche prima dell'SSO. Quando il prodotto adotta l'SSO, la persona registrata come `owner` diventa l'identità del titolare e le persone aggiunte dal cliente passano da `POST /v1/users/mirror`, dentro il numero di utenti previsto dal piano.

## 11. Punti aperti

- IVA, fatturazione elettronica e ragione sociale sulle ricevute (Stripe da solo non emette fattura italiana).
- Prova gratuita: non prevista in questa versione.
- Per quanto restano i dati di chi ha `access: false`: lo decide ogni prodotto, non questo contratto.
- Numero massimo di utenti per piano: entra quando il prodotto adotta l'SSO.
