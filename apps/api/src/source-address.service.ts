import {BadRequestException,ConflictException,Injectable,NotFoundException,ServiceUnavailableException} from '@nestjs/common';
import {Database,audit} from './database.js';
import {IdentitiesService} from './identities.service.js';
import {CatalogReader} from './catalog-reader.js';
import {CatalogSourceService} from './catalog-source.service.js';
import {functionMatrixSchema} from './function-matrix.js';
import {seal,unseal} from './security.js';
import type {z} from 'zod';
import type {sourceAddressSchema} from './onboarding.schemas.js';

const originOf=(value:string)=>{try{return new URL(value).origin;}catch{return '';}};
/** Sposta un URL sulla nuova origine; quelli di altre origini restano identici. */
export const moveUrl=(value:string,from:string,to:string)=>{if(value===from)return to;if(originOf(value)!==from)return value;const u=new URL(value);return to+u.pathname+u.search+u.hash;};
const unique=(values:string[])=>[...new Set(values)];
type Client={id:string;redirectUris?:string[];webOrigins?:string[];rootUrl?:string;baseUrl?:string;adminUrl?:string;attributes?:Record<string,string>};
const LOGOUT='post.logout.redirect.uris';

/**
 * Cambio di indirizzo di un'app già approvata: sorgente, ritorno dal login (Connect e Keycloak),
 * matrice, installazioni ed eventi si spostano insieme. Keycloak accetta entrambi gli indirizzi
 * finché il database non è salvato, poi solo quello nuovo.
 */
@Injectable()
export class SourceAddressService {
 constructor(private readonly db:Database,private readonly identities:IdentitiesService,private readonly reader:CatalogReader,private readonly catalogs:CatalogSourceService){}

 async change(id:string,body:z.infer<typeof sourceAddressSchema>,actor:string){
  const [source]=await this.db.query<any>('SELECT * FROM connect_sources WHERE id=$1',[id]);
  if(!source)throw new NotFoundException('Sorgente non trovata');
  const {from,to}=body,origins=source.origins as string[],appId=source.approved_app_id||source.app_id;
  if(from===to)throw new BadRequestException('Il nuovo indirizzo è uguale a quello attuale');
  if(source.environment==='production'&&!to.startsWith('https://'))throw new BadRequestException('In produzione serve un indirizzo HTTPS');
  // Ripetere la stessa richiesta completa la pulizia di Keycloak rimasta a metà.
  const done=!origins.includes(from)&&origins.includes(to);
  if(!done&&!origins.includes(from))throw new BadRequestException('L’indirizzo di partenza non appartiene a questa app');
  if(!done)await this.assertFree(this.db.query.bind(this.db),source,appId,from,to);
  const config=source.configuration_cipher?JSON.parse(unseal(source.configuration_cipher)):null;
  const managed=!!config&&config.issuer===process.env.OIDC_ISSUER;
  const newCatalog=source.catalog_url?moveUrl(source.catalog_url,from,to):null;
  if(!done&&newCatalog&&newCatalog!==source.catalog_url)await this.verifyCatalog(newCatalog,appId);
  const warnings:string[]=[];
  if(config&&!managed)warnings.push('Il login usa un fornitore esterno: autorizza lì il nuovo indirizzo di ritorno.');
  const installations=await this.db.query<any>('SELECT i.id FROM installations i JOIN source_installation_bindings b ON b.installation_id=i.id WHERE b.source_id=$1 AND i.domain=$2',[id,from]);
  const summary={sourceId:id,appId,from,to,installations:installations.length,
   catalogUrl:newCatalog,redirectUri:config?moveUrl(config.redirectUri,from,to):null,
   webhookUrl:source.billing_webhook_url?moveUrl(source.billing_webhook_url,from,to):null};
  if(body.preview)return {...summary,applied:false,warnings};

  const client=managed?await this.client(config.clientId):null;
  if(client&&client.attributes?.['connect.sourceId']&&client.attributes['connect.sourceId']!==id)throw new ConflictException('Il client SSO appartiene a un’altra sorgente');
  if(!done){
   if(client)await this.save({...client,...this.moved(client,from,to,true)});
   try{await this.persist(id,from,to,appId,actor);}
   catch(error){
    if(client)await this.save(client).catch(()=>undefined);
    throw error;
   }
  }
  if(client){
   try{await this.save({...client,...this.moved(client,from,to,false)});}
   catch{warnings.push('Il vecchio indirizzo è ancora accettato dal login: ripeti il cambio per completare.');}
  }
  const catalog=newCatalog?await this.catalogs.sync(appId,actor):null;
  if(catalog&&!catalog.ok)warnings.push('Matrice non ancora riletta: '+catalog.error);
  return {...summary,applied:true,warnings};
 }

