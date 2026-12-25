/**
 * Registrazione aperta con il telefono (EUL-2201/2217): nome + numero → codice → sessione, senza lasciare la pagina.
 * Dalle volte dopo il dispositivo è riconosciuto con un token da 180 giorni (`resume`), senza codice; il token cambia a ogni `resume` e si salva quello nuovo.
 * Non serve SSO nel browser: la sessione arriva da Connect e vale per questa sola app.
 */
export interface OpenRegistrationConfig {
 /** Indirizzo dell'API Connect, es. `https://connect.eulab.cloud`. */
 apiUrl:string;
 /** Identificativo dell'app (chiave in Connect) e installazione della chiesa/cliente. */
 appId:string;
 installationId:string;
 /** Dove tenere il token del dispositivo. Predefinito: `localStorage`; `null` = solo in memoria (si perde al ricaricamento). */
 storage?:Pick<Storage,'getItem'|'setItem'|'removeItem'>|null;
 fetch?:typeof fetch;
 /** Per i test: orologio in millisecondi. */
 now?:()=>number;
}
/** Quello che l'app riceve della persona: mai il telefono. `subject` e `localUserId` sono identificativi opachi. */
export interface OpenRegistrationPerson {subject:string;localUserId:string;displayName:string;appId:string;installationId:string}
export type OpenRegistrationErrorCode=
 |'invalid_input' // nome o numero non validi (anche prefissi non ammessi)
 |'invalid_code' // codice sbagliato, scaduto o già usato
 |'inactive' // la registrazione aperta non è attiva per questa app
 |'too_many_requests' // limiti antiabuso: aspettare
 |'unavailable' // invio del codice o sessione non disponibili: riprovare
 |'device_unknown' // dispositivo revocato, scaduto o bloccato: serve un nuovo codice
 |'no_pending_registration' // verify() prima di start()
 |'network';
export class OpenRegistrationError extends Error{
 constructor(readonly code:OpenRegistrationErrorCode,message:string,readonly status:number=0){super(message);this.name='OpenRegistrationError';}
}
interface Session {accessToken:string;tokenType:string;expiresIn:number}
interface Reply extends OpenRegistrationPerson {session:Session;deviceToken?:string;deviceTokenExpiresAt?:string}
interface Saved {deviceToken:string;deviceTokenExpiresAt:string;person:OpenRegistrationPerson}
const SAFETY_MS=30_000;

export class ConnectOpenRegistration {
 private pending:{challengeId:string;startedAt:number}|null=null;
 private token:{value:string;expiresAt:number}|null=null;
 private renewing?:Promise<OpenRegistrationPerson|null>;
 private current:OpenRegistrationPerson|null=null;
 private readonly http:typeof fetch;
 private readonly storage:OpenRegistrationConfig['storage'];
 private readonly clock:()=>number;
 constructor(readonly config:OpenRegistrationConfig){
  this.http=config.fetch??((...args)=>fetch(...args));
  this.clock=config.now??Date.now;
  this.storage=config.storage===undefined?(typeof localStorage==='undefined'?null:localStorage):config.storage;
  const saved=this.load();if(saved)this.current=saved.person;
 }
 private get storageKey(){return `connect.open:${this.config.apiUrl}:${this.config.installationId}`;}
 private load():Saved|null{
  let raw:string|null|undefined;try{raw=this.storage?.getItem(this.storageKey);}catch{return null;}if(!raw)return null;
  try{const v=JSON.parse(raw);if(typeof v.deviceToken==='string'&&typeof v.deviceTokenExpiresAt==='string'&&Date.parse(v.deviceTokenExpiresAt)>this.clock()&&v.person?.localUserId)return v;}catch{}
  try{this.storage?.removeItem(this.storageKey);}catch{}return null;
 }
 private memoryDevice:Saved|null=null;
 private persisted=false;
 private device():Saved|null{
  const stored=this.storage?this.load():null;if(stored)return stored;
  // Senza storage, o se non si è riusciti a scrivere (modalità privata): vale la copia in memoria. Se lo storage c'è e non ha più il dispositivo (uscita da un'altra scheda), no.
  return !this.persisted&&this.memoryDevice&&Date.parse(this.memoryDevice.deviceTokenExpiresAt)>this.clock()?this.memoryDevice:null;
 }
 private forget(){this.token=null;this.current=null;this.pending=null;this.memoryDevice=null;try{this.storage?.removeItem(this.storageKey);}catch{}}

 /** La persona riconosciuta (dopo `verify` o `resume`), altrimenti `null`. */
 get person(){return this.current;}
 /** C'è un dispositivo salvato (non scaduto): `resume()` può funzionare senza codice. */
 get hasDevice(){return this.device()!==null;}

