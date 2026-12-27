// Fa da HTTPS davanti a n8n e a Connect. Registra metodo, percorso ed esito (mai corpi o segreti) e,
// su richiesta della prova, «perde» una risposta: il destinatario elabora, il mittente non lo sa.
import http from 'node:http';
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const upstreams={'n8n.e2e.test':['n8n',5678],'connect.e2e.test':['api',3000]};
let log=[],faults=[];

https.createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},(req,res)=>{
 const host=String(req.headers.host||'').split(':')[0],upstream=upstreams[host];
 if(!upstream){res.writeHead(421);return res.end();}
 const fault=faults.find(f=>f.count>0&&f.host===host&&f.method===req.method&&req.url.startsWith(f.path));
 if(fault)fault.count--;
 const key=req.headers['idempotency-key'];
 const entry={at:new Date().toISOString(),host,method:req.method,path:req.url.split('?')[0],status:0,lost:!!fault,
  eventId:req.headers['x-eulab-event-id'],keyHash:key?createHash('sha256').update(key).digest('hex').slice(0,12):undefined,answer:undefined};
 log.push(entry);
 const out=http.request({host:upstream[0],port:upstream[1],method:req.method,path:req.url,headers:{...req.headers,'x-forwarded-for':req.socket.remoteAddress,'x-forwarded-proto':'https','x-forwarded-host':host}},back=>{
  entry.status=back.statusCode;
  const chunks=[];back.on('data',c=>chunks.push(c));
  back.on('end',()=>{
   const body=Buffer.concat(chunks);
   // Solo le risposte brevi al webhook («duplicate», «ignored»): non contengono dati.
   if(host==='n8n.e2e.test'&&entry.eventId&&body.length<200)entry.answer=body.toString();
   if(fault)return req.socket.destroy();
   res.writeHead(back.statusCode,back.headers);res.end(body);
  });
 });
 out.on('error',()=>{entry.status=502;res.writeHead(502);res.end();});
 req.pipe(out);
}).listen(443);

http.createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 if(req.url==='/fault'){faults.push({count:1,...JSON.parse(body)});res.end('{}');}
 else if(req.method==='DELETE'){log=[];faults=[];res.end('{}');}
 else res.end(JSON.stringify(log));
}).listen(8081);
