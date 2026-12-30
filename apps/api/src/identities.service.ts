import {guardSubjectSeats} from './seats.js';
import {Injectable,BadRequestException,ConflictException,ForbiddenException,NotFoundException,ServiceUnavailableException} from '@nestjs/common';
import {Database,audit} from './database.js';
import {required} from './config.js';
export interface ManagedIdentity {subject:string;username:string;email:string;display_name:string;enabled:boolean;user_type:'admin'|'client'}
/** Il provider ha rifiutato la password in creazione (policy locale). */
export class ProviderPasswordRejected extends Error {}
@Injectable()
export class IdentitiesService {
 private token?:{value:string;expires:number};
 constructor(private readonly db:Database){}
 async request(path:string,method='GET',body?:unknown,invalidInputMessage='Richiesta non valida per il servizio identità'):Promise<{body:any;location:string|null}>{
  const issuer=required('OIDC_INTERNAL_ISSUER');const secret=process.env.OIDC_IDENTITY_ADMIN_SECRET;
  if(!secret)throw new ServiceUnavailableException('Configura il servizio identità con scripts/setup-admin.mjs');
  if(!this.token||this.token.expires<Date.now()){
   const r=await fetch(issuer+'/protocol/openid-connect/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:'connect-identity-admin',client_secret:secret}),signal:AbortSignal.timeout(5000)});
   if(!r.ok)throw new ServiceUnavailableException('Servizio identità SSO non disponibile');const t=await r.json();this.token={value:t.access_token,expires:Date.now()+(t.expires_in-30)*1000};
  }
  const url=issuer.replace('/realms/','/admin/realms/')+path;
  const r=await fetch(url,{method,headers:{Authorization:`Bearer ${this.token.value}`,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
  if(r.status===409)throw new ConflictException('Username o email già presente: collega esplicitamente l’identità esistente');
  if(r.status===400)throw new BadRequestException(invalidInputMessage);
  if(r.status===404)throw new NotFoundException('Identità SSO non trovata');
  if(!r.ok)throw new ServiceUnavailableException(`Operazione identità SSO non riuscita (${r.status})`);
  const text=await r.text();return {body:text?JSON.parse(text):null,location:r.headers.get('location')};
 }
 async roles(subject:string){return (await this.request(`/users/${encodeURIComponent(subject)}/role-mappings/realm/composite`)).body as {id:string;name:string}[];}
 private async representation(user:any):Promise<ManagedIdentity>{
  const roles=await this.roles(user.id);return {subject:user.id,username:user.username,email:user.email||'',display_name:[user.firstName,user.lastName].filter(Boolean).join(' ')||user.username,enabled:user.enabled,user_type:roles.some(r=>r.name==='eulab-admin')?'admin':'client'};
 }
 async list(){
  const users=(await this.request('/users?max=1000&briefRepresentation=false')).body as any[];
  // Le identità della registrazione aperta (un'app, un telefono) non sono utenti da gestire a mano: restano fuori dall'elenco.
  const result:ManagedIdentity[]=[];for(const user of users){if(!user.serviceAccountClientId&&!user.username.startsWith('service-account-')&&!user.attributes?.eulab_open_app)result.push(await this.representation(user));}return result;
 }
 async findUserByEmail(email:string):Promise<any|null>{
  const users=(await this.request('/users?'+new URLSearchParams({email,exact:'true',max:'2',briefRepresentation:'false'}))).body as any[];
  return users.find(u=>String(u.email||'').toLowerCase()===email.toLowerCase())||null;
 }
 async findUserByUsername(username:string):Promise<any|null>{
  const users=(await this.request('/users?'+new URLSearchParams({username,exact:'true',max:'2',briefRepresentation:'false'}))).body as any[];
  return users.find(u=>String(u.username||'').toLowerCase()===username.toLowerCase())||null;
 }
 async user(subject:string):Promise<any>{return (await this.request('/users/'+encodeURIComponent(subject))).body;}
 /**
  * Crea l'identità di una pratica di onboarding. Se la risposta del provider e'
  * andata persa, la ripetizione recupera soltanto l'identità marcata con la
  * stessa pratica: nessuna unione per email e nessun reset di credenziali.
  */
 async createOnboardingUser(input:{requestId:string;sourceId:string;email:string;firstName:string;lastName:string;password:string}):Promise<{subject:string;user:any;recovered:boolean}>{
  const username=input.email.toLowerCase();
  const proof=[input.requestId];
  const payload:any={username,email:input.email,firstName:input.firstName,lastName:input.lastName,enabled:true,emailVerified:false,
   attributes:{eulab_onboarding_request:proof,eulab_onboarding_source:[input.sourceId]},
   credentials:[{type:'password',value:input.password,temporary:false}],requiredActions:[]};
  let created:any;
  try{created=await this.request('/users','POST',payload,'La password non rispetta la policy del provider identità');}
  catch(error){
   if(error instanceof ConflictException){
    const existing=await this.findUserByUsername(username);
    if(existing&&Array.isArray(existing.attributes?.eulab_onboarding_request)&&existing.attributes.eulab_onboarding_request.includes(input.requestId))return {subject:existing.id,user:existing,recovered:true};
    throw new ConflictException('Identità SSO già presente: serve un collegamento esplicito dell’amministratore. Nessuna unione automatica per email.');
   }
   if(error instanceof BadRequestException)throw new ProviderPasswordRejected('La password non rispetta la policy del provider identità');
   throw error;
  }
  const subject=created.location?.split('/').pop();
  if(!subject)throw new ServiceUnavailableException('Identità creata: ripeti la richiesta per completare il collegamento');
  return {subject,user:(await this.request('/users/'+encodeURIComponent(subject))).body,recovered:false};
 }
 /**
  * Identità della registrazione aperta: nome opaco, nessuna email né password, nessun ruolo EULAB. L'attributo
  * `eulab_open_app` la lega a una sola app. Ripetibile: se l'utente esiste già con lo stesso attributo lo recupera.
  */
 async createOpenUser(input:{username:string;displayName:string;appId:string}):Promise<{subject:string;recovered:boolean}>{
  const payload={username:input.username,firstName:input.displayName,lastName:'',enabled:true,emailVerified:false,attributes:{eulab_open_app:[input.appId]},requiredActions:[]};
  let subject:string|undefined,recovered=false;
  try{subject=(await this.request('/users','POST',payload)).location?.split('/').pop();}
  catch(error){
   if(!(error instanceof ConflictException))throw error;
   const existing=await this.findUserByUsername(input.username);
   if(!existing||!Array.isArray(existing.attributes?.eulab_open_app)||!existing.attributes.eulab_open_app.includes(input.appId))throw error;
   subject=existing.id;recovered=true;
  }
  if(!subject)throw new ServiceUnavailableException('Identità creata: ripeti la richiesta per completare il collegamento');
  // Difesa in profondità: un'identità aperta non deve mai avere ruoli EULAB, qualunque cosa assegni il realm per default.
  const privileged=(await this.roles(subject)).filter(r=>['eulab-admin','eulab-technician'].includes(r.name));
  if(privileged.length){await this.request(`/users/${encodeURIComponent(subject)}`,'DELETE');throw new ForbiddenException('Ruolo non consentito per un’identità aperta');}
  return {subject,recovered};
 }
 /** Cancella l'identità aperta dal provider (sessioni comprese). Se non esiste più non è un errore. */
 async removeOpenUser(subject:string){
  try{await this.request(`/users/${encodeURIComponent(subject)}/logout`,'POST');await this.request(`/users/${encodeURIComponent(subject)}`,'DELETE');}
  catch(error){if(!(error instanceof NotFoundException))throw error;}
 }
 /**
  * Sessione dell'app per un'identità verificata, senza password: scambio di token del client server
  * `connect-identity-admin` (impersonazione, audience connect-api). Richiede la funzione token-exchange del realm
  * e il permesso di impersonare sugli utenti: vedi docs/REGISTRAZIONE-APERTA-API.md.
  */
 async sessionFor(subject:string):Promise<{accessToken:string;expiresIn:number}>{
  const secret=process.env.OIDC_IDENTITY_ADMIN_SECRET;
  if(!secret)throw new ServiceUnavailableException('Configura il servizio identità con scripts/setup-admin.mjs');
  // Collaudo su Keycloak 26.3: lo scambio con impersonazione riesce anche per un utente disabilitato, quindi lo si controlla prima.
  const user=(await this.request('/users/'+encodeURIComponent(subject))).body;
  if(!user||user.enabled===false)throw new ForbiddenException('Identità disabilitata');
  // Difesa in profondità (EUL-2250): il permesso di impersonare vale sull'intero realm, quindi lo scambio parte solo per
  // un'identità della registrazione aperta (attributo `eulab_open_app`), mai per un utente EULAB qualunque.
  const openApp=user.attributes?.eulab_open_app;
  if(!Array.isArray(openApp)||!openApp.some((v:unknown)=>typeof v==='string'&&v))throw new ForbiddenException('Sessione non consentita per questa identità');
  const r=await fetch(required('OIDC_INTERNAL_ISSUER')+'/protocol/openid-connect/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',client_id:'connect-identity-admin',client_secret:secret,requested_subject:subject,requested_token_type:'urn:ietf:params:oauth:token-type:access_token',audience:'connect-api'}),signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw new ServiceUnavailableException('Sessione non disponibile: riprova tra poco');
  const t=await r.json();if(!t.access_token)throw new ServiceUnavailableException('Sessione non disponibile: riprova tra poco');
  // Il token scambiato non deve portare ruoli EULAB e deve essere proprio di questa identità, qualunque cosa risponda il provider.
  let claims:any={};try{claims=JSON.parse(Buffer.from(String(t.access_token).split('.')[1],'base64url').toString());}catch{}
  if(claims.sub!==subject||(claims.realm_access?.roles||[]).some((role:unknown)=>typeof role==='string'&&role.startsWith('eulab-')))throw new ForbiddenException('Sessione non consentita per questa identità');
  return {accessToken:t.access_token,expiresIn:Number(t.expires_in)||300};
 }
 async create(b:{username:string;email:string;displayName:string;userType:'admin'|'client';password:string;temporaryPassword:boolean},actor:string){
  await this.db.transaction(tx=>audit(tx,actor,'identity.sso.create.requested',b.username,{username:b.username,userType:b.userType}));
  const response=await this.request('/users','POST',{username:b.username,email:b.email||undefined,firstName:b.displayName.split(' ')[0],lastName:b.displayName.split(' ').slice(1).join(' '),enabled:true,credentials:[{type:'password',value:b.password,temporary:b.temporaryPassword}]});
  const subject=response.location?.split('/').pop();if(!subject)throw new ServiceUnavailableException('Identità creata: identificativo non restituito da SSO');
  await this.applyType(subject,b.userType);
  await this.db.transaction(async tx=>{await tx.query('INSERT INTO identities VALUES($1,$2,true) ON CONFLICT(subject) DO UPDATE SET display_name=$2,enabled=true',[subject,b.displayName]);await audit(tx,actor,'identity.sso.create',subject,{username:b.username,userType:b.userType});});
  return this.representation((await this.request(`/users/${subject}`)).body);
 }
 private async applyType(subject:string,type:'admin'|'client'){
  const path=`/users/${encodeURIComponent(subject)}/role-mappings/realm`;
  if(type==='admin'){const role=(await this.request('/roles/eulab-admin')).body;await this.request(path,'POST',[role]);}
  else{const roles=(await this.request(path)).body.filter((r:any)=>['eulab-admin','eulab-technician'].includes(r.name));if(roles.length)await this.request(path,'DELETE',roles);}
 }
 async remove(subject:string,actor:string){
  if(subject===actor)throw new ForbiddenException('Non puoi eliminare il tuo accesso amministratore corrente');
  const user=(await this.request(`/users/${encodeURIComponent(subject)}`)).body;
  if(user.serviceAccountClientId||user.username.startsWith('service-account-'))throw new ForbiddenException('Account di servizio protetto');
  await this.db.transaction(tx=>audit(tx,actor,'identity.sso.delete.requested',subject));
  await this.request(`/users/${encodeURIComponent(subject)}/logout`,'POST');
  await this.request(`/users/${encodeURIComponent(subject)}`,'DELETE');
  await this.db.transaction(async tx=>{for(const table of ['notifications','assignments','app_access_revocations','local_links','app_local_users','memberships','identities'])await tx.query(`DELETE FROM ${table} WHERE subject=$1`,[subject]);await audit(tx,actor,'identity.sso.delete',subject);});
  return {removed:true};
 }
 async update(subject:string,b:{displayName:string;email:string;enabled:boolean;userType:'admin'|'client'},actor:string){
  if(subject===actor&&(!b.enabled||b.userType!=='admin'))throw new ForbiddenException('Non puoi revocare il tuo accesso amministratore corrente');
  return this.db.transaction(async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(901275)');
   if(!(await this.roles(actor)).some(r=>r.name==='eulab-admin'))throw new ForbiddenException('Accesso amministratore revocato');
   const user=(await this.request(`/users/${encodeURIComponent(subject)}`)).body;
   if(user.serviceAccountClientId||user.username.startsWith('service-account-'))throw new ForbiddenException('Gli account di servizio non sono utenti configurabili');
   await audit(tx,actor,'identity.sso.update.requested',subject,{...b});
   // La riga locale prima del provider: se riattivare supera i posti di un piano, il provider non va toccato.
   const checkSeats=await guardSubjectSeats(tx,subject);
   await tx.query('INSERT INTO identities VALUES($1,$2,$3) ON CONFLICT(subject) DO UPDATE SET display_name=$2,enabled=$3',[subject,b.displayName,b.enabled]);
   await checkSeats();
   await this.request(`/users/${encodeURIComponent(subject)}`,'PUT',{...user,firstName:b.displayName.split(' ')[0],lastName:b.displayName.split(' ').slice(1).join(' '),email:b.email||undefined,enabled:b.enabled});
   const previousType=(await this.roles(subject)).some(r=>r.name==='eulab-admin')?'admin':'client';
   await this.applyType(subject,b.userType);
   if(!b.enabled||previousType!==b.userType)await this.request(`/users/${encodeURIComponent(subject)}/logout`,'POST');
   await audit(tx,actor,'identity.sso.update',subject,{...b});return {subject,...b};
  });
 }
}
