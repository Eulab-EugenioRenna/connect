import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Admin, RequestContext } from '../auth.js';
import { ApiInput } from '../openapi.js';
import { InboundVerificationService, createSchema, resultSchema, settingsSchema } from './service.js';

/** Solo dal backend dell'app (credenziali dell'installazione), mai dal browser. */
function installationOf(req: RequestContext) {
  const p = req.principal;
  if (!p.server || !p.installationId || req.headers.origin) throw new ForbiddenException('Richiesta del backend dell’app necessaria');
  return p.installationId;
}

@Controller('v1/inbound-verification') @ApiTags('Verifica in entrata da WhatsApp')
export class InboundVerificationController {
  constructor(private readonly service: InboundVerificationService) {}
  @Post() @HttpCode(200) @ApiInput(createSchema)
  create(@Body() body: unknown, @Req() req: RequestContext) { return this.service.create(installationOf(req), body); }
  /** Il codice viaggia nel corpo, non nell'indirizzo: non finisce nei log del proxy. */
  @Post('result') @HttpCode(200) @ApiInput(resultSchema)
  result(@Body() body: unknown, @Req() req: RequestContext) { return this.service.result(installationOf(req), body); }
}

@Controller('v1/installations') @ApiTags('Verifica in entrata da WhatsApp (amministrazione)') @ApiBearerAuth() @Admin()
export class InboundVerificationAdminController {
  constructor(private readonly service: InboundVerificationService) {}
  @Get(':id/inbound-verification') settings(@Param('id') id: string) { return this.service.settings(id); }
  @Put(':id/inbound-verification') @ApiInput(settingsSchema)
  save(@Param('id') id: string, @Body() body: unknown, @Req() req: RequestContext) { return this.service.saveSettings(id, body, req.principal.subject!); }
}
