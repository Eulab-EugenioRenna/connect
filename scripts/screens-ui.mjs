// Fotografa tutte le pagine dell'admin con il backend in memoria dei test (nessun servizio reale).
// Uso: npm run build && node scripts/screens-ui.mjs [cartella] [larghezza]
import {chromium} from '@playwright/test';
import {readFile,mkdir} from 'node:fs/promises';
import {extname,resolve} from 'node:path';
import {harness} from '../tests/harness.mjs';
const out=resolve(process.argv[2]||'dist/verification/screens'),width=Number(process.argv[3]||1440);
await mkdir(out,{recursive:true});
const h=await harness();
h.setIdentityRequest(async path=>{
 if(path==='/client-session-stats')return {body:[{id:'admin',active:'2'}]};
 if(path.startsWith('/clients/admin/'))return {body:[{id:'s1',userId:'anna',username:'anna',start:Date.now(),lastAccess:Date.now(),clients:{admin:'connect-admin'}}]};
 if(path.startsWith('/users?'))return {body:[{id:'anna',username:'anna',firstName:'Anna',enabled:true},{id:'luca',username:'luca',firstName:'Luca',enabled:true}]};
 if(path.startsWith('/users/'))return {body:{id:'anna',username:'anna',emailVerified:true,attributes:{}}};
 return {body:[]};
});
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
const page=await browser.newPage({viewport:{width,height:width<800?844:1000}});page.setDefaultTimeout(8000);
await page.route('**/*',async route=>{
 const req=route.request(),url=new URL(req.url());
 if(url.origin==='https://oidc.test'){
  if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:{'access-control-allow-origin':'https://connect.test','access-control-allow-methods':'POST,GET,OPTIONS','access-control-allow-headers':'content-type'}});
  const response=await h.oidcFetch(req.url(),{body:req.postData()||''});if(response.status===302)return route.fulfill({contentType:'text/html',body:`<script>location.replace(${JSON.stringify(response.headers.get('location'))})</script>`});
  return route.fulfill({status:response.status,headers:{...Object.fromEntries(response.headers),'access-control-allow-origin':'https://connect.test'},body:await response.text()});
 }
 if(url.origin!=='https://connect.test')return route.abort();
 if(url.pathname.startsWith('/v1/')){const response=await h.injectRequest(url.pathname+url.search,req.method(),req.postData()?JSON.parse(req.postData()):undefined,req.headers());return route.fulfill({status:response.status,headers:{'content-type':'application/json'},body:response.text});}
 if(url.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',body:`window.EULAB_CONFIG=${JSON.stringify({apiUrl:'',issuer:h.issuer,clientId:'connect-admin'})}`});
 const file=resolve('dist/web','.'+(url.pathname==='/'?'/index.html':url.pathname));if(!file.startsWith(resolve('dist/web')+'/'))return route.abort();
 const type={'.html':'text/html','.js':'application/javascript','.css':'text/css','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png'}[extname(file)]||'application/octet-stream';
 try{return route.fulfill({contentType:type,body:await readFile(file)});}catch{return route.fulfill({status:404,body:''});}
});
let n=0;const shot=async name=>{await page.waitForTimeout(350);await page.screenshot({path:`${out}/${String(++n).padStart(2,'0')}-${name}.png`,fullPage:true});};
const nav=name=>page.getByRole('navigation',{name:'Navigazione principale'}).getByRole('button',{name,exact:true});
const go=async name=>{if(width<=760&&!(await page.locator('.sidebar.open').count()))await page.getByRole('button',{name:'Apri navigazione'}).click();await nav(name).click();};
await page.goto('https://connect.test/');await page.getByRole('button',{name:/Accedi con EULab SSO/i}).waitFor();await shot('login');
await page.getByRole('button',{name:/Accedi con EULab SSO/i}).click();await page.getByRole('heading',{name:'Panoramica',exact:true}).waitFor();
// dati di esempio, solo nel backend in memoria
const company=(await h.request('/v1/customers','POST',{name:'Salone Aurora',reference:'Cliente di prova'})).body;
await page.getByRole('button',{name:'Aggiorna',exact:true}).click();await go('App e siti');await page.getByRole('button',{name:'Aggiungi app'}).click();await page.waitForTimeout(300);
await page.getByLabel('Nome applicazione',{exact:true}).fill('ALORA');await page.getByLabel('Dominio autorizzato').fill('https://alora.example');await page.getByLabel('Descrizione',{exact:true}).fill('Gestionale per saloni');await shot('finestra-nuova-app');
await page.getByRole('button',{name:'Conferma',exact:true}).click();await page.getByRole('heading',{name:'Configurazione generata'}).waitFor();await shot('finestra-configurazione');await page.getByRole('button',{name:'Chiudi',exact:true}).click();
const app=(await h.request('/v1/overview')).body.applications[0];
for(const [subject,displayName] of [['anna','Anna Rossi'],['luca','Luca Bianchi']])await h.request('/v1/identities','PUT',{subject,displayName,enabled:true});
const role=(await h.request('/v1/roles','PUT',{customerId:company.id,appId:app.id,name:'Titolare',permissions:[],reason:'Prova'})).body;
for(const subject of ['anna','luca'])await h.request('/v1/memberships','PUT',{subject,customerId:company.id,enabled:true,roleIds:role?.id?[role.id]:[]});
await h.request('/v1/licenses','PUT',{customerId:company.id,appId:app.id,state:'active',expiresAt:null,features:[],reason:'Prova'});
await h.store.query("INSERT INTO audit(actor,action,target) VALUES('anna','license.update','ALORA'),('anna','role.create','Titolare'),('luca','session.read','admin')");
await page.getByRole('button',{name:'Aggiorna',exact:true}).click();await go('Panoramica');await shot('panoramica');
if(width<=760){await page.getByRole('button',{name:'Apri navigazione'}).click();await shot('menu');}
for(const name of ['Attivazioni e migrazioni','Aziende clienti','App e siti','WhatsApp','Sessioni attive','Registro operazioni','Configurazione SSO','Impostazioni accesso','Notifiche','Il mio profilo']){
 try{await go(name);await shot(name.toLowerCase().replaceAll(' ','-'));}catch(e){console.log('saltata',name,String(e.message).split('\n')[0]);}
}
try{
 await go('Aziende clienti');await page.getByRole('row').filter({hasText:'Salone Aurora'}).getByRole('button',{name:'Apri azienda',exact:true}).click();await shot('azienda');
 const sub=page.getByRole('navigation',{name:'Gestione azienda'});
 for(const name of await sub.getByRole('button').allInnerTexts()){await sub.getByRole('button',{name,exact:true}).click();await shot('azienda-'+name.toLowerCase().replaceAll(' ','-'));}
 await go('Aziende clienti');await page.getByRole('button',{name:'Nuova azienda'}).click();await shot('finestra-nuova-azienda');
}catch(e){console.log('azienda',String(e.message).split('\n')[0]);}
await browser.close();await h.close?.();console.log(`${n} schermate in ${out}`);process.exit(0);
