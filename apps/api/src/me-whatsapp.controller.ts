import {BadRequestException,Body,ConflictException,Controller,Delete,ForbiddenException,Get,HttpCode,NotFoundException,Param,Post,Req} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {RequestContext} from './auth.js';
import {Database,audit} from './database.js';
import {MeController} from './me.controller.js';
import {parse,uuid} from './validation.js';
import {WhatsAppService} from './whatsapp.service.js';

const phone=z.string().trim().regex(/^\+?[\d\s().-]{8,24}$/).refine(v=>{const d=v.replace(/\D/g,'');return d.length>=8&&d.length<=15&&!d.startsWith('0');},'Numero in formato internazionale');
const connectSchema=z.object({installationId:uuid,phone:phone.optional()}).strict();

/**
 * Il WhatsApp della persona, da «Il mio profilo». Una connessione sola per persona: nasce in un'app
 * (la sua «casa», dove restano archivio e bot) e la persona la dà alle altre app che può aprire.
 * Ogni app la usa con i suoi permessi, i suoi webhook e le sue automazioni.
 */
@Controller('v1/me/whatsapp') @ApiTags('Profilo personale') @ApiBearerAuth()
export class MeWhatsAppController {
 constructor(private readonly db:Database,private readonly wa:WhatsAppService,private readonly me:MeController){}

 private subject(req:RequestContext){const p=req.principal;if(!p.subject||p.server||p.installationId)throw new ForbiddenException('Identità personale richiesta');return p.subject;}
 /** Le app che la persona può aprire: solo a queste può dare il suo WhatsApp. */
 private async apps(subject:string){return this.me.portalApplications(subject);}
 private async mine(subject:string){
  const [s]=await this.db.query(`SELECT s.id,s.installation_id,s.number,s.state,s.link_phone,s.link_code,s.qr,s.created_at FROM wa_sessions s WHERE s.owner_subject=$1 AND s.closed_at IS NULL`,[subject]);
  return s||null;
 }

 @Get() async get(@Req() req:RequestContext){
  const subject=this.subject(req),[apps,s]=await Promise.all([this.apps(subject),this.mine(subject)]);
  const shared=s?new Set((await this.db.query('SELECT installation_id FROM wa_session_apps WHERE session_id=$1',[s.id])).map((r:any)=>r.installation_id)):new Set<string>();
  // App che hanno già un altro WhatsApp (per esempio il numero dell'attività): lì quello personale non si aggiunge.
  const busy=new Set((await this.db.query(`SELECT DISTINCT x.inst FROM (SELECT installation_id AS inst,id FROM wa_sessions WHERE closed_at IS NULL UNION ALL SELECT a.installation_id,a.session_id FROM wa_session_apps a JOIN wa_sessions s ON s.id=a.session_id WHERE s.closed_at IS NULL) x WHERE x.id IS DISTINCT FROM $1`,[s?.id||null])).map((r:any)=>r.inst));
  return {
   connection:s?{id:s.id,number:s.number?String(s.number).replace(/@c\.us$/,''):null,state:s.state,method:s.link_phone?'phone':'qr',
    qr:s.state==='pairing'&&!s.link_phone?s.qr:null,linkCode:s.state==='pairing'?s.link_code??null:null,homeInstallationId:s.installation_id,createdAt:s.created_at}:null,
   apps:apps.map(a=>({installationId:a.installationId,appName:a.appName,customerName:a.customerName,icon:a.icon,url:a.url,
    home:s?.installation_id===a.installationId,using:s?(s.installation_id===a.installationId||shared.has(a.installationId)):false,
    otherConnection:busy.has(a.installationId)&&!(s&&(s.installation_id===a.installationId||shared.has(a.installationId)))})),
  };
 }

 @Post() async connect(@Req() req:RequestContext,@Body() body:unknown){
  const subject=this.subject(req),input=parse(connectSchema,body??{});
  if(!(await this.apps(subject)).some(a=>a.installationId===input.installationId))throw new ForbiddenException('App non disponibile per il tuo account');
  if(await this.mine(subject))throw new ConflictException('Hai già un WhatsApp collegato: aggiungi l’app invece di collegarne un altro');
  return this.wa.start(input.installationId,req.principal,input.phone?input.phone.replace(/\D/g,''):null,true);
 }

 @Post('apps/:installationId') @HttpCode(200) async add(@Req() req:RequestContext,@Param('installationId') installationId:string){
  const subject=this.subject(req);parse(uuid,installationId);
  if(!(await this.apps(subject)).some(a=>a.installationId===installationId))throw new ForbiddenException('App non disponibile per il tuo account');
  const s=await this.mine(subject);if(!s)throw new NotFoundException('Collega prima il tuo WhatsApp');
  return this.db.transaction(async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(901272)');
   const other=(await tx.query('SELECT s.id FROM wa_sessions s WHERE s.closed_at IS NULL AND s.id<>$2 AND wa_serves(s.id,$1::uuid)',[installationId,s.id])).rows[0];
   if(other)throw new ConflictException('Questa app usa già un altro WhatsApp');
   if(s.installation_id!==installationId){
    await tx.query('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[s.id,installationId,subject]);
    await audit(tx,subject,'whatsapp.share',s.id,{installationId});
   }
   return {id:s.id,installationId,using:true};
  });
 }

 @Delete('apps/:installationId') async remove(@Req() req:RequestContext,@Param('installationId') installationId:string){
  const subject=this.subject(req);parse(uuid,installationId);
  const s=await this.mine(subject);if(!s)throw new NotFoundException('Nessun WhatsApp collegato');
  if(s.installation_id===installationId)throw new BadRequestException('È l’app dove è nato il collegamento: per toglierlo da qui scollega il WhatsApp');
  return this.wa.unshare(s.id,installationId,req.principal);
 }

 @Post('reconnect') @HttpCode(200) async reconnect(@Req() req:RequestContext){
  const subject=this.subject(req),s=await this.mine(subject);if(!s)throw new NotFoundException('Nessun WhatsApp collegato');
  return this.db.transaction(async tx=>{const r=await tx.query("UPDATE wa_sessions SET state='queued',qr=null,link_code=null WHERE id=$1 AND state='failed' AND closed_at IS NULL RETURNING id",[s.id]);
   if(!r.rowCount)throw new ConflictException('Si può ricollegare solo una connessione interrotta');await audit(tx,subject,'whatsapp.reconnect',s.id);return {id:s.id,state:'queued'};});
 }

 @Post('disconnect') @HttpCode(200) async disconnect(@Req() req:RequestContext){
  const subject=this.subject(req),s=await this.mine(subject);if(!s)throw new NotFoundException('Nessun WhatsApp collegato');
  // I messaggi restano nell'archivio dell'app dove è nato il collegamento, come oggi.
  return this.wa.disconnect(s.installation_id,s.id,req.principal);
 }
}
