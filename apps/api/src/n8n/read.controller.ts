import {Controller,Get,Header,Inject,Param,Query,Req} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {ApiTags} from '@nestjs/swagger';
import {Database} from '../database.js';
import {N8nEndpoint,n8nContext} from './connection.guard.js';
import {N8nReadService} from './read.service.js';

/** La guardia ricontrolla `whatsapp.read` dell'autore a ogni chiamata e risponde solo con `N8N_READ_ENABLED=true`. */
@Controller('v1/n8n') @ApiTags('n8n')
export class N8nReadController {
 constructor(@Inject(ModuleRef) private readonly ref:ModuleRef){}
 private get service(){return new N8nReadService(this.ref.get(Database,{strict:false}));}

 @Get('archives/:id/conversations') @N8nEndpoint('n8n.read') @Header('Cache-Control','no-store')
 conversations(@Req() req:any,@Param('id') id:string,@Query() query:unknown){return this.service.conversations(n8nContext(req),id,query);}

 @Get('archives/:id/messages') @N8nEndpoint('n8n.read') @Header('Cache-Control','no-store')
 messages(@Req() req:any,@Param('id') id:string,@Query() query:unknown){return this.service.messages(n8nContext(req),id,query);}
}
