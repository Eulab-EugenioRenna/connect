# Changelog `@eulab/connect`

Versione pubblicata su npm (`latest`): **0.14.0**. Le note delle versioni precedenti restano com'erano.

## Prossima versione (candidata, non ancora pubblicata)
- `ConnectApplication.team`: oltre a `createUser`, `overview`, `createRole`, `updateRole`, `deleteRole`, `setRoles`, `revoke`, `restore` con la sessione dell'operatore. Nessun reinvio automatico; esito non certo = `team_outcome_uncertain`.
- Registrazione aperta con il telefono: `@eulab/connect/open-registration` (esportato anche da `@eulab/connect/browser`). `ConnectOpenRegistration` con `start`, `verify`, `resume`, `accessToken`, `request`, `signOut`: nome + telefono → codice → sessione nella pagina; token del dispositivo di 180 giorni, revocabile, e `resume` senza codice dalle volte dopo. Errori tipizzati (`OpenRegistrationError.code`). Guida: `docs/REGISTRAZIONE-APERTA.md` del repository; esempio in `examples/open-registration`.
- `ConnectServer.openRegistrationLink(phones)`: per il passaggio dalla riserva, ritrova gli identificativi opachi dei numeri già noti all'app.
- `ConnectServer.createInboundVerification()` e `inboundVerificationResult(code)`: verifica in entrata da WhatsApp (`docs/VERIFICA-IN-ENTRATA.md`); richiede la migrazione **030** e l'interruttore dell'installazione. Con `received` e `number_hidden` arriva anche `name`, il nome del profilo WhatsApp (facoltativo, una volta sola; migrazione **032**).
- Richiede un Connect con migrazioni fino alla **025** e la registrazione aperta accesa per l'app.

## 0.15.0 (candidata, non ancora pubblicata)
- Pagamenti tramite il gateway di Connect (contratto `docs/PAGAMENTI.md`): `defineBilling()` per dichiarare piani e addon nella matrice (`schemaVersion: 2`); `ConnectBilling` con `checkout`, `confirm`, `change`, `portal`, `subscription`, `registerWebhook`; `parseBillingEvent()` per l'evento firmato `billing.subscription.updated`.
- `ConnectApplication.billing`: lo stesso client con la credenziale della sorgente.
- Richiede un Connect con migrazioni fino alla **020**.

## 0.14.0 (tag `sdk-v0.14.0`, 26/11/2026)
- Invio WhatsApp verificato sul telefono, fino a 6 tentativi automatici; esiti finali `sent`, `failed` (`not_on_whatsapp`, `not_sent`, `provider_rejected`), `uncertain`.
- Nuovi: `whatsapp.outboxItem(outboxId)`, `whatsapp.cancelMessage(outboxId)`.
- Storico WhatsApp per licenza e numero (`sync_mode: 'full' | 'update'`). Rimosso `deleteArchive`. Migrazioni Connect 017 e 018.

## 0.13.0 (tag `sdk-v0.13.0`, 26/11/2026)
- Collegamento WhatsApp con numero di telefono: `whatsapp.connect({phone})`, `whatsapp.qr(id).linkCode`.

## 0.12.0 (tag `sdk-v0.12.0`, 22/11/2026)
- Prima versione stabile della linea 0.12 (contenuto della 0.12.0-rc.2). Automazioni server, ritiro del singolo comando, account delegati (0.11.0), risposte non JSON dei proxy come messaggi chiari. Schema Connect 015.

## 0.11.0 e precedenti
- 0.11.0: `application.team.createUser`, recupero password delegato (candidata, poi inclusa nella 0.12.0).
- 0.10.0: `@eulab/connect/application` (facciata applicativa). 0.9.0: onboarding source e API `/v1/team`. 0.8.x: prime distribuzioni.
