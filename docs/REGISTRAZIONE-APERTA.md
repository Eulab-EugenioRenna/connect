# Registrazione aperta con il telefono · SDK e integrazione (EUL-2217)

Piano: EUL-2201. Nucleo e dati: [REGISTRAZIONE-APERTA-API.md](REGISTRAZIONE-APERTA-API.md) (EUL-2214, EUL-2215). Questo file è per chi integra un'app: **cosa fa l'SDK, cosa configurare, come passare dalla riserva** (app di prenotazione, EUL-2172).

## In breve
Una persona senza account EULAB apre la pagina dell'app, scrive nome e telefono, riceve un codice di 6 cifre, lo scrive e ha una sessione: tutto dentro la pagina, nessun redirect. Dalle volte dopo il browser è riconosciuto da un token da 180 giorni e **non chiede nessun codice**. Telefono nuovo o perso = di nuovo nome, numero e codice sullo stesso numero: stessa identità, nessuna password.

Cosa riceve l'app: `displayName` e `localUserId` (identificativo opaco, diverso per ogni app) e un token di accesso per le sole funzioni che l'admin ha dichiarato «apribili». Il telefono non arriva mai nel browser dell'app né nelle risposte di Connect.

## Cosa serve lato Connect (una volta, a carico di chi amministra)
1. **Migrazioni 024 e 025** (backup del database prima). Nessun deploy parte da qui: produzione solo con approvazione.
2. **Interruttore per app** in EULAB Admin → app → *Registrazione aperta*: acceso, funzioni apribili (per la prenotazione: prenota, disdici, i miei posti), tetto giornaliero di invii. Con l'interruttore spento l'app non cambia comportamento.
3. **Provider del codice** (`OPEN_REGISTRATION_PROVIDER` = `whatsapp` o `sms`) e `OPEN_REGISTRATION_ALLOW_REAL_SEND=yes`: **l'ok di Eugenio**, nessun invio reale parte senza. In produzione anche `OPEN_REGISTRATION_COUNTRIES=39`; i proxy davanti all’API sono due (Cloudflare e `cloudflared`) e `deploy/compose.production.yml` parte già da `OPEN_REGISTRATION_PROXY_HOPS=2`. Dettagli in REGISTRAZIONE-APERTA-API.md; accensione sul server in [PRODUZIONE.md](PRODUZIONE.md#registrazione-aperta-con-il-telefono).
4. **Realm SSO** (Keycloak): vedi sotto. Senza questo passo `verify` e `resume` rispondono 503.

