import {Body,ConflictException,Controller,Delete,ForbiddenException,Get,HttpCode,NotFoundException,Param,Post,Req} from '@nestjs/common';
import {ApiBearerAuth,ApiTags} from '@nestjs/swagger';
import {z} from 'zod';
import {RequestContext} from './auth.js';
import {Database,audit} from './database.js';
import {MeController} from './me.controller.js';
import {parse,uuid} from './validation.js';
import {WhatsAppService} from './whatsapp.service.js';

const phone=z.string().trim().regex(/^\+?[\d\s().-]{8,24}$/).refine(v=>{const d=v.replace(/\D/g,'');return d.length>=8&&d.length<=15&&!d.startsWith('0');},'Numero in formato internazionale');
const connectSchema=z.object({installationIds:z.array(uuid).min(1).max(50),phone:phone.optional()}).strict();

/**
 * I WhatsApp della persona, da «Il mio profilo». Le connessioni sono dell'account: una persona può collegare più numeri
 * (per esempio uno per attività) e ogni app ne usa al massimo uno, scelto qui o dall'app stessa.
 * Le app usano il numero con i loro permessi, webhook e automazioni.
 */
@Controller('v1/me/whatsapp') @ApiTags('Profilo personale') @ApiBearerAuth()
export class MeWhatsAppController {
 constructor(private readonly db:Database,private readonly wa:WhatsAppService,private readonly me:MeController){}

 private subject(req:RequestContext){const p=req.principal;if(!p.subject||p.server||p.installationId)throw new ForbiddenException('Identità personale richiesta');if(p.open)throw new ForbiddenException('WhatsApp personale non disponibile per l’accesso con il telefono');return p.subject;}
 /** Le app che la persona può aprire: solo a queste può dare i suoi numeri. */
 private async apps(subject:string){return this.me.portalApplications(subject);}
 private async canOpen(subject:string,installationId:string){parse(uuid,installationId);if(!(await this.apps(subject)).some(a=>a.installationId===installationId))throw new ForbiddenException('App non disponibile per il tuo account');}
 private async own(subject:string,sessionId:string){parse(uuid,sessionId);const s=(await this.wa.personal(subject)).find((x:any)=>x.id===sessionId);if(!s)throw new NotFoundException('Numero non trovato tra i tuoi');return s;}
 /** Per le chiamate di prima (un numero solo): il numero, se è uno. */
 private async only(subject:string){const all=await this.wa.personal(subject);if(!all.length)throw new NotFoundException('Nessun WhatsApp collegato');if(all.length>1)throw new ConflictException('Hai più numeri: indica quale');return all[0];}
 private view(s:any){return {id:s.id,number:s.number?String(s.number).replace(/@c\.us$/,''):null,state:s.state,method:s.link_phone?'phone':'qr',
   qr:s.state==='pairing'&&!s.link_phone?s.qr:null,linkCode:s.state==='pairing'?s.link_code??null:null,createdAt:s.created_at,apps:s.apps||[]};}

 @Get() async get(@Req() req:RequestContext){
  const subject=this.subject(req),[apps,mine]=await Promise.all([this.apps(subject),this.wa.personal(subject)]);
  const usedBy=new Map<string,string>();for(const s of mine)for(const a of s.apps||[])usedBy.set(a,s.id);
  // App che stanno su un numero non della persona: attivo (resta lì) o interrotto (si può sostituire con uno dei suoi).
  const others=new Map<string,string>((await this.db.query(`SELECT DISTINCT ON (x.inst) x.inst,x.state FROM (
     SELECT s.installation_id AS inst,s.state,s.owner_subject FROM wa_sessions s WHERE s.closed_at IS NULL AND s.owner_subject IS NULL
     UNION ALL SELECT a.installation_id,s.state,s.owner_subject FROM wa_session_apps a JOIN wa_sessions s ON s.id=a.session_id WHERE s.closed_at IS NULL AND s.owner_subject<>$1) x
     ORDER BY x.inst,(x.state='connected') DESC`,[subject])).map((r:any)=>[r.inst,r.state]));
  const connections=mine.map((s:any)=>this.view(s));
  return {
   connections,
   connection:connections[0]||null, // per le pagine di prima, con un numero solo
   apps:apps.map(a=>{const other=!usedBy.has(a.installationId)?others.get(a.installationId):undefined;
    return {installationId:a.installationId,appName:a.appName,customerName:a.customerName,icon:a.icon,url:a.url,
     connectionId:usedBy.get(a.installationId)||null,using:usedBy.has(a.installationId),
     otherConnection:!!other&&!['failed','disconnected'].includes(other),otherInterrupted:!!other&&['failed','disconnected'].includes(other)};}),
  };
 }

