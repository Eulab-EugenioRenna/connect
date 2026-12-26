import {applyDecorators,CanActivate,ExecutionContext,ForbiddenException,Injectable,SetMetadata,UnauthorizedException,UseGuards} from '@nestjs/common';
import {Reflector} from '@nestjs/core';
import {Public} from '../auth.js';
import {N8N_SCOPE_FUNCTIONS,N8nConnectionService,type N8nContext,type N8nScope} from './connection.service.js';

const SCOPE_KEY='n8nScope';
/**
 * Endpoint dell'integrazione n8n. Salta la guardia SSO globale (qui non c'è un token utente) e applica `N8nConnectionGuard`:
 * credenziale `Authorization: Bearer <segreto>` + `x-n8n-connection: <id>`, solo da server, diritti dell'autore ricontrollati a ogni chiamata.
 * `scope` = l'ambito richiesto dall'endpoint; senza scope (es. `GET /v1/n8n/me`) si controlla solo la credenziale.
 */
export function N8nEndpoint(scope?:N8nScope){return applyDecorators(Public(),UseGuards(N8nConnectionGuard),SetMetadata(SCOPE_KEY,scope??null));}
/** Per i controller dei figli: il contesto della connessione già verificata dalla guardia. */
export function n8nContext(req:any):N8nContext{if(!req.n8n)throw new UnauthorizedException('n8n_credential_invalid');return req.n8n;}

@Injectable()
export class N8nConnectionGuard implements CanActivate {
 constructor(private readonly connections:N8nConnectionService,private readonly reflector:Reflector){}
 async canActivate(ctx:ExecutionContext){
  const req=ctx.switchToHttp().getRequest();
  // Solo da server: un browser non deve mai poter usare (né ricevere) questa credenziale.
  if(req.headers.origin||req.headers['sec-fetch-site'])throw new ForbiddenException('server_authorization_required');
  const scope=this.reflector.getAllAndOverride<N8nScope|null>(SCOPE_KEY,[ctx.getHandler(),ctx.getClass()])??null;
  const presented=String(req.headers.authorization||'').match(/^Bearer (.+)$/)?.[1];
  const connection=await this.connections.authenticate(req.headers['x-n8n-connection'],presented);
  const request={method:String(req.method),route:String(req.route?.path||req.path||'').slice(0,200)};
  const deny=async(reason:string):Promise<never>=>{await this.connections.recordUse(connection,scope,request,{allowed:false,reason});throw new ForbiddenException(reason);};
  const lifecycle=this.connections.lifecycle(connection);if(lifecycle)return deny(lifecycle);
  if(scope){
   if(!connection.scopes.includes(scope))return deny('scope_not_granted');
   if(scope==='n8n.read'&&process.env.N8N_READ_ENABLED!=='true')return deny('scope_inactive');
   const rights=await this.connections.evaluate(connection,N8N_SCOPE_FUNCTIONS[scope]);if(!rights.allowed)return deny(rights.reason);
  }
  await this.connections.recordUse(connection,scope,request,{allowed:true,reason:'granted'});
  req.n8n={connectionId:connection.id,installationId:connection.installation_id,appId:connection.app_id,archiveId:connection.archive_id,actor:connection.actor,scope,scopes:connection.scopes} satisfies N8nContext;
  req.n8nConnection=connection;
  return true;
 }
}
