# Registrazione aperta · nucleo API e dati (EUL-2214)

Piano: EUL-2201. Questo file descrive solo il nucleo lato server; il flusso nella pagina (SDK) è di EUL-2217 (`docs/REGISTRAZIONE-APERTA.md`).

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
- `/v1/open-registration/resume` `{deviceToken}` → come sopra senza `deviceToken`; 401 se revocato, scaduto, bloccato o flag spento.
- Recupero: di nuovo `start` sullo stesso numero.

Admin (EULAB Admin): `GET|PUT /v1/applications/:id/open-registration` `{enabled, functions[], dailyCap}` (la GET restituisce anche `available`: i permessi attivi tra cui scegliere); `GET …/people?installationId&search&page` → `{items,total,page}` con numero mascherato; `PUT …/people/:subject` `{blocked}`; `DELETE …/people/:subject` (identità SSO, dati e numero).

## Per chi integra
- **Verificatore**: `apps/api/src/open-registration/verifier.ts`. `OPEN_REGISTRATION_PROVIDER=test` attiva il provider di prova; senza valore `start` risponde 503. Il figlio B aggiunge i provider in `createPhoneVerifier` (o registra un provider Nest `PHONE_VERIFIER`) e i limiti con un provider `OPEN_REGISTRATION_GUARD` (`beforeStart`/`afterSend`), senza toccare il nucleo. `normalizePhone` (`phone.ts`) è la normalizzazione minima: B può sostituirla mantenendo la firma.
- **Sessione senza password**: `IdentitiesService.sessionFor` usa lo scambio di token di Keycloak (`grant_type=…token-exchange`, `requested_subject`, `audience=connect-api`) con il client `connect-identity-admin`. Va abilitata la funzione `token-exchange` del realm e il permesso di impersonare gli utenti per quel client: **non è nello script di setup e non è stata provata su un Keycloak vero** (nei test lo scambio è simulato). Va fatta e verificata in staging prima di accendere il flag in produzione.
- **Migrazione** `024-registrazione-aperta.sql`: solo aggiunte (colonne con default, tabelle nuove, indice parziale). Backup del database prima, come per le altre.
- La creazione dell'utente SSO senza email dipende dal profilo utente del realm: da verificare nello stesso collaudo.
