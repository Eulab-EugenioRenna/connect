// Prova in un browser vero (Chromium) del flusso nella pagina: nome + telefono → codice → sessione, poi ricaricamento senza codice
// e recupero da un nuovo dispositivo. Usa l'API di Connect vera con il provider `test` e l'esempio in packages/sdk/examples/open-registration.
// Richiede `npm run build` dell'API e dell'SDK (come `npm test`). Uso: node scripts/verify-open-registration-browser.mjs
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {chromium} from '@playwright/test';
import {harness} from '../tests/harness.mjs';
import {TestPhoneVerifier} from '../dist/server/apps/api/src/open-registration/verifier.js';
import {defineFunctions} from '../packages/sdk/dist/functions.js';

const root=new URL('../',import.meta.url),FUNCTIONS=['book.create','book.cancel','book.mine'].map(key=>({key,name:key}));
const page_html=await readFile(new URL('packages/sdk/examples/open-registration/index.html',root),'utf8');
const sdk=await readFile(new URL('packages/sdk/dist/open-registration.js',root),'utf8');
let config='';const web=createServer((req,res)=>{
 if(req.url==='/'||req.url==='/index.html'){res.setHeader('content-type','text/html; charset=utf-8');return res.end(page_html.replace('<script type="module">',`<script>window.CONNECT_CONFIG=${config}</script>\n<script type="module">`));}
 if(req.url==='/sdk/open-registration.js'){res.setHeader('content-type','text/javascript');return res.end(sdk);}
 res.statusCode=404;res.end();
});
await new Promise(r=>web.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+web.address().port;
const h=await harness();let browser;const out=[];
try{
 const customer=(await h.request('/v1/customers','POST',{name:'Chiesa'})).body;
 const conn=(await h.request('/v1/application-connections','POST',{id:'book',name:'book',customerId:customer.id,domain:origin,integration:'web'})).body;
 h.setCatalogReader(async()=>structuredClone(defineFunctions({appId:'book',version:1,functions:FUNCTIONS})));
 await h.request('/v1/applications/book/catalog-sync','POST');
 await h.request('/v1/licenses','PUT',{customerId:customer.id,appId:'book',state:'active',expiresAt:null,features:FUNCTIONS.map(f=>({key:f.key,purchased:true,enabled:true})),reason:'Collaudo'});
 await h.request('/v1/applications/book/open-registration','PUT',{enabled:true,functions:FUNCTIONS.map(f=>f.key),dailyCap:50});
 const users=new Map();
 h.setIdentityRequest(async(path,method='GET',body)=>{const [p,q='']=path.split('?');const u=p.match(/^\/users\/([^/]+)$/)?.[1];
  if(p==='/users'&&method==='POST'){const id=randomUUID();users.set(id,{id,...body});return {body:null,location:'http://sso/users/'+id};}
  if(p==='/users')return {body:[...users.values()].filter(x=>x.username===new URLSearchParams(q).get('username'))};
  if(p.endsWith('/role-mappings/realm/composite'))return {body:[{name:'default-roles-eulab'}]};
  if(u&&method==='GET')return {body:users.get(u)};return {body:null};});
 h.setIdentitySession(async subject=>({accessToken:await h.token(subject,[]),expiresIn:300}));
 const verifier=new TestPhoneVerifier();h.setPhoneVerifier(verifier);
 config=JSON.stringify({apiUrl:await h.listen(),appId:'book',installationId:conn.installationId});
 browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
 const errors=[],newPage=async()=>{const context=await browser.newContext();const page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));return {context,page};};
 const check=(name,value)=>{if(!value)throw new Error('Prova non superata: '+name);out.push('✓ '+name);};
 // 1. Prima registrazione, cronometrata dal clic su «Invia il codice» alla schermata «Ciao»
 const {context,page}=await newPage();await page.goto(origin+'/');await page.waitForSelector('body[data-state=start]');
 await page.fill('#name','Maria Rossi');await page.fill('#phone','333 1234567');
 const t0=Date.now();await page.click('#start button');await page.waitForSelector('body[data-state=code]');
 const code=verifier.last('+393331234567').code;await page.fill('#code',code.slice(0,3)+' '+code.slice(3));await page.click('#verify button');
 await page.waitForSelector('body[data-state=done]');const elapsed=Date.now()-t0;
 check('prima registrazione completata nella pagina, senza cambiare indirizzo ('+elapsed+' ms, software e browser; esclusi digitazione e recapito del codice)',elapsed<60000&&page.url()===origin+'/'&&(await page.textContent('#who'))==='Maria Rossi');
 // 2. La pagina si ricarica: riconosciuto senza codice
 const sent=verifier.sent.length;const t1=Date.now();await page.reload();await page.waitForSelector('body[data-state=done]');
 check('ricaricamento: riconosciuto senza codice ('+(Date.now()-t1)+' ms)',verifier.sent.length===sent);
 // 3. Il token del dispositivo è nel browser, non contiene il telefono, scade tra ~180 giorni
 const stored=JSON.parse(await page.evaluate(()=>localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('connect.open:')))));
 const days=(Date.parse(stored.deviceTokenExpiresAt)-Date.now())/86400000;
 check('token del dispositivo di 180 giorni, senza telefono ('+days.toFixed(1)+' giorni)',days>179&&days<=180&&!JSON.stringify(stored).includes('3331234567'));
 // 4. Nuovo dispositivo (contesto pulito): stesso numero, nuovo codice, stessa identità
 const second=await newPage();await second.page.goto(origin+'/');await second.page.waitForSelector('body[data-state=start]');
 await second.page.fill('#name','Maria R.');await second.page.fill('#phone','+39 333 1234567');await second.page.click('#start button');await second.page.waitForSelector('body[data-state=code]');
 check('nuovo dispositivo: parte un nuovo codice',verifier.sent.length===sent+1);
 await second.page.fill('#code',verifier.last('+393331234567').code);await second.page.click('#verify button');await second.page.waitForSelector('body[data-state=done]');
 const ids=await Promise.all([page,second.page].map(p=>p.evaluate(()=>JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('connect.open:')))).person.localUserId)));
 check('recupero: stessa identità sul nuovo dispositivo',ids[0]===ids[1]);
 // 5. Esci: il dispositivo è revocato anche sul server
 const token=stored.deviceToken;await page.click('#signout');await page.waitForSelector('body[data-state=start]');
 const raw=await fetch(JSON.parse(config).apiUrl+'/v1/open-registration/resume',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({deviceToken:token})});
 check('«Esci» revoca il dispositivo sul server (401)',raw.status===401);
 check('nessun errore JavaScript nella pagina',errors.length===0);
 await context.close();await second.context.close();
 console.log(out.join('\n'));
}finally{await browser?.close();web.close();await h.close();}
