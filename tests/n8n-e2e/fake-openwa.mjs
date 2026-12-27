// Provider WhatsApp simulato. L'adattatore vero (verifica dell'invio, ack, fila per numero) resta in uso:
// si sostituisce solo ciò che caricherebbe OpenWAUnlocked. Comandi della prova sulla porta 4000.
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {OpenWaAdapter as RealAdapter} from '../../dist/server/apps/runner/src/openwa.js';
import {SELF_NUMBER} from './shared.mjs';
export * from '../../dist/server/apps/runner/src/openwa.js';

const listeners={message:[],ack:[]},calls=[];
let held=false,release=[],sequence=0;
const self=SELF_NUMBER+'@c.us';

class Client{
 async start(){} async stop(){}
 async onAnyMessage(fn){listeners.message.push(fn);} async onAck(fn){listeners.ack.push(fn);}
 async onInteractiveResponse(){} async onIncomingCall(){} async onCallState(){} async onStateChanged(){}
 async getHostNumber(){return SELF_NUMBER;}
 async evaluate(){return [];}
 async getAllMessages(){return [];}
 async getMessageById(){return null;}
 async checkNumberStatus(){return {status:200,numberExists:true};}
 async sendText(to,text){
  // Da qui in poi il messaggio conta come spedito: è ciò che la prova conta.
  const id=`true_${to}_SIM${++sequence}`;
  calls.push({id,to,text,at:new Date().toISOString()});
  if(held)await new Promise(resolve=>release.push(resolve));
  const message={id,chatId:to,to,from:self,fromMe:true,type:'chat',body:text,ack:1,t:Math.floor(Date.now()/1000)};
  setImmediate(()=>{for(const fn of listeners.message)fn(message);});
  return id;
 }
}
export class OpenWaAdapter extends RealAdapter{
 async loadProvider(){return [
  {createClient:async()=>({events:new EventEmitter(),getTransport:()=>null})},
  {Client},{PuppeteerDriver:class{launch(){}}},{default:{toDataURL:async()=>'data:image/png;base64,'}}
 ];}
}

http.createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 const body=raw?JSON.parse(raw):{};
 if(req.url==='/inbound'){
  const chatId=body.chatId,id=`false_${chatId}_IN${++sequence}`;
  const message={id,chatId,from:chatId,to:self,fromMe:false,type:'chat',body:body.text,t:Math.floor(Date.now()/1000),sender:{pushname:'Persona di prova'}};
  for(const fn of listeners.message)fn(message);
  return res.end(JSON.stringify({id}));
 }
 if(req.url==='/ack'){for(const fn of listeners.ack)fn({id:body.id,ack:body.ack,fromMe:true,to:body.to});return res.end('{}');}
 if(req.url==='/hold'){held=body.on;if(!held){for(const go of release)go();release=[];}return res.end('{}');}
 res.end(JSON.stringify({connected:listeners.message.length>0,calls}));
}).listen(4000);
