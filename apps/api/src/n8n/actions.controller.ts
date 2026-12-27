import {Body,Controller,Get,HttpCode,NotImplementedException,Post,Req} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {ApiInput} from '../openapi.js';
import {key,parse} from '../validation.js';
import {N8nEndpoint,n8nContext} from './connection.guard.js';
import {N8nActionsService} from './actions.service.js';

const verifySchema=z.object({function:key}).strict();

@Controller('v1/n8n') @ApiTags('n8n')
export class N8nActionsController {
 private readonly actions:N8nActionsService;
 constructor(ref:ModuleRef){this.actions=new N8nActionsService(ref);}

 @Get('sessions') @N8nEndpoint('n8n.verify') sessions(@Req() req:{n8n?:unknown}){
  return this.actions.sessions(n8nContext(req));
 }
 @Post('messages') @N8nEndpoint('n8n.send') send(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Get('messages/by-key/:key') @N8nEndpoint('n8n.send') message(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Post('messages/by-key/:key/withdraw') @N8nEndpoint('n8n.send') withdraw(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Post('verify') @HttpCode(200) @N8nEndpoint('n8n.verify') @ApiInput(verifySchema)
 verify(@Req() req:{n8nConnection?:unknown},@Body() body:unknown){
  return this.actions.verify(req.n8nConnection,parse(verifySchema,body).function);
 }
}
