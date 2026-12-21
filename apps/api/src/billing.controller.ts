import {Controller,Get,Put,Post,Param,Body,Req,Query,Headers,HttpCode} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {Admin,Public,RequestContext} from './auth.js';
import {parse,key} from './validation.js';
import {ApiInput} from './openapi.js';
import {BillingCatalogService} from './billing-catalog.service.js';
import {BillingService,checkoutSchema,confirmSchema,webhookEndpointSchema,changeSchema,portalSchema,pauseSchema} from './billing.service.js';

const settingsSchema=z.object({enabled:z.boolean()}).strict();

/** Admin del gateway pagamenti (docs/PAGAMENTI.md § 3): stato, vendita online, pubblicazione su Stripe. */
@Controller('v1/applications/:id/billing') @ApiTags('Pagamenti') @ApiBearerAuth()
export class BillingAdminController {
 constructor(private readonly billing:BillingCatalogService,private readonly payments:BillingService){}
 @Get() @Admin() status(@Param('id') id:string){parse(key,id);return this.billing.status(id);}
 @Put('settings') @Admin() @ApiInput(settingsSchema) settings(@Param('id') id:string,@Body() body:unknown,@Req() req:RequestContext){parse(key,id);return this.billing.setEnabled(id,parse(settingsSchema,body).enabled,req.principal.subject!);}
 @Post('publish') @Admin() publish(@Param('id') id:string,@Req() req:RequestContext){parse(key,id);return this.billing.publish(id,req.principal.subject!);}
 @Get('subscriptions') @Admin() subscriptions(@Param('id') id:string){parse(key,id);return this.payments.list(id);}
 /** Rilegge da Stripe un abbonamento e riprova l'attivazione, dopo che un amministratore ha sistemato la pratica. */
 @Post('subscriptions/:subscriptionId/sync') @Admin() async resync(@Param('id') id:string,@Param('subscriptionId') sid:string){
  parse(key,id);const s=await this.payments.byId(id,sid);return this.payments.sync(s.stripe_subscription_id,'updated').then(r=>r&&{...this.payments.view(r),activationState:r.activation_state,activationError:r.activation_error});
 }
}

/** Chiamate del backend del prodotto (§ 4) e webhook di Stripe (§ 5). Autenticazione dentro il servizio. */
@Controller('v1/billing') @ApiTags('Pagamenti')
export class BillingController {
 constructor(private readonly payments:BillingService){}
 @Public() @Post('checkout') @ApiInput(checkoutSchema as any) checkout(@Req() req:any,@Body() body:unknown,@Headers('idempotency-key') idem?:string){return this.payments.checkout(req,body,idem);}
 @Public() @Post('checkout/confirm') @HttpCode(200) @ApiInput(confirmSchema) confirm(@Req() req:any,@Body() body:unknown){return this.payments.confirm(req,body);}
 @Public() @Post('change') @HttpCode(200) @ApiInput(changeSchema) change(@Req() req:any,@Body() body:unknown,@Headers('idempotency-key') idem?:string){return this.payments.change(req,body,idem);}
 @Public() @Post('pause') @HttpCode(200) @ApiInput(pauseSchema) pause(@Req() req:any,@Body() body:unknown,@Headers('idempotency-key') idem?:string){return this.payments.pause(req,body,idem);}
 @Public() @Post('resume') @HttpCode(200) @ApiInput(pauseSchema) resume(@Req() req:any,@Body() body:unknown,@Headers('idempotency-key') idem?:string){return this.payments.resume(req,body,idem);}
 @Public() @Post('portal') @HttpCode(200) @ApiInput(portalSchema) portal(@Req() req:any,@Body() body:unknown){return this.payments.portal(req,body);}
 @Public() @Get('subscription') subscription(@Req() req:any,@Query('localTenantId') localTenantId:string){return this.payments.subscription(req,localTenantId);}
 @Public() @Put('webhook') @ApiInput(webhookEndpointSchema) webhook(@Req() req:any,@Body() body:unknown){return this.payments.registerWebhook(req,body);}
 @Public() @Post('stripe/webhook') @HttpCode(200) stripe(@Req() req:any,@Headers('stripe-signature') signature:string){return this.payments.webhook(req.body,signature);}
}
