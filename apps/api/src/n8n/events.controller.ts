import {Body,Controller,Delete,Get,Header,HttpCode,Inject,Param,Post,Query,Req} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {ApiTags} from '@nestjs/swagger';
import {Database} from '../database.js';
import {N8nEndpoint,n8nContext} from './connection.guard.js';
import {N8nConnectionService} from './connection.service.js';
import {N8nEventsService} from './events.service.js';

@Controller('v1/n8n') @ApiTags('n8n')
export class N8nEventsController {
 constructor(@Inject(ModuleRef) private readonly ref:ModuleRef){}
 private get service(){return new N8nEventsService(this.ref.get(Database,{strict:false}),actor=>this.ref.get(N8nConnectionService,{strict:false}).connectAdmin(actor));}

 @Post('subscriptions') @N8nEndpoint('n8n.events') @Header('Cache-Control','no-store')
 subscribe(@Req() req:any,@Body() body:unknown){return this.service.subscribe(n8nContext(req),body);}

 @Get('subscriptions/:id') @N8nEndpoint('n8n.events') @Header('Cache-Control','no-store')
 subscription(@Req() req:any,@Param('id') id:string){return this.service.subscription(n8nContext(req),id);}

 @Delete('subscriptions/:id') @N8nEndpoint('n8n.events') @HttpCode(204)
 unsubscribe(@Req() req:any,@Param('id') id:string){return this.service.unsubscribe(n8nContext(req),id);}

 @Get('events') @N8nEndpoint('n8n.events') @Header('Cache-Control','no-store')
 events(@Req() req:any,@Query() query:unknown){return this.service.events(n8nContext(req),query);}
}
