import {Body,Controller,Delete,Get,Param,Post,Query,Req} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {Admin,type RequestContext} from '../auth.js';
import {ApiInput} from '../openapi.js';
import {parse,uuid} from '../validation.js';
import {N8nConnectionService,createConnectionSchema,rotateConnectionSchema} from './connection.service.js';
import {N8nEndpoint,n8nContext} from './connection.guard.js';

/**
 * Gestione delle Connessioni n8n (pagina admin «Integrazioni → n8n»). L'autore è chi chiama e deve avere i diritti reali
 * sull'installazione: l'essere admin tecnico non basta (nessun bypass). Il segreto esce solo da create e rotate, una volta.
 */
@Controller('v1/admin/n8n-connections') @ApiTags('n8n') @ApiBearerAuth() @Admin()
export class N8nConnectionAdminController {
 constructor(private readonly service:N8nConnectionService){}
 @Post() @ApiInput(createConnectionSchema) create(@Req() r:RequestContext,@Body() b:unknown){return this.service.create(r.principal.subject!,parse(createConnectionSchema,b));}
 /** Cosa il server permette: la pagina non offre la lettura se è spenta. */
 @Get('settings') settings(){return {readEnabled:process.env.N8N_READ_ENABLED==='true'};}
 @Get() list(@Query('installationId') installationId?:string){return this.service.list(installationId?parse(uuid,installationId):undefined);}
 @Post(':id/rotate') @ApiInput(rotateConnectionSchema) rotate(@Param('id') id:string,@Req() r:RequestContext,@Body() b:unknown){return this.service.rotate(parse(uuid,id),r.principal.subject!,parse(rotateConnectionSchema,b??{}).expiresInDays);}
 @Delete(':id') revoke(@Param('id') id:string,@Req() r:RequestContext){return this.service.revoke(parse(uuid,id),r.principal.subject!);}
}

/** `GET /v1/n8n/me`: il pulsante «Test» della credenziale in n8n. */
@Controller('v1/n8n') @ApiTags('n8n')
export class N8nMeController {
 constructor(private readonly service:N8nConnectionService){}
 @Get('me') @N8nEndpoint() me(@Req() r:any){n8nContext(r);return this.service.me(r.n8nConnection);}
}