 private async post<T>(path:string,body:unknown):Promise<T>{
  let response:Response;
  try{response=await this.http(this.config.apiUrl.replace(/\/$/,'')+'/v1/open-registration/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});}
  catch{throw new OpenRegistrationError('network','Connessione non riuscita. Controlla la rete e riprova.');}
  const text=await response.text();let data:any=null;try{data=text?JSON.parse(text):null;}catch{}
  if(response.ok)return data as T;
  const message=typeof data?.message==='string'?data.message:Array.isArray(data?.message)?data.message.join(' '):'';
  const s=response.status;
  if(s===400)throw new OpenRegistrationError(/codice/i.test(message)?'invalid_code':'invalid_input',message||'Dati non validi.',s);
  if(s===401)throw new OpenRegistrationError('device_unknown','Dispositivo non riconosciuto: serve un nuovo codice.',s);
  if(s===403)throw new OpenRegistrationError('inactive','La registrazione non è attiva per questa app.',s);
  if(s===429)throw new OpenRegistrationError('too_many_requests','Troppe richieste ravvicinate. Riprova tra qualche minuto.',s);
  throw new OpenRegistrationError('unavailable','Servizio momentaneamente non disponibile. Riprova tra poco.',s);
 }
 private accept(reply:Reply,previous?:Saved|null){
  if(!reply?.session?.accessToken)throw new OpenRegistrationError('unavailable','Risposta non valida dal server.');
  const {session,deviceToken,deviceTokenExpiresAt,...person}=reply;
  this.current=person;this.token={value:session.accessToken,expiresAt:this.clock()+session.expiresIn*1000};
  const saved:Saved|null=deviceToken&&deviceTokenExpiresAt?{deviceToken,deviceTokenExpiresAt,person}:previous?{...previous,person}:null;
  if(saved){this.memoryDevice=saved;try{this.storage?.setItem(this.storageKey,JSON.stringify(saved));this.persisted=!!this.storage;}catch{this.persisted=false;/* modalità privata o spazio pieno: il dispositivo resta in memoria fino al ricaricamento */}}
  return person;
 }

 /** Passo 1: invia il codice (WhatsApp o SMS). La risposta è identica per numeri nuovi e già registrati. Vale anche per recuperare l'accesso da un nuovo dispositivo. */
 async start(input:{name:string;phone:string}){
  const reply=await this.post<{challengeId:string}>('start',{appId:this.config.appId,installationId:this.config.installationId,name:input.name.trim(),phone:input.phone.trim()});
  this.pending={challengeId:reply.challengeId,startedAt:this.clock()};return reply;
 }
 /** Passo 2: conferma le 6 cifre. Salva il token del dispositivo e restituisce la persona. */
 async verify(code:string){
  if(!this.pending)throw new OpenRegistrationError('no_pending_registration','Richiedi prima il codice.');
  const digits=code.replace(/\s/g,'');if(!/^\d{6}$/.test(digits))throw new OpenRegistrationError('invalid_code','Il codice ha 6 cifre.');
  const reply=await this.post<Reply>('verify',{challengeId:this.pending.challengeId,code:digits});
  this.pending=null;return this.accept(reply);
 }
 /**
  * Dalle volte dopo: nuova sessione dal token del dispositivo, senza codice. `null` se non c'è un dispositivo salvato o se
  * è stato revocato/scaduto (in quel caso lo dimentica: l'app mostra di nuovo nome + numero). Con la rete assente o il
  * server in errore lancia e conserva il dispositivo.
  */
 resume():Promise<OpenRegistrationPerson|null>{
  if(this.renewing)return this.renewing;
  const saved=this.device();if(!saved){this.forget();return Promise.resolve(null);}
  const operation=(async()=>{
   try{return this.accept(await this.post<Reply>('resume',{deviceToken:saved.deviceToken}),saved);}
   catch(error){if(error instanceof OpenRegistrationError&&(error.code==='device_unknown'||error.code==='inactive')){this.forget();return null;}throw error;}
  })().finally(()=>{this.renewing=undefined;});
  this.renewing=operation;return operation;
 }
 /** Token di accesso valido (lo rinnova da solo con `resume` poco prima della scadenza). `null` se serve registrarsi. */
 async accessToken():Promise<string|null>{
  if(this.token&&this.clock()<this.token.expiresAt-SAFETY_MS)return this.token.value;
  return (await this.resume())&&this.token?this.token.value:null;
 }
 /** Chiamata autenticata all'API Connect per questa installazione (stesso comportamento di `ConnectBrowser.request`). Un 401 provoca un solo rinnovo. */
 async request<T=any>(path:string,method='GET',body?:unknown,extra:Record<string,string>={}):Promise<T>{
  for(let attempt=0;;attempt++){
   const token=await this.accessToken();if(!token)throw new OpenRegistrationError('device_unknown','Registrati per continuare.',401);
   let response:Response;
   try{response=await this.http(this.config.apiUrl.replace(/\/$/,'')+path,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','X-Installation-Id':this.config.installationId,...extra},body:body===undefined?undefined:JSON.stringify(body)});}
   catch{throw new OpenRegistrationError('network','Connessione non riuscita. Controlla la rete e riprova.');}
   if(response.status===401&&attempt===0){this.token=null;continue;}
   const text=await response.text();let data:any=null;let parsed=true;if(text){try{data=JSON.parse(text);}catch{parsed=false;}}
   if(!response.ok)throw Object.assign(new Error(parsed&&typeof data?.message==='string'?data.message:'Richiesta non riuscita ('+response.status+').'),{status:response.status});
   if(!parsed)throw Object.assign(new Error('Risposta non valida dal server. Riprova tra poco.'),{status:response.status});
   return data;
  }
 }
 /** Esce da questo dispositivo: lo revoca sul server (se raggiungibile) e dimentica tutto in locale. Per un nuovo accesso serve un codice. */
 async signOut(){
  const saved=this.device();this.forget();
  if(saved)try{await this.post('logout',{deviceToken:saved.deviceToken});}catch{/* già dimenticato in locale; la scadenza a 180 giorni resta il limite */}
 }
}
