import {Controller,Get,Put,Post,Param,Body,Req} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {Admin,RequestContext} from './auth.js';
import {parse,key} from './validation.js';
import {ApiInput} from './openapi.js';
import {BillingCatalogService} from './billing-catalog.service.js';

const settingsSchema=z.object({enabled:z.boolean()}).strict();

/** Admin del gateway pagamenti (docs/PAGAMENTI.md § 3): stato, vendita online, pubblicazione su Stripe. */
@Controller('v1/applications/:id/billing') @ApiTags('Pagamenti') @ApiBearerAuth()
export class BillingAdminController {
 constructor(private readonly billing:BillingCatalogService){}
 @Get() @Admin() status(@Param('id') id:string){parse(key,id);return this.billing.status(id);}
 @Put('settings') @Admin() @ApiInput(settingsSchema) settings(@Param('id') id:string,@Body() body:unknown,@Req() req:RequestContext){parse(key,id);return this.billing.setEnabled(id,parse(settingsSchema,body).enabled,req.principal.subject!);}
 @Post('publish') @Admin() publish(@Param('id') id:string,@Req() req:RequestContext){parse(key,id);return this.billing.publish(id,req.principal.subject!);}
}
