# Prova end-to-end dell'integrazione n8n (EUL-2370)

27/12/2026 · codice di Connect e del nodo al commit `7248017`, pacchetto `n8n-nodes-eulab-connect` 0.1.0.

## Terza prova: avviso di abbonamento (EUL-2932)

02/01/2027 · nodo 0.4.0, codice del commit `68688ea` (la prova è girata sulla cartella di lavoro prima del commit,
senza modifiche al codice dopo: per questo i log citano il commit di partenza `4096835`).

| n8n | Node | Scenari | Log |
|---|---|---|---|
| **1.123.112** | 24.22.3 | **16 su 16** | [esiti-n8n-1.123.112.txt](log/esiti-n8n-1.123.112.txt) |
| **3.7.6** | 26.15.1 | **16 su 16** | [esiti-n8n-3.7.6.txt](log/esiti-n8n-3.7.6.txt) |

- Nuovo: **S16** (template 04 con una connessione `n8n.billing`: pagamento fallito → avviso, rinnovo → niente,
  disdetta → avviso). Il ruolo di amministratore è riletto dal finto servizio identità a ogni consegna.
- L'evento nasce dalla funzione usata dal servizio pagamenti; il percorso dal webhook Stripe (finto) è in
  `tests/n8n-billing.test.ts`. Stripe vero non è provato.

## Seconda prova: lettura delle conversazioni e rilievi corretti (EUL-2931)

02/01/2027 · nodo 0.3.0, codice al commit `221497d`.

| n8n | Node | Scenari | Log |
|---|---|---|---|
| **1.123.112** | 24.22.3 | **15 su 15** | [esiti-n8n-1.123.112.txt](log/esiti-n8n-1.123.112.txt) |
| **3.7.6** | 26.15.1 | **15 su 15** | [esiti-n8n-3.7.6.txt](log/esiti-n8n-3.7.6.txt) |

- Nuovi: **S14** (Conversazione · Elenca e Leggi messaggi; una connessione senza ambito riceve `scope_not_granted`)
  e **S15** (la variante «strumento» per agenti AI non offre e non esegue la lettura).
- Rilievo 1 corretto: in S09 il nodo dice che il tetto giornaliero è raggiunto.
- Rilievo 2 corretto: in S09, S12 e S13 il template 2 risponde 429 o 403, mai 200 vuoto.
- Rilievo 3 corretto: `docs/N8N.md` aggiornata.

Quanto segue è la prima prova, del 27/12.

## Esito del 27/12

| n8n | Node | Scenari | Log |
|---|---|---|---|
| **1.123.112** (quella di EULAB) | 24.22.3 | **13 su 13** | [esiti-n8n-1.123.112.txt](log/esiti-n8n-1.123.112.txt) |
| **3.7.6** (ultima stabile al 27/12) | 26.15.1 | **13 su 13** | [esiti-n8n-3.7.6.txt](log/esiti-n8n-3.7.6.txt) |

Nodo e trigger reggono su **entrambe**. Nessuna modifica al codice del prodotto è stata necessaria per farli girare.
Nessun messaggio reale, nessun deploy; a fine prova contenitori, rete e volumi vengono rimossi.

## Come si ripete

```sh
node tests/n8n-e2e/run.mjs                 # 1.123.112 e 3.7.6, circa 6 minuti ciascuna
node tests/n8n-e2e/run.mjs 3.7.6 --keep    # una versione, stack lasciato acceso
E2E_ONLY=S01,S04 node tests/n8n-e2e/run.mjs 1.123.112
```

Servono Docker e Node 24. Lo script costruisce API, runner e pacchetto, riscrive `log/` e usa la rete
`203.0.113.0/24`: una prova alla volta sulla stessa macchina. I tre flussi PDG si leggono da
`E2E_PDG_DIR` (predefinito `brain/.local/n8n-pdg`, preparati da `avvisi_pdg.py`); senza, S11 fallisce.

## Cosa è vero e cosa è simulato

| Vero | Simulato |
|---|---|
| API, migrazioni, runner (consegne, fila di invio, controlli dei diritti) | WhatsApp: l'adattatore vero sopra un motore finto (`fake-openwa.mjs`) |
| Postgres, Redis | Identità (Keycloak): `fake-identity.mjs` |
| n8n, con il pacchetto installato da `npm pack` come in `docs/N8N.md` | Notion nei flussi PDG: dati fissati sul nodo |
| HTTPS, firma, filtro «solo IPv4 pubblico» | Certificato: CA di prova; indirizzi: TEST-NET-3 |
| | Google Sheets nel template 3: nodo spento, si controlla la riga |

