# Registrazione aperta · nucleo API e dati (EUL-2214)

Piano: EUL-2201. Questo file descrive solo il nucleo lato server; il flusso nella pagina (SDK), il collaudo SSO e il passaggio dalla riserva sono in [REGISTRAZIONE-APERTA.md](REGISTRAZIONE-APERTA.md) (EUL-2217).

## Come funziona
1. **Flag per app** `applications.open_registration` (spento di default) + `open_registration_functions` (le funzioni apribili scelte dall'admin) + `open_registration_daily_cap` (salvato qui, applicato dal verificatore). Con il flag spento nulla cambia per le app già collegate.
2. **Ospite**: per ogni cliente+app esiste un solo ruolo «Ospite» (`roles.open_guest`) con esattamente le funzioni apribili. Chi si registra diventa membro del cliente con quel solo ruolo e un solo collegamento (`local_links`) all'installazione scelta.
3. **Identità per app**: utente SSO con nome opaco `op_<24 hex>` (HMAC di app+telefono), attributo `eulab_open_app`, nessuna email né password. Un'altra app = un'altra identità. Le identità aperte non compaiono nell'elenco «Identità e accessi».
4. **Telefono**: mai in chiaro. `open_identities.phone_hash` (HMAC con chiave derivata da `DATA_ENCRYPTION_KEY`, per riconoscere lo stesso numero) e `phone_cipher` (AES-GCM, solo per l'elenco admin, mascherato). Il codice è salvato solo come HMAC.
5. **Codice**: 6 cifre, 10 minuti, 5 tentativi, monouso. Ogni errore risponde `400 Codice non valido o scaduto`.
6. **Dispositivo**: token da 180 giorni, salvato come hash (`open_devices`), revocabile; `resume` lo cambia in una nuova sessione.
7. **`access()` e `authorize`** applicano un secondo livello: un'identità aperta vale solo per la propria app, a registrazione attiva e non bloccata, e solo per le funzioni apribili, anche se qualcuno le assegnasse altri permessi (`open_registration_scope` / `open_registration_inactive`).

## Endpoint
Pubblici (nessun token), `POST`, risposta 200:
- `/v1/open-registration/start` `{appId, installationId, name, phone}` → `{challengeId}`. Identica per numero nuovo ed esistente (il codice parte sempre; nulla viene creato nell'SSO). Se arriva l'header `Origin` deve coincidere con il dominio dell'installazione. Errori: 400 numero/nome non validi, 403 registrazione non attiva (flag, installazione, licenza), 503 non configurata o invio fallito.
- `/v1/open-registration/verify` `{challengeId, code}` → `{subject, localUserId, displayName, appId, installationId, session:{accessToken, tokenType, expiresIn}, deviceToken, deviceTokenExpiresAt}`.
- `/v1/open-registration/resume` `{deviceToken}` → come sopra, **con un nuovo `deviceToken`** (EUL-2250): il token cambia a ogni uso e vale altri 180 giorni; il vecchio resta valido 5 minuti (due schede insieme, risposta persa), poi non più, quindi chi usa un token già ruotato riceve 401. Stessi controlli di `verify`: installazione abilitata, flag e funzioni apribili, licenza attiva, persona membro del cliente e collegata all'installazione, nessuna revoca del cliente, persona non bloccata; altrimenti 401.
- `/v1/open-registration/logout` `{deviceToken}` → `{ok:true}` (EUL-2217): revoca il token del dispositivo; risposta identica se il token non esiste.
- `/v1/open-registration/link` `{phones[1..200]}` → `{items:[{phone, localUserId|null}]}` (EUL-2217): **solo backend dell'app** (`X-Installation-Id` + `X-Installation-Secret`, nessun `Origin`; 403 altrimenti). Ritrova gli identificativi opachi dei numeri che l'app già conosce, per il passaggio dalla riserva. Nessun numero esce. Vede **solo le persone collegate all'installazione chiamante** (`local_links`), mai quelle di un altro cliente della stessa app; massimo 20 chiamate all'ora per installazione (429 oltre); ogni chiamata lascia `open_registration.link` nel registro (quanti numeri, mai i numeri).
- Recupero: di nuovo `start` sullo stesso numero.

Admin (EULAB Admin): `GET|PUT /v1/applications/:id/open-registration` `{enabled, functions[], dailyCap}` (la GET restituisce anche `available`: i permessi attivi tra cui scegliere); `GET …/people?installationId&search&page` → `{items,total,page}` con numero mascherato; `PUT …/people/:subject` `{blocked}`; `DELETE …/people/:subject` (identità SSO, dati e numero).

## Per chi integra
- **Verificatore**: `apps/api/src/open-registration/verifier.ts`. `OPEN_REGISTRATION_PROVIDER=test` attiva il provider di prova; senza valore `start` risponde 503. Il figlio B aggiunge i provider in `createPhoneVerifier` (o registra un provider Nest `PHONE_VERIFIER`) e i limiti con un provider `OPEN_REGISTRATION_GUARD` (`beforeStart`/`afterSend`), senza toccare il nucleo. `normalizePhone` (`phone.ts`) è ora la versione completa di EUL-2215 (vedi sotto).
- **Sessione senza password**: `IdentitiesService.sessionFor` usa lo scambio di token di Keycloak (`grant_type=…token-exchange`, `requested_subject`, `audience=connect-api`) con il client `connect-identity-admin`. **Provato su Keycloak 26.3.3 (EUL-2217)**: richiede `KC_FEATURES=token-exchange:v1,admin-fine-grained-authz:v1` e i permessi impersonate + token-exchange su `connect-api`, configurati da `scripts/setup-open-registration-sso.mjs`; tutta la procedura e l'esito del collaudo sono in [REGISTRAZIONE-APERTA.md](REGISTRAZIONE-APERTA.md). `sessionFor` rifiuta gli utenti disabilitati (Keycloak li scambierebbe lo stesso).
- **Migrazione** `024-registrazione-aperta.sql`: solo aggiunte (colonne con default, tabelle nuove, indice parziale). Backup del database prima, come per le altre.
- La creazione dell'utente SSO senza email è provata (EUL-2217). L'attributo `eulab_open_app` va dichiarato nel profilo utente del realm (lo fa `scripts/identity-proof-profile.mjs`, chiamato da `setup-admin.mjs` e dallo script sopra): senza, Keycloak lo scarta in silenzio.

## Verifica del telefono e antiabuso (EUL-2215)
File: `phone.ts`, `phone-rules.ts`, `limits.ts`, `providers.ts`, `client-ip.ts`; migrazione `025-registrazione-aperta-limiti.sql` (solo aggiunte: tabella `open_send_log`, colonna `outbox.system_purpose`).

**Numeri.** `normalizePhone` → E.164. Senza prefisso vale +39 (`333 1234567` → `+393331234567`); `+`, `00` e `39…` sono accettati; lettere e simboli no. `checkDestination` rifiuta con 400 (e un evento nel registro) le numerazioni a pagamento (Italia 89x/144/166/163/178/199/84x, premium e personali UK, 900/976, reti satellitari e internazionali, prefissi Caraibi «a un solo squillo»), i numeri italiani che non sono cellulari (3xx) e, se configurati, altri prefissi/paesi: `OPEN_REGISTRATION_BLOCKED_PREFIXES=+39333,…` e `OPEN_REGISTRATION_COUNTRIES=39,41` (solo quei paesi; **consigliato `39` in produzione**).

**Limiti** (finestre mobili: ultima ora, ultime 24 ore; risposta `429` con messaggio generico che non dice se il numero è registrato). Predefiniti, sostituibili con `OPEN_REGISTRATION_LIMIT_PHONE_HOUR|PHONE_DAY|IP_HOUR|IP_DAY|APP_HOUR|APP_DAY`:
| Chiave | Ora | Giorno |
|---|---|---|
| per numero (e app) | 5 | 10 |
| per IP (e app) | 30 | 200 |
| per app | 200 | 2000 |
Più il **tetto giornaliero di invii per app** (`applications.open_registration_daily_cap`, scelto dall'admin, letto a ogni richiesta, finestra mobile di 24 ore): conta gli invii confermati e quelli in corso da meno di 2 minuti, quindi un provider in errore non lo consuma. **`0` = nessun invio: la registrazione è ferma** (429 `daily_cap`).
Il controllo e la prenotazione dell'invio avvengono sotto lo stesso lucchetto per app (nessuno sfora per richieste in parallelo).

**IP.** `clientIp` usa l'ultima voce di `X-Forwarded-For` (quella scritta dall'nginx; a sinistra scrive il client). Con più proxy: `OPEN_REGISTRATION_PROXY_HOPS=n` (predefinito 1; `0` = solo l'indirizzo della connessione). Gli IPv6 contano per /64. L'IP e il numero nel registro e in `open_send_log` sono solo HMAC con la chiave del server.

**Registro** (`audit`, attore `open-registration`, target = app): `open_registration.code_sent` (canale, costo in centesimi, chiave corta del numero), `open_registration.blocked` (`reason`: `phone_hour|phone_day|ip_hour|ip_day|app_hour|app_day|daily_cap`), `open_registration.number_rejected` (`reason`: `premium|not_mobile|country|blocked`). Gli eventi di blocco si ripetono al massimo una volta ogni 10 minuti per stesso motivo e stessa chiave, così chi insiste non riempie la tabella.

**Provider.** `OPEN_REGISTRATION_PROVIDER` = `test` (solo prove) | `whatsapp` | `sms`. `whatsapp` e `sms` **non esistono** se non c'è anche `OPEN_REGISTRATION_ALLOW_REAL_SEND=yes` (l'ok di Eugenio): senza, `start` risponde 503 e nessun messaggio parte, anche con tutto il resto configurato. Nei test nessuna rete.
- `whatsapp`: `OPEN_REGISTRATION_WHATSAPP_SESSION=<id di una sessione Connect collegata>`. Il codice entra in `outbox` come invio di sistema (`system_purpose='open_registration_code'`, nessuna credenziale di persona); il **runner** (`apps/runner/src/outbox.ts`) lo autorizza solo se l'app ha la registrazione accesa e il codice ha meno di 10 minuti, poi vale la stessa verifica sul telefono e la stessa ripetizione degli altri messaggi. Appena l'elemento non è più in coda (inviato, fallito, annullato) il runner sostituisce il numero (`[numero rimosso]`) e il testo (`[codice rimosso]`) in `outbox`; per i codici ancora in coda lo fa `send` dopo un'ora. **Nessun `message.sent` e nessuna consegna ai webhook** per questi invii, e il messaggio visto dal telefono non entra in `messages` né negli eventi (`isRegistrationCodeText`). La cancellazione di una persona toglie anche le righe di `outbox`, `events` e `deliveries` rimaste con il suo numero. Costo 0.
- `sms`: gateway HTTP generico: `OPEN_REGISTRATION_SMS_URL` (https), `OPEN_REGISTRATION_SMS_TOKEN`, `OPEN_REGISTRATION_SMS_COST_CENTS`; POST JSON `{to,text,reference}` con `Authorization: Bearer`. Il fornitore non è scelto né provato: va adattato al fornitore approvato.

## Note per chi integra (EUL-2217) e per la revisione
- Il guard è registrato in `app.ts` (`OPEN_REGISTRATION_GUARD` → `OpenRegistrationLimits`); il nucleo non è stato toccato oltre a tre righe: `createPhoneVerifier(process.env,{db})`, `clientIp(req)` al posto di `req.ip`, un `ipHash` in `crypto.ts`. Il test esistente `normalizePhone('333 1234567')` ora vale `+393331234567` (richiesta del piano: +39 di default).
- Distribuzione: serve applicare la migrazione 025 (backup prima, come le altre); senza `OPEN_REGISTRATION_COUNTRIES` sono ammessi **solo i numeri italiani (39)**; per altri paesi elencarli (`39,41`), `any` toglie la restrizione (scelta esplicita). Verificare `OPEN_REGISTRATION_PROXY_HOPS` (nginx di produzione: 1). **Non provato su WhatsApp/SMS veri**: la sessione OpenWA, il runner e il gateway SMS sono stati provati solo con simulazioni.
- Rischio da guardare in revisione: il messaggio con il codice viene inviato da un numero WhatsApp reale e finisce, come ogni messaggio inviato, nell'archivio della conversazione di quella sessione (e sul telefono): il codice vale 10 minuti ed è monouso, ma l'archivio è leggibile da chi gestisce la sessione. Un blocco del numero WhatsApp da parte di Meta fermerebbe anche gli altri servizi della stessa sessione: per questo i limiti sono bassi e il tetto è per app.
- Limite noto: i limiti per numero sono per app; lo stesso numero può ricevere codici da più app (fino al limite di ciascuna). Un tetto globale per numero non c'è.
