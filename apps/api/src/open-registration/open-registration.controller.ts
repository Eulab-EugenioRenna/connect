import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Admin, Public, RequestContext } from '../auth.js';
import { ApiInput } from '../openapi.js';
import { clientIp } from './client-ip.js';
import { OpenRegistrationService, blockSchema, configSchema, grantSchema, linkSchema, logoutSchema, resumeSchema, startSchema, verifySchema } from './open-registration.service.js';

/** Endpoint pubblici (nome + telefono → codice → sessione). I limiti sono in `limits.ts`, via OpenRegistrationGuard. */
@Controller('v1/open-registration') @ApiTags('Registrazione aperta')
export class OpenRegistrationController {
  constructor(private readonly service: OpenRegistrationService) {}
  @Public() @Post('start') @HttpCode(200) @ApiInput(startSchema)
  start(@Body() body: unknown, @Req() req: any) { return this.service.start(body, { origin: req.headers?.origin, ip: clientIp(req) }); }
  @Public() @Post('verify') @HttpCode(200) @ApiInput(verifySchema)
  verify(@Body() body: unknown) { return this.service.verify(body); }
  @Public() @Post('resume') @HttpCode(200) @ApiInput(resumeSchema)
  resume(@Body() body: unknown) { return this.service.resume(body); }
  /** Solo dal backend dell'app (credenziali dell'installazione), mai dal browser. */
  @Post('link') @HttpCode(200) @ApiInput(linkSchema)
  link(@Body() body: unknown, @Req() req: RequestContext) {
    const p = req.principal;
    if (!p.server || !p.installationId || req.headers.origin) throw new ForbiddenException('Richiesta del backend dell’app necessaria');
    return this.service.link(p.installationId, body);
  }
  @Public() @Post('logout') @HttpCode(200) @ApiInput(logoutSchema)
  logout(@Body() body: unknown) { return this.service.logout(body); }
  /** «Cancella i miei dati»: identità, numero e dispositivi della persona che lo chiede. Non si torna indietro. */
  @Public() @Post('forget') @HttpCode(200) @ApiInput(logoutSchema)
  forget(@Body() body: unknown) { return this.service.forget(body); }
}

@Controller('v1/applications') @ApiTags('Registrazione aperta (amministrazione)') @ApiBearerAuth() @Admin()
export class OpenRegistrationAdminController {
  constructor(private readonly service: OpenRegistrationService) {}
  @Get(':id/open-registration') config(@Param('id') id: string) { return this.service.getConfig(id); }
  @Put(':id/open-registration') @ApiInput(configSchema) save(@Param('id') id: string, @Body() body: unknown, @Req() req: RequestContext) { return this.service.putConfig(id, body, req.principal.subject!); }
  @Get(':id/open-registration/people') people(@Param('id') id: string, @Query() query: any, @Req() req: RequestContext) { return this.service.people(id, query ?? {}, req.principal.subject!); }
  @Put(':id/open-registration/people/:subject') @ApiInput(blockSchema) block(@Param('id') id: string, @Param('subject') subject: string, @Body() body: unknown, @Req() req: RequestContext) { return this.service.setBlocked(id, subject, body, req.principal.subject!); }
  /** Funzioni non apribili a una sola persona: le dà e le toglie solo l'admin. */
  @Get(':id/open-registration/people/:subject/functions') functions(@Param('id') id: string, @Param('subject') subject: string) { return this.service.personFunctions(id, subject); }
  @Put(':id/open-registration/people/:subject/functions') @ApiInput(grantSchema) grant(@Param('id') id: string, @Param('subject') subject: string, @Body() body: unknown, @Req() req: RequestContext) { return this.service.setPersonFunctions(id, subject, body, req.principal.subject!); }
  @Delete(':id/open-registration/people/:subject') remove(@Param('id') id: string, @Param('subject') subject: string, @Req() req: RequestContext) { return this.service.remove(id, subject, req.principal.subject!); }
}