### Realm SSO: cosa configurare in produzione
Provato su Keycloak **26.3.3** pulito (esito in «Collaudo su Keycloak» più sotto).
In produzione lo script non va copiato: è nell’immagine `bootstrap` (vedi [PRODUZIONE.md](PRODUZIONE.md#registrazione-aperta-con-il-telefono)).

1. **Funzioni del server**: `KC_FEATURES=token-exchange:v1,admin-fine-grained-authz:v1`. Sono funzioni «in anteprima» di Keycloak e vanno fissate al *build* dell'immagine: già inserite in `infra/keycloak/Dockerfile.production` (e `Dockerfile` per lo sviluppo). **Serve ricostruire l'immagine e riavviare Keycloak** (al deploy approvato).
2. **Permessi**: `node scripts/setup-open-registration-sso.mjs` (npm: `setup:open-registration-sso`), dopo `scripts/setup-admin.mjs`. Ripetibile. Fa quattro cose, tutte necessarie:
   - dichiara l'attributo `eulab_open_app` nel profilo utente (senza, Keycloak lo **scarta in silenzio**: l'identità sembra normale ma perde il legame con l'app);
   - abilita i permessi fini sugli utenti e su `connect-api`;
   - crea la policy «solo `connect-identity-admin`» (`connect-identity-admin-impersona`);
   - la collega al permesso **impersonate** degli utenti *e* al permesso **token-exchange** del client `connect-api` (servono entrambi: con uno solo lo scambio risponde 403 «Client not allowed to exchange»).
3. **Prova**: `node scripts/setup-open-registration-sso.mjs --verify` crea un utente senza email, scambia il token, lo fa riconoscere come fa l'API (introspezione) e cancella l'utente. Variabili: `KEYCLOAK_INTERNAL_URL` (in produzione con `/sso`), `KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD`, `OIDC_IDENTITY_ADMIN_SECRET` e, per la prova completa, `OIDC_CLIENT_SECRET`. Le password non si scrivono sulla riga di comando.
4. Nessun utente di produzione viene toccato; non serve la email né una password per le identità aperte.

Per chi preferisce far scrivere la persona invece di mandarle il codice: [verifica in entrata da WhatsApp](VERIFICA-IN-ENTRATA.md).

## Usarlo nella pagina

```ts
import {ConnectOpenRegistration, OpenRegistrationError} from '@eulab/connect/open-registration';
// (esportato anche da '@eulab/connect/browser')

const connect = new ConnectOpenRegistration({
  apiUrl: 'https://connect.eulab.cloud',   // API Connect
  appId: 'prenotazione',                    // chiave dell'app in Connect
  installationId: '…',                      // installazione della chiesa
});

// All'apertura della pagina: riconosce il dispositivo, senza codice.
const person = await connect.resume();      // {displayName, localUserId, …} oppure null
if (!person) showNameAndPhoneForm();

// Passo 1: nome + telefono → parte il codice (WhatsApp o SMS)
await connect.start({name, phone});         // la risposta è la stessa per numeri nuovi e già registrati
// Passo 2: le 6 cifre → sessione + token del dispositivo (salvato nel browser)
const me = await connect.verify(code);

// Chiamate all'API Connect con la sessione; si rinnova da sola (5 minuti), con un solo nuovo tentativo su 401
const access = await connect.request('/v1/access');   // {canLogin, functions:[…], localUserId}

await connect.signOut();                    // «Esci da questo dispositivo»: revoca anche sul server
```

Esempio completo e funzionante: `packages/sdk/examples/open-registration/index.html` (stessa pagina usata dalla prova nel browser).

| Metodo | Cosa fa |
|---|---|
| `resume()` | Nuova sessione dal token del dispositivo. `null` se non c'è, è scaduto o è stato revocato/bloccato (lo dimentica: si mostra di nuovo il modulo). Con rete assente o server in errore **lancia e conserva** il dispositivo: si può riprovare. |
| `start({name, phone})` | Invia il codice. Il numero va bene con o senza +39 (`333 1234567`, `+39 333…`). Vale anche per il recupero da un nuovo dispositivo. |
| `verify(code)` | Conferma le 6 cifre (spazi ammessi). Salva il dispositivo, restituisce la persona. |
| `accessToken()` / `request(path, method, body)` | Token valido (rinnovato con `resume` 30 s prima della scadenza; richieste in parallelo = un solo rinnovo) / chiamata autenticata con `X-Installation-Id`. |
| `signOut()` | Revoca il dispositivo sul server e dimentica tutto in locale. |
| `person`, `hasDevice` | Stato locale, senza rete. |

**Errori** (`OpenRegistrationError.code`, con messaggio già leggibile): `invalid_input` (nome/numero non validi, prefissi a pagamento o paesi non ammessi), `invalid_code` (sbagliato, scaduto, già usato: 5 tentativi per codice), `inactive` (registrazione non attiva per l'app), `too_many_requests` (limiti antiabuso, il messaggio non dice se il numero è registrato), `unavailable` (invio o sessione non disponibili), `device_unknown`, `no_pending_registration`, `network`.

**Dove sta il token del dispositivo.** In `localStorage` (chiave `connect.open:<api>:<installazione>`), con scadenza a 180 giorni **che si rinnova a ogni `resume`: il token cambia a ogni uso** e il browser salva quello nuovo (un token rubato e usato dopo che la persona ha ripreso la sessione risulta 401: si nota perché la persona deve rifare il codice); `storage: null` lo tiene solo in memoria. Non contiene il telefono. Chi esegue codice nella pagina (XSS) lo può leggere: l'app deve avere una Content-Security-Policy stretta, come per ogni sessione. Il token di accesso resta in memoria e non viene salvato.

**Origine.** `start` controlla che l'`Origin` della pagina coincida con il dominio dell'installazione: la pagina deve stare su quel dominio (il CORS dell'API già lo consente).

**Revoca.** Il token è revocabile: dalla persona con `signOut()`, dall'admin bloccando o cancellando la persona (EULAB Admin → *Registrazione aperta* → persone; il blocco revoca tutti i dispositivi, la cancellazione toglie identità e numero) e spegnendo l'interruttore (da quel momento `resume` risponde 401).

## Tempi misurati (criterio «sotto 60 secondi»)
| Misura | Esito | Come |
|---|---|---|
| Prima registrazione nel browser (clic su «Invia il codice» → «Ciao …»), solo software | 70–115 ms (due esecuzioni) | `npm run verify:open-registration`: Chromium vero, API vera, provider `test`, pagina dell'esempio |
| Ricaricamento della pagina, dispositivo riconosciuto, nessun codice | 16–19 ms | idem |
| Recupero da un nuovo dispositivo | nuovo codice, stessa identità (`localUserId` uguale) | idem |
| Prima registrazione, SDK contro l'API (senza browser) | ~23 ms | `tests/open-registration-sdk.test.ts` |

Questi numeri **non includono** digitazione e recapito del codice: il budget di 60 secondi lo consumano quasi tutto l'invio del messaggio e la persona. Con WhatsApp reale non è stato misurato (nessun invio reale senza l'ok): va rifatto a mano alla prima apertura in produzione (cronometro dal clic su «Invia il codice» alla schermata «Ciao»).

## Collaudo su Keycloak (25/12/2026)
Keycloak **26.3.3** avviato in locale (non Docker: il demone non è disponibile in questo ambiente) con realm `infra/keycloak/realm.json`, funzioni `token-exchange:v1` e `admin-fine-grained-authz:v1`. **Non è l'ambiente di staging EULAB** (non ne esiste uno dedicato): non c'è il fornitore MFA `connect-mfa`, né la configurazione di produzione (HTTPS, `/sso`, SMTP, MFA attiva). Resta da ripetere `--verify` sul Keycloak di produzione dopo il deploy approvato.
- **Creazione utente senza email**: riuscita (`emailVerified:false`, nessuna password, nessuna azione richiesta). **Ma** l'attributo `eulab_open_app` veniva scartato in silenzio: il profilo utente del realm non lo dichiarava. Corretto aggiungendolo a `identityProofAttributes` (`scripts/identity-proof-profile.mjs`, già eseguito da `setup-admin.mjs`).
- **Scambio con impersonazione** (`requested_subject`, `audience=connect-api`): con `connect-identity-admin` e senza configurazione → 403 «Client not allowed to exchange». Servono i due permessi sopra (impersonate + token-exchange su `connect-api`). Dopo: 200, token di 300 s, `aud` con `connect-api`, `sub` = utente, **nessun ruolo EULAB**, nessun refresh token (per questo l'SDK rinnova con `resume`). L'introspezione dell'API (`/token/introspect` con il client `connect-api`) lo riconosce attivo.
- **Utente disabilitato**: lo scambio **riesce lo stesso** (200). Corretto in `IdentitiesService.sessionFor`, che ora legge l'utente e rifiuta se disabilitato prima di scambiare (test incluso). Il token già emesso diventa inattivo appena l'utente è disabilitato, o dopo `logout`.
- **Utente cancellato o inesistente**: lo scambio risponde 403.
- Lo script è ripetibile: tre esecuzioni di fila senza duplicare policy né permessi.

## App di prenotazione (EUL-2172) e passaggio dalla riserva

### Interfaccia unica `Identita`
L'app tiene le persone dietro un'interfaccia sola, così il passaggio non tocca il resto:

```ts
interface Identita {
  riconosci(): Promise<Persona | null>;           // all'apertura: c'è già una persona su questo dispositivo?
  registra(nome: string, telefono: string): Promise<{conferma(codice: string): Promise<Persona>}>;
  me(): Persona | null;
  chiamaApi<T>(path: string, metodo?: string, corpo?: unknown): Promise<T>;   // con la sessione
  esci(): Promise<void>;
}
interface Persona { id: string; nome: string }     // id opaco: localUserId con Connect, id interno con la riserva
```

**Adattatore Connect** (tutto quello che serve; `Persona.id = localUserId`):

```ts
class IdentitaConnect implements Identita {
  constructor(private c: ConnectOpenRegistration) {}
  async riconosci() { const p = await this.c.resume(); return p && {id: p.localUserId, nome: p.displayName}; }
  async registra(nome: string, telefono: string) {
    await this.c.start({name: nome, phone: telefono});
    return {conferma: async (codice: string) => { const p = await this.c.verify(codice); return {id: p.localUserId, nome: p.displayName}; }};
  }
  me() { const p = this.c.person; return p && {id: p.localUserId, nome: p.displayName}; }
  chiamaApi<T>(path: string, metodo?: string, corpo?: unknown) { return this.c.request<T>(path, metodo, corpo); }
  esci() { return this.c.signOut(); }
}
```

**Riserva** (se al 10/01/2027 Connect non è in produzione): stessa interfaccia con tabella `persona(id opaco, nome, telefono E.164)` e codice a 6 cifre gestiti dall'app. Il telefono va normalizzato in E.164 con le stesse regole di Connect (`+39` se manca il prefisso), altrimenti il ricollegamento sotto non trova nulla.

### Il backend dell'app: chi è chi
Il backend della prenotazione riceve dal browser la sessione di Connect (`Authorization: Bearer …`, `X-Installation-Id`) e **non deve fidarsi del solo `localUserId` dichiarato dal client**. Per sapere chi è:
- chiamare `/v1/access` con lo stesso token (o `ConnectServer`), che risponde con `localUserId`, `canLogin` e `functions`: **l'app controlla la funzione richiesta** (`book.create`, `book.cancel`, `book.mine`) prima di ogni operazione;
- oppure verificare il JWT come fa Connect (firma RS256, issuer, audience `connect-api`). I token durano 5 minuti.

Le funzioni vanno dichiarate nel catalogo dell'app (`defineFunctions`) e scelte come «apribili» dall'admin: chi si registra ha solo quelle, anche se qualcuno gli assegnasse un ruolo con altro. L'unica eccezione sono le [funzioni date a una sola persona](#funzioni-a-una-sola-persona-lo-staff-eul-2478).

### Migrazione dalla riserva senza duplicati
Obiettivo: ogni persona della riserva si ricollega alla prima verifica dello stesso numero. Il telefono non esce da Connect, quindi il ricollegamento passa dal backend dell'app, con le credenziali dell'installazione (mai dal browser):

```ts
// ConnectServer (backend dell'app), fino a 200 numeri per chiamata
const {items} = await server.openRegistrationLink(persone.map(p => p.telefono));
// items: [{phone, localUserId | null}]  — localUserId è null per chi non si è ancora registrato in Connect
for (const {phone, localUserId} of items) if (localUserId) await db.persona.update({where: {telefono: phone}, data: {connectId: localUserId}});
```

Procedura consigliata:
1. Aggiungere a `persona` una colonna `connect_id` (nullable, unica). Le prenotazioni restano agganciate all'`id` interno: non si riscrivono.
2. Con `IdentitaConnect` attivo, al primo accesso di una persona Connect (`localUserId` sconosciuto) l'app esegue `openRegistrationLink([telefono])` per i numeri della riserva e collega `connect_id`; se nessun numero corrisponde crea una persona nuova. In alternativa, una passata in blocco a ogni apertura della registrazione.
3. Da quel momento l'app risolve la persona da `connect_id`. Chi si era registrato nella riserva con lo stesso numero ritrova le sue prenotazioni; **nessun duplicato**, perché la chiave è il numero normalizzato E.164 su entrambi i lati.
4. Un numero che nella riserva era scritto male (non normalizzabile) resta senza collegamento: l'app lo mostra all'accoglienza per la correzione a mano.

`/v1/open-registration/link` risponde solo al backend dell'installazione (credenziali server, nessun `Origin`), solo per i numeri che il chiamante manda e solo per questa app; restituisce identificativi opachi, mai numeri che il chiamante non ha già. È un'aggiunta di EUL-2217 al contratto del piano: da confermare nella revisione.

### Elenco per l'accoglienza
Il piano prevede che il numero arrivi all'app «solo se serve per l'elenco dell'accoglienza». **Non è implementato**: oggi l'app riceve solo nome e `localUserId`, e l'elenco con numeri mascherati è nell'Admin di Connect. Se l'accoglienza deve vedere i numeri nell'app serve una decisione esplicita (endpoint server-to-server che restituisce il numero per un `localUserId`, con registro degli accessi): non l'ho aggiunta.

## Testo per l'informativa
Da inserire, adattato, nell'informativa privacy dell'app (titolare: il cliente, es. la parrocchia; Connect è responsabile del trattamento). Il titolare decide forma e basi giuridiche.

> **Registrazione con il telefono.** Per prenotare ci chiedi il tuo nome e il numero di telefono. Il numero serve solo a verificare che sia tuo: ti mandiamo un codice di 6 cifre via WhatsApp o SMS, valido 10 minuti. Non c'è nessuna password. Il numero è conservato cifrato e non viene mai mostrato all'app in chiaro; l'app riceve solo il tuo nome e un identificativo che non permette di risalire al numero. Chi gestisce le prenotazioni vede il numero parzialmente nascosto (+39•••••••567).
> **Il messaggio con il codice** parte da un numero WhatsApp di EULAB e resta nella cronologia di quella conversazione sul telefono di chi gestisce il servizio, oltre che sul tuo; il codice scade dopo 10 minuti e si usa una sola volta. Se non completi la verifica, nome e numero inseriti sono cancellati dopo poche ore.
> **Questo dispositivo.** Dopo la verifica il browser ricorda il dispositivo per 180 giorni, rinnovati a ogni accesso, così non devi rifare il codice. Puoi uscire in qualsiasi momento («Esci da questo dispositivo») e il ricordo viene cancellato; cambiando telefono o browser basta rifare nome, numero e codice.
> **Conservazione e cancellazione.** Teniamo nome e numero finché usi l'app e, se per 12 mesi (valore del pannello di ogni app) non entri più, li cancelliamo da soli. Puoi cancellarli subito, in un tocco, da «Cancella i miei dati»: l'identità, il numero e i dispositivi collegati vengono eliminati e non si recuperano. Anche chi gestisce il servizio può cancellarti su tua richiesta. Il registro tecnico degli accessi si cancella dopo 90 giorni. Gli eventuali messaggi già presenti sul telefono di WhatsApp restano nella cronologia di quel telefono finché chi lo gestisce non li elimina. Registriamo solo che un codice è stato richiesto (data e un identificativo abbreviato e non reversibile), per prevenire abusi.

## Limiti noti
- Il tempo con WhatsApp reale e con SMS reale non è misurato (nessun invio reale senza l'ok di Eugenio).
- Collaudo SSO fatto su Keycloak locale pulito, non sul Keycloak di produzione: ripetere `--verify` dopo il deploy.
- Le funzioni `token-exchange:v1` e `admin-fine-grained-authz:v1` sono **in anteprima** in Keycloak 26.x: un aggiornamento maggiore di Keycloak va riprovato con `--verify` prima di essere messo in produzione.
- Il token del dispositivo (ruotato a ogni `resume`, vecchio valido 5 minuti) vive in `localStorage`: se lo svuota il browser (modalità privata, pulizia dati) la persona rifà il codice.
- Rilascio npm dell'SDK: solo da GitHub Actions con trusted publishing e approvazione; la versione di `package.json` non è stata cambiata (vedi `packages/sdk/CHANGELOG.md`).

## Isolamento dell'Ospite (EUL-2249)
Un'identità con riga in `open_identities` raggiunge **solo** gli endpoint marcati `@OpenAllowed()`; tutti gli altri rispondono 403 (a prova di endpoint nuovi: se non è marcato, l'Ospite non c'è). Oggi sono tre più uno: `GET /v1/access`, `GET /v1/context`, `POST /v1/authorize` e `GET /v1/me` (solo la sua app, nessuna email). Squadra (`/v1/team/*`), WhatsApp personale (`/v1/me/whatsapp*`), sicurezza account (`/v1/security/me/*`, `/v1/security/devices/*`), sessioni, notifiche, WhatsApp dell'installazione, `users.read` e le automazioni restano chiusi. Le funzioni di amministrazione (`team.*`, `admin.*`, `users.*`, `whatsapp.*`, `billing.*`, `automation.*`, `security.*`, `eulab-*`, `*.manage`, `*.admin`) non si possono scegliere tra le apribili (`PUT /v1/applications/:id/open-registration` risponde 400) e a runtime non valgono comunque. Prova: `tests/open-registration-isolation.test.ts`.


## Funzioni a una sola persona: lo staff (EUL-2478)
Per accoglienza, sala e amministrazione l'admin dà a **una** identità registrata funzioni che non sono apribili (`book.reception`, `book.hall`, `book.admin`). **Non vanno messe tra le apribili**: le riceverebbe chiunque si registri. Migrazione **030**.

Solo EULAB Admin; per ora via API (nel pannello non c'è la schermata). La persona deve essersi già registrata. Il `subject` si trova in `GET /v1/applications/{app}/open-registration/people?search=…`.

```
GET /v1/applications/{app}/open-registration/people/{subject}/functions
PUT /v1/applications/{app}/open-registration/people/{subject}/functions
    {"customerId": "<cliente>", "functions": ["book.reception"]}
```

- `functions` è l'elenco **completo** per quel cliente: ciò che manca viene tolto, `[]` toglie tutto. L'effetto è immediato (`/v1/access` e `/v1/authorize`; l'app può tenere una sua cache).
- Se la persona viene rimossa dal cliente o revocata dalla squadra, le funzioni date a lei si tolgono (nel registro, `reason: access_revoked`): rientrando vanno ridate.
- Vale solo per quella persona e quel cliente. Restano le regole di sempre: registrazione accesa, persona non bloccata, licenza e funzione comprata e abilitata.
- Si possono dare anche funzioni dell'app che finiscono in `.admin` o `.manage` (`book.admin`). Mai quelle interne di Connect (`team.*`, `admin.*`, `users.*`, `whatsapp.*`, `billing.*`, `automation.*`, `security.*`, `eulab*`). Un ruolo assegnato in altro modo a un'identità aperta continua a non contare.
- Registro: `GET` dice chi ha dato ogni funzione e quando; l'`audit` (`open_registration.functions`) tiene ogni aggiunta e rimozione con l'autore. Se la persona viene cancellata (da sé, dall'admin o per inattività) spariscono anche concessioni e righe.
- Lo staff entra col solo telefono (codice e dispositivo ricordato 180 giorni): chi ha in mano quel telefono ha quelle funzioni. Telefono perso o persona uscita: togliere le funzioni o bloccarla.

Prova: `tests/open-registration-functions.test.ts`.

## Conservazione e cancellazione automatica (EUL-2353)

Pulizia periodica (`OpenRegistrationService.sweep`, ogni 10 minuti dall'API; nei test riceve un orologio simulato). Prova: `tests/open-registration-retention.test.ts`.

| Dato | Quanto resta | Come si cancella |
|---|---|---|
| Sfida non completata (nome, numero cifrato) | 10 min di codice + 3 ore | pulizia periodica (prima solo a `start`/`verify`) |
| Codice rimasto in coda (numero e testo) | 1 ora | pulizia periodica e a `start`/`verify` |
| Token del dispositivo | 180 giorni dall'ultimo uso; a ogni `resume` cambia e il vecchio vale 5 minuti | pulizia periodica toglie scaduti (1 ora dopo) e revocati (1 giorno dopo) |
| Identità, numero, dispositivi | fino a **N mesi senza accessi** (`retentionMonths`, pannello EULAB Admin → app → Registrazione aperta; default 12, da 1 a 120) | cancellazione automatica; subito con «Cancella i miei dati» (`POST /v1/open-registration/forget` col token del dispositivo) o dall'admin |
| Registro delle richieste di codice (`open_send_log`) | 3 giorni | pulizia periodica; subito alla cancellazione della persona |
| Iscrizioni e accessi nel registro tecnico (`audit`) | 90 giorni; subito alla cancellazione della persona | pulizia periodica |
| Ricerche dei nomi dell'amministrazione (`open_registration.people.view`: chi, cosa ha cercato, quanti nomi ha visto) | 1 anno | pulizia periodica |
| Righe di cancellazione (`open_registration.delete*`: identificativo opaco e motivo) | senza scadenza | restano come prova |
| **Backup del database** | gli ultimi `CONNECT_BACKUP_KEEP` (3), ruotati solo quando se ne fa uno nuovo | **non automatica**: vedi sotto |

**Backup.** `deploy/scripts/backup.sh` gira ogni notte e conserva gli ultimi due. Una persona cancellata resta quindi nei backup per circa due giorni. Se si ripristina un backup, le cancellazioni fatte dopo la sua data si perdono: servirebbe un elenco delle cancellazioni fuori dal database da ripassare dopo il ripristino, che oggi non esiste.