 private async assertFree(query:(sql:string,params?:any[])=>Promise<any[]>,source:any,appId:string,from:string,to:string){
  const taken=await query(`SELECT 1 FROM connect_sources WHERE id<>$1 AND COALESCE(approved_app_id,app_id)<>$2 AND origins ? $3
   UNION ALL SELECT 1 FROM installations WHERE app_id<>$2 AND domain=$3 LIMIT 1`,[source.id,appId,to]);
  if(taken.length)throw new ConflictException('Il nuovo indirizzo è già usato da un’altra app');
  const shared=await query(`SELECT 1 FROM source_installation_bindings a JOIN source_installation_bindings b ON b.installation_id=a.installation_id AND b.source_id<>a.source_id
   JOIN installations i ON i.id=a.installation_id WHERE a.source_id=$1 AND i.domain=$2 LIMIT 1`,[source.id,from]);
  if(shared.length)throw new ConflictException('Un’installazione è collegata anche a un’altra sorgente');
  // Una pratica preparata contiene indirizzo e configurazione SSO: spostarla a metà la renderebbe incoerente.
  const open=await query(`SELECT 1 FROM onboarding_practices WHERE source_id=$1 AND (state IN ('approved','migrating','failed')
   OR (state='pending' AND (configuration_cipher IS NOT NULL OR position($2 in COALESCE(plan::text,''))>0))) LIMIT 1`,[source.id,from]);
  if(open.length)throw new ConflictException('C’è una pratica di attivazione in corso per questa app: concludila o rifiutala, poi cambia indirizzo');
 }

 private async verifyCatalog(url:string,appId:string){
  let document:unknown;
  try{document=await this.reader.read(url);}catch(e){throw new BadRequestException('Il nuovo indirizzo non risponde con la matrice dell’app ('+(e instanceof Error?e.message:'errore')+')');}
  const matrix=functionMatrixSchema.safeParse(document);
  if(!matrix.success||matrix.data.appId!==appId)throw new BadRequestException('Al nuovo indirizzo risponde un’altra app');
 }

 private async persist(id:string,from:string,to:string,appId:string,actor:string){
  await this.db.transaction(async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',['onboarding-source:'+id]);
   const source=(await tx.query('SELECT * FROM connect_sources WHERE id=$1 FOR UPDATE',[id])).rows[0] as any;
   if(!source?.origins.includes(from))throw new ConflictException('Indirizzo già cambiato da un’altra operazione');
   await this.assertFree(async(sql,params)=>(await tx.query(sql,params)).rows,source,appId,from,to);
   const move=(v:string)=>moveUrl(v,from,to),list=(v:string[])=>JSON.stringify(unique((v||[]).map(move)));
   const config=source.configuration_cipher?JSON.parse(unseal(source.configuration_cipher)):null;
   await tx.query(`UPDATE connect_sources SET origins=$2,verified_origins=$3,oidc_callbacks=$4,catalog_url=$5,billing_webhook_url=$6,configuration_cipher=$7 WHERE id=$1`,
    [id,list(source.origins),list(source.verified_origins),list(source.oidc_callbacks),source.catalog_url&&move(source.catalog_url),source.billing_webhook_url&&move(source.billing_webhook_url),
     config?seal(JSON.stringify({...config,redirectUri:move(config.redirectUri)})):source.configuration_cipher]);
   if(source.presenter_id){
    const presenter=(await tx.query('SELECT verified_origins FROM onboarding_presenters WHERE id=$1 FOR UPDATE',[source.presenter_id])).rows[0] as any;
    if(presenter)await tx.query('UPDATE onboarding_presenters SET verified_origins=$2 WHERE id=$1',[source.presenter_id,list(presenter.verified_origins)]);
   }
   const sites=(await tx.query('SELECT i.id,i.fallback_url FROM installations i JOIN source_installation_bindings b ON b.installation_id=i.id WHERE b.source_id=$1 AND i.domain=$2 FOR UPDATE OF i',[id,from])).rows as any[];
   for(const site of sites){
    await tx.query('UPDATE installations SET domain=$2,fallback_url=$3 WHERE id=$1',[site.id,to,move(site.fallback_url)]);
    for(const hook of (await tx.query('SELECT id,url FROM webhook_endpoints WHERE installation_id=$1',[site.id])).rows as any[])
     if(originOf(hook.url)===from)await tx.query('UPDATE webhook_endpoints SET url=$2 WHERE id=$1',[hook.id,move(hook.url)]);
   }
   const app=(await tx.query('SELECT catalog_url FROM applications WHERE id=$1 FOR UPDATE',[appId])).rows[0] as any;
   if(app?.catalog_url&&originOf(app.catalog_url)===from)await tx.query('UPDATE applications SET catalog_url=$2,catalog_source_version=null,catalog_source_hash=null,catalog_checked_at=null,catalog_sync_error=null WHERE id=$1',[appId,move(app.catalog_url)]);
   await audit(tx,actor,'onboarding.source.address',id,{appId,from,to,installations:sites.map(s=>s.id)});
  });
 }

 private async client(clientId:string):Promise<Client>{
  const [found]=(await this.identities.request('/clients?clientId='+encodeURIComponent(clientId))).body as Client[];
  if(!found)throw new ServiceUnavailableException('Client SSO dell’app non trovato');
  return found;
 }
 private save(client:Client){return this.identities.request('/clients/'+encodeURIComponent(client.id),'PUT',client);}
 private moved(client:Client,from:string,to:string,keepOld:boolean):Partial<Client>{
  const list=(values:string[])=>unique([...(keepOld?values:[]),...values.map(v=>moveUrl(v,from,to))]);
  const logout=client.attributes?.[LOGOUT];
  const single=(v?:string)=>v&&!keepOld?moveUrl(v,from,to):v;
  return {redirectUris:list(client.redirectUris||[]),webOrigins:list(client.webOrigins||[]),
   ...(client.rootUrl?{rootUrl:single(client.rootUrl)}:{}),...(client.baseUrl?{baseUrl:single(client.baseUrl)}:{}),...(client.adminUrl?{adminUrl:single(client.adminUrl)}:{}),
   ...(logout?{attributes:{...client.attributes,[LOGOUT]:list(logout.split('##')).join('##')}}:{})};
 }
}