 /** Collega un numero nuovo: le app scelte lo usano (se erano su un altro tuo numero, si spostano qui). */
 @Post() async connect(@Req() req:RequestContext,@Body() body:unknown){
  const subject=this.subject(req),input=parse(connectSchema,body??{});
  const mine=new Set((await this.apps(subject)).map(a=>a.installationId)),chosen=[...new Set(input.installationIds)];
  if(chosen.some(id=>!mine.has(id)))throw new ForbiddenException('App non disponibile per il tuo account');
  return this.wa.startPersonal(chosen,req.principal,input.phone?input.phone.replace(/\D/g,''):null);
 }

 /** L'app usa questo tuo numero (lasciando quello dove stava, se era un altro tuo o uno interrotto). */
 @Post(':sessionId/apps/:installationId') @HttpCode(200) async use(@Req() req:RequestContext,@Param('sessionId') sessionId:string,@Param('installationId') installationId:string){
  const subject=this.subject(req);await this.canOpen(subject,installationId);await this.own(subject,sessionId);
  return this.wa.assign(sessionId,installationId,subject);
 }
 @Delete(':sessionId/apps/:installationId') async stop(@Req() req:RequestContext,@Param('sessionId') sessionId:string,@Param('installationId') installationId:string){
  const subject=this.subject(req);parse(uuid,installationId);await this.own(subject,sessionId);
  return this.wa.unshare(sessionId,installationId,req.principal);
 }
 @Post(':sessionId/reconnect') @HttpCode(200) async reconnectOne(@Req() req:RequestContext,@Param('sessionId') sessionId:string){
  const subject=this.subject(req);await this.own(subject,sessionId);return this.reconnectSession(subject,sessionId);
 }
 @Post(':sessionId/disconnect') @HttpCode(200) async disconnectOne(@Req() req:RequestContext,@Param('sessionId') sessionId:string){
  const subject=this.subject(req);await this.own(subject,sessionId);
  // Il numero si scollega dal telefono per tutte le app che lo usano; i messaggi già ricevuti restano.
  return this.wa.close(sessionId,req.principal);
 }

 // Chiamate di prima, con un numero solo: restano valide.
 @Post('apps/:installationId') @HttpCode(200) async add(@Req() req:RequestContext,@Param('installationId') installationId:string){
  const subject=this.subject(req);await this.canOpen(subject,installationId);const s=await this.only(subject);
  return this.wa.assign(s.id,installationId,subject);
 }
 @Delete('apps/:installationId') async remove(@Req() req:RequestContext,@Param('installationId') installationId:string){
  const subject=this.subject(req);parse(uuid,installationId);
  const s=(await this.wa.personal(subject)).find((x:any)=>(x.apps||[]).includes(installationId));if(!s)throw new NotFoundException('Questa app non usa un tuo WhatsApp');
  return this.wa.unshare(s.id,installationId,req.principal);
 }
 @Post('reconnect') @HttpCode(200) async reconnect(@Req() req:RequestContext){const subject=this.subject(req);return this.reconnectSession(subject,(await this.only(subject)).id);}
 @Post('disconnect') @HttpCode(200) async disconnect(@Req() req:RequestContext){const subject=this.subject(req);return this.wa.close((await this.only(subject)).id,req.principal);}

 private reconnectSession(subject:string,id:string){
  return this.db.transaction(async tx=>{const r=await tx.query("UPDATE wa_sessions SET state='queued',qr=null,link_code=null WHERE id=$1 AND state='failed' AND closed_at IS NULL RETURNING id",[id]);
   if(!r.rowCount)throw new ConflictException('Si può ricollegare solo una connessione interrotta');await audit(tx,subject,'whatsapp.reconnect',id);return {id,state:'queued'};});
 }
}
