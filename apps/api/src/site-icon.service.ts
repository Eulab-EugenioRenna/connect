import {Injectable} from '@nestjs/common';
import {lookup} from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import {isPublicCatalogAddress} from './catalog-reader.js';

/**
 * Icona vera di un'app (favicon o icona iOS) per le card del profilo. Letta dal sito pubblico dell'installazione,
 * solo HTTPS verso indirizzi pubblici, piccola, tenuta in memoria come data URL e riletta ogni settimana
 * (dopo un riavvio si rilegge alla prima visita). Mai bloccante:
 * finché non c'è, la card mostra le iniziali.
 */
const MAX_PAGE=512*1024,MAX_ICON=256*1024,TTL_MS=7*24*3600*1000,RETRY_MS=6*3600*1000;
type Got={status:number;type:string;body:Buffer;location?:string};

export function iconCandidates(html:string,base:string){
 const links=[...html.matchAll(/<link\b[^>]*>/gi)].map(m=>m[0]);
 const attr=(tag:string,name:string)=>tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`,'i'))?.slice(2).find(Boolean)||'';
 const scored=links.map(tag=>{
  const rel=attr(tag,'rel').toLowerCase(),href=attr(tag,'href'),sizes=attr(tag,'sizes'),type=attr(tag,'type');
  if(!href||!/(^|\s)(icon|apple-touch-icon|apple-touch-icon-precomposed)(\s|$)/.test(rel))return null;
  const size=Number(sizes.split(/[x\s]/i)[0])||0;
  // Preferenze: icona grande (iOS o PNG ≥ 96), poi SVG, poi le altre.
  const score=rel.includes('apple-touch-icon')?300:/svg/.test(type)||/\.svg(\?|$)/i.test(href)?250:size>=96?200+size/100:100+size/100;
  try{return {url:new URL(href,base).href,score};}catch{return null;}
 }).filter(Boolean) as {url:string;score:number}[];
 return [...scored.sort((a,b)=>b.score-a.score).map(s=>s.url),new URL('/favicon.ico',base).href];
}

@Injectable()
export class SiteIconService {
 private readonly running=new Map<string,Promise<void>>();
 private readonly cache=new Map<string,{dataUrl:string|null;at:number}>();

 /** Data URL delle icone già note per queste origini; per quelle mancanti o vecchie parte una lettura in sottofondo. */
 icons(origins:string[]){
  const out=new Map<string,string>();
  for(const origin of new Set(origins.filter(Boolean))){
   const r=this.cache.get(origin),age=r?Date.now()-r.at:Infinity;
   if(!r||age>(r.dataUrl?TTL_MS:RETRY_MS))void this.refresh(origin);
   if(r?.dataUrl)out.set(origin,r.dataUrl);
  }
  return out;
 }

 refresh(origin:string){
  if(this.running.has(origin))return this.running.get(origin)!;
  if(this.cache.size>500)this.cache.clear();
  const task=this.fetchIcon(origin).then(dataUrl=>{this.cache.set(origin,{dataUrl,at:Date.now()});},()=>{this.cache.set(origin,{dataUrl:this.cache.get(origin)?.dataUrl??null,at:Date.now()});})
   .finally(()=>this.running.delete(origin));
  this.running.set(origin,task);return task;
 }

 private async fetchIcon(origin:string){
  const page=await this.get(origin+'/',MAX_PAGE).catch(()=>null);
  const html=page&&page.status===200&&/html/i.test(page.type)?page.body.toString('utf8'):'';
  for(const candidate of iconCandidates(html,page?.location||origin+'/').slice(0,4)){
   const icon=await this.get(candidate,MAX_ICON).catch(()=>null);
   const type=(icon?.type||'').split(';')[0].trim().toLowerCase();
   if(icon&&icon.status===200&&icon.body.length>0&&/^image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|jpeg|webp|gif)$/.test(type)){
    // SVG con script non si mostra: si scarta.
    if(type==='image/svg+xml'&&/<script|on\w+\s*=|javascript:/i.test(icon.body.toString('utf8')))continue;
    return `data:${type};base64,${icon.body.toString('base64')}`;
   }
  }
  throw new Error('Nessuna icona trovata');
 }

 /** GET HTTPS con al massimo 3 redirect, ognuno ricontrollato verso un indirizzo pubblico. */
 private async get(value:string,limit:number,hops=0):Promise<Got>{
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||(url.port&&url.port!=='443'))throw new Error('Solo HTTPS pubblico');
  const addresses=(await lookup(url.hostname,{all:true})).filter(a=>net.isIP(a.address)===4);
  if(!addresses.length||addresses.some(a=>!isPublicCatalogAddress(a.address)))throw new Error('Indirizzo non pubblico');
  const address=addresses[0].address;
  const got=await new Promise<Got>((resolve,reject)=>{
   const req=https.request(url,{method:'GET',timeout:5000,family:4,lookup:(_h,_o,cb)=>cb(null,address,4),headers:{Accept:'text/html,image/*;q=0.9,*/*;q=0.5','User-Agent':'EULAB-Connect-Icon/1'}},res=>{
    const status=res.statusCode||0;
    if(status>=300&&status<400&&res.headers.location){res.resume();resolve({status,type:'',body:Buffer.alloc(0),location:new URL(res.headers.location,url).href});return;}
    const chunks:Buffer[]=[];let size=0;
    res.on('data',(c:Buffer)=>{size+=c.length;if(size>limit){req.destroy(new Error('Troppo grande'));return;}chunks.push(c);});
    res.on('end',()=>resolve({status,type:String(res.headers['content-type']||''),body:Buffer.concat(chunks),location:url.href}));res.on('error',reject);
   });
   req.on('timeout',()=>req.destroy(new Error('Timeout')));req.on('error',reject);req.end();
  });
  if(got.status>=300&&got.status<400&&got.location){if(hops>=3)throw new Error('Troppi redirect');return this.get(got.location,limit,hops+1);}
  return got;
 }
}
