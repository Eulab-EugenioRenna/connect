import {Body,Controller,Get,Headers,HttpCode,Param,Post,Query,Req} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {ApiInput} from '../openapi.js';
import {idempotencyKeySchema} from '../automation-contract.js';
import {key,parse,uuid,whatsappRecipient} from '../validation.js';
import {N8nEndpoint,n8nContext} from './connection.guard.js';
import {N8nActionsService} from './actions.service.js';

const verifySchema=z.object({function:key}).strict();
const recipientsSchema=z.object({q:z.string().trim().max(100).optional()}).strict();
const sendSchema=z.object({
 sessionId:uuid.optional(),
 chatId:z.string().max(100).transform((value,ctx)=>{try{return whatsappRecipient(value);}catch(error){ctx.addIssue({code:'custom',message:(error as Error).message});return z.NEVER;}}),
 text:z.string().min(1).max(16000)
}).strict();

@Controller('v1/n8n') @ApiTags('n8n')
export class N8nActionsController {
 private readonly actions:N8nActionsService;
 constructor(ref:ModuleRef){this.actions=new N8nActionsService(ref);}

 @Get('sessions') @N8nEndpoint('n8n.verify') sessions(@Req() req:{n8n?:unknown}){
  return this.actions.sessions(n8nContext(req));
 }
 /** Groups and contacts the number already knows: names and IDs only, never messages. */
 @Get('recipients') @N8nEndpoint('n8n.send') recipients(@Req() req:{n8n?:unknown},@Query() query:unknown){
  return this.actions.recipients(n8nContext(req),parse(recipientsSchema,query).q||null);
 }
 @Post('messages') @N8nEndpoint('n8n.send') @ApiInput(sendSchema)
 send(@Req() req:{n8n?:unknown;n8nConnection?:unknown},@Body() body:unknown,@Headers('idempotency-key') idempotencyKey:unknown){
  const {chatId,sessionId,text}=parse(sendSchema,body);
  return this.actions.send(n8nContext(req),req.n8nConnection,parse(idempotencyKeySchema,idempotencyKey),{sessionId,payload:{kind:'text',to:chatId,text}});
 }
 @Get('messages/by-key/:key') @N8nEndpoint('n8n.send')
 message(@Req() req:{n8n?:unknown},@Param('key') commandKey:unknown){
  return this.actions.message(n8nContext(req),parse(idempotencyKeySchema,commandKey));
 }
 @Post('messages/by-key/:key/withdraw') @HttpCode(200) @N8nEndpoint('n8n.send')
 withdraw(@Req() req:{n8n?:unknown;n8nConnection?:unknown},@Param('key') commandKey:unknown){
  return this.actions.withdraw(n8nContext(req),req.n8nConnection,parse(idempotencyKeySchema,commandKey));
 }
 @Post('verify') @HttpCode(200) @N8nEndpoint('n8n.verify') @ApiInput(verifySchema)
 verify(@Req() req:{n8nConnection?:unknown},@Body() body:unknown){
  return this.actions.verify(req.n8nConnection,parse(verifySchema,body).function);
 }
}