La rete è `internal`: la prova verifica che da n8n Internet non si raggiunga e si ferma in caso contrario.

## Scenari

| | Scenario | Cosa si è visto (uguale sulle due versioni, salvo dove scritto) |
|---|---|---|
| S01 | Messaggio in ingresso → workflow → risposta | attivando, sottoscrizione in Connect; 1 consegna, 1 risposta alla stessa chat |
| S02 | Retry di Connect (risposta di n8n persa) | stesso evento consegnato 2 volte, la seconda `duplicate`, 1 invio |
| S03 | Retry del nodo (risposta di Connect persa) | stessa chiave di idempotenza, 1 invio (3 POST su 1.x, 2 su 3.x) |
| S04 | Firma errata, assente, scaduta, id o corpo alterati | 401 e nessuna esecuzione; la stessa richiesta firmata bene passa |
| S05 | Messaggio da un gruppo | ignorato con «Private Chats Only»; spento, risponde al gruppo |
| S06 | Template 2, numero e **gruppo di 18 cifre** | stesso ordine due volte = un messaggio; 403 senza intestazione, 400 senza dati |
| S07 | Operazioni del nodo | Get Many, Verify, Get Delivery Status, Withdraw |
| S08 | Template 3 (`message.sent`, `message.ack`) | righe «inviato» e «delivered» con lo stesso `providerId` |
| S09 | Tetto giornaliero | oltre il limite nessun invio (predefinito 200, abbassato per la prova) |
| S10 | Polling `GET /v1/n8n/events` | implementato in Connect, cursore per connessione; **il nodo non lo usa** |
| S11 | Tre flussi PDG | importati, nodi riconosciuti, esecuzione manuale → gruppo e testo giusti; **restano spenti** |
| S12 | Licenza scaduta | consegna annullata `license_expired`, invio rifiutato, nessun invio |
| S13 | Connessione revocata | il messaggio in fila diventa `cancelled`, webhook spento, «Test» fallisce, polling 403 |

In S13 il messaggio **già consegnato al provider** prima della revoca parte: si ferma ciò che è ancora in fila.

## Rilievi del 27/12 (corretti con EUL-2931)

1. **Il nodo spiega male il tetto giornaliero** (tutte le versioni). Connect risponde `429 n8n_daily_send_limit_reached`;
   `src/client/errors.ts` riconosce solo `daily_limit`, che il server non manda mai, e mostra
   «EULAB Connect is limiting the request rate. Try again shortly», trattandolo come errore da ritentare.
   Nessun doppio invio. I test del nodo usano il codice inventato `daily_limit`, per questo non se ne accorgono.
   Anche altri motivi del server non sono tradotti (es. `n8n_subscription_limit`, `n8n_webhook_private_address`,
   `session_scope_mismatch`).
2. **Template 2 su n8n 1.123.112: invio rifiutato, chi chiama riceve `200` vuoto** (licenza scaduta, revoca).
   Nulla parte e l'esecuzione risulta in errore, ma il sistema esterno può crederlo riuscito. Su 3.7.6 riceve `500`.
   Rimedio: uscita di errore del nodo «Invia» verso un «Respond to Webhook» con codice di errore.
3. **`docs/N8N.md` è superata**: dice che sottoscrizioni e azioni rispondono 501 e che non c'è tetto di invii
   (entrambi presenti); «provato con 2.50.20» e «Docker non provato» vanno aggiornati. Da aggiungere:
   l'installazione vuole l'accesso al registro npm anche con `--omit=peer`; n8n 3 legge `N8N_WEBHOOK_URL`
   (`WEBHOOK_URL` è deprecata).

## Note per chi aggiorna n8n

- Da 1.x a 3.x l'attivazione via API diventa `POST /rest/workflows/:id/activate` e ha effetto poco dopo la
  risposta (la disattivazione dopo qualche secondo). Conta per gli script, non per chi usa l'editor.

## Non provato

Motore WhatsApp vero, Keycloak vero, n8n Cloud, webhook attraverso un tunnel pubblico, aggiornamento di un
database n8n esistente, scadenza e rotazione della connessione (coperte dai test di `tests/n8n-connection.test.ts`).
