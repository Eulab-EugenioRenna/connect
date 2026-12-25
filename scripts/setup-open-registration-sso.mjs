// Prepara il realm SSO per la registrazione aperta (EUL-2217): sessione senza password tramite lo scambio di token
// con impersonazione, usato da `resume` e `verify`. Ripetibile: non duplica policy né permessi.
//
// Prerequisiti (Keycloak 26.x): avvio con `--features=token-exchange:v1,admin-fine-grained-authz:v1`
// e client `connect-identity-admin` già creato da `scripts/setup-admin.mjs`.
//
//   node scripts/setup-open-registration-sso.mjs            # configura
//   node scripts/setup-open-registration-sso.mjs --verify   # configura e prova (utente temporaneo, poi cancellato)
//
// Variabili: KEYCLOAK_INTERNAL_URL (o QA_KEYCLOAK_URL), KEYCLOAK_ADMIN, KEYCLOAK_ADMIN_PASSWORD, OIDC_IDENTITY_ADMIN_SECRET
// e, per --verify, OIDC_CLIENT_SECRET (client connect-api). EULAB_ENV_FILE sceglie il file .env (predefinito .env).
import {randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {configureIdentityProofProfile} from './identity-proof-profile.mjs';

export const POLICY_NAME='connect-identity-admin-impersona';
const REALM='eulab',IDENTITY_CLIENT='connect-identity-admin',API_CLIENT='connect-api';

/** Esegue la configurazione con una funzione `admin(path, method, body)` già autenticata sul realm. Restituisce l'esito per i controlli. */
export async function configureOpenRegistrationSso(admin){
 await configureIdentityProofProfile(admin);
 const [identity]=await admin(`/clients?clientId=${IDENTITY_CLIENT}`);
 if(!identity)throw new Error(`Client ${IDENTITY_CLIENT} assente: esegui prima scripts/setup-admin.mjs`);
 const [api]=await admin(`/clients?clientId=${API_CLIENT}`);if(!api)throw new Error(`Client ${API_CLIENT} assente nel realm`);
 const [management]=await admin('/clients?clientId=realm-management');
 const base=`/clients/${management.id}/authz/resource-server`;
 // 1. abilita i permessi fini (crea il resource server di realm-management, che nel realm pulito non esiste)
 const users=await admin('/users-management-permissions','PUT',{enabled:true});
 const apiPermissions=await admin(`/clients/${api.id}/management/permissions`,'PUT',{enabled:true});
 // 2. policy «solo il client connect-identity-admin»
 const find=async()=>(await admin(`${base}/policy?name=${encodeURIComponent(POLICY_NAME)}&type=client`)).find(p=>p.name===POLICY_NAME);
 let policy=await find();
 if(!policy){await admin(`${base}/policy/client`,'POST',{type:'client',logic:'POSITIVE',decisionStrategy:'UNANIMOUS',name:POLICY_NAME,clients:[identity.id]});policy=await find();}
 else{const detail=await admin(`${base}/policy/client/${policy.id}`);if(!(detail.clients||[]).includes(identity.id))await admin(`${base}/policy/client/${policy.id}`,'PUT',{...detail,clients:[...new Set([...(detail.clients||[]),identity.id])]});}
 // 3. permesso di impersonare gli utenti e di scambiare verso l'audience connect-api
 await attach(admin,base,users.scopePermissions.impersonate,policy.id);
 await attach(admin,base,apiPermissions.scopePermissions['token-exchange'],policy.id);
 return {policyId:policy.id,impersonate:users.scopePermissions.impersonate,tokenExchange:apiPermissions.scopePermissions['token-exchange']};
}
async function attach(admin,base,permissionId,policyId){
 const current=await admin(`${base}/permission/scope/${permissionId}`);
 const assigned=(await admin(`${base}/policy/${permissionId}/associatedPolicies`)).map(p=>p.id);
 if(assigned.includes(policyId))return;
 await admin(`${base}/permission/scope/${permissionId}`,'PUT',{...current,policies:[...assigned,policyId]});
}

/** Prova reale: utente senza email, scambio, introspezione come fa l'API, cancellazione. Lancia se qualcosa non va. */
export async function verifyOpenRegistrationSso({issuer,admin,identitySecret,apiSecret}){
 const username='op_verifica_'+randomBytes(6).toString('hex'),steps=[];
 const created=await fetch(`${issuer}/admin/realms/${REALM}/users`,{method:'POST',headers:{...admin.headers,'content-type':'application/json'},body:JSON.stringify({username,firstName:'Prova registrazione aperta',lastName:'',enabled:true,emailVerified:false,attributes:{eulab_open_app:['verifica']},requiredActions:[]})});
 if(created.status!==201)throw new Error(`Creazione utente senza email: ${created.status}`);
 const subject=created.headers.get('location').split('/').pop();steps.push('utente senza email creato');
 try{
  const user=await (await fetch(`${issuer}/admin/realms/${REALM}/users/${subject}`,{headers:admin.headers})).json();
  if(user.attributes?.eulab_open_app?.[0]!=='verifica')throw new Error('L’attributo eulab_open_app non è stato salvato: manca nel profilo utente del realm');
  steps.push('attributo eulab_open_app salvato');
  const exchange=await fetch(`${issuer}/realms/${REALM}/protocol/openid-connect/token`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',client_id:IDENTITY_CLIENT,client_secret:identitySecret,requested_subject:subject,requested_token_type:'urn:ietf:params:oauth:token-type:access_token',audience:API_CLIENT})});
  const body=await exchange.json();if(!exchange.ok||!body.access_token)throw new Error(`Scambio di token rifiutato (${exchange.status}): ${body.error_description||body.error}`);
  const claims=JSON.parse(Buffer.from(body.access_token.split('.')[1],'base64url').toString());
  if(claims.sub!==subject||![].concat(claims.aud).includes(API_CLIENT))throw new Error('Il token scambiato non ha soggetto o audience attesi');
  if(claims.realm_access?.roles?.some(r=>r.startsWith('eulab-')))throw new Error('Il token scambiato contiene ruoli EULAB');
  steps.push(`scambio riuscito (token ${body.expires_in}s, nessun refresh token)`);
  if(apiSecret){
   const introspection=await (await fetch(`${issuer}/realms/${REALM}/protocol/openid-connect/token/introspect`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:body.access_token,client_id:API_CLIENT,client_secret:apiSecret})})).json();
   if(!introspection.active||introspection.sub!==subject)throw new Error('L’introspezione non riconosce il token scambiato');steps.push('introspezione come fa l’API: attivo');
  }
 }finally{
  await fetch(`${issuer}/admin/realms/${REALM}/users/${subject}`,{method:'DELETE',headers:admin.headers});steps.push('utente di prova cancellato');
 }
 return steps;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const envFile=process.env.EULAB_ENV_FILE||'.env';
 if(process.env.CONNECT_BOOTSTRAP!=='true'){try{process.loadEnvFile(envFile);}catch{}}
 for(const key of ['KEYCLOAK_ADMIN','KEYCLOAK_ADMIN_PASSWORD'])if(!process.env[key])throw new Error(`Configurazione mancante: ${key}`);
 const issuer=(process.env.KEYCLOAK_INTERNAL_URL||process.env.QA_KEYCLOAK_URL||'http://keycloak:8080').replace(/\/$/,'');
 const tokenResponse=await fetch(issuer+'/realms/master/protocol/openid-connect/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'password',client_id:'admin-cli',username:process.env.KEYCLOAK_ADMIN,password:process.env.KEYCLOAK_ADMIN_PASSWORD})});
 if(!tokenResponse.ok)throw new Error(`Accesso admin SSO rifiutato: ${tokenResponse.status}`);
 const headers={Authorization:`Bearer ${(await tokenResponse.json()).access_token}`};
 async function admin(path,method='GET',body){
  const r=await fetch(`${issuer}/admin/realms/${REALM}${path}`,{method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw new Error(`Configurazione SSO ${method} ${path}: ${r.status}`);const text=await r.text();return text?JSON.parse(text):null;
 }
 admin.headers=headers;
 const result=await configureOpenRegistrationSso(admin);
 console.log('Registrazione aperta: scambio di token configurato (policy '+result.policyId+').');
 if(process.argv.includes('--verify')){
  if(!process.env.OIDC_IDENTITY_ADMIN_SECRET)throw new Error('--verify richiede OIDC_IDENTITY_ADMIN_SECRET');
  for(const step of await verifyOpenRegistrationSso({issuer,admin,identitySecret:process.env.OIDC_IDENTITY_ADMIN_SECRET,apiSecret:process.env.OIDC_CLIENT_SECRET}))console.log(' ✓ '+step);
 }
}
