// «Integrazioni → n8n» nel browser con backend in memoria e numeri finti: numero già collegato e numero nuovo con QR.
// Uso: npm run build && node scripts/verify-n8n-ui.mjs [cartella schermate]
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
import {readFile,mkdir} from 'node:fs/promises';
import {extname,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {automationFixture} from '../tests/automation-fixture.mjs';
const out=resolve(process.argv[2]||'dist/verification/n8n');await mkdir(out,{recursive:true});
const h=await automationFixture(),q=h.q;
await h.pg.exec(await readFile('infra/postgres/027-n8n-connections.sql','utf8'));
const auth='Bearer '+await h.token(h.actor,['eulab-admin']);
await q('UPDATE wa_sessions SET owner_subject=$2 WHERE id=$1',[h.session,h.actor]);
await q('INSERT INTO wa_session_apps(session_id,installation_id,added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[h.session,h.installation,h.actor]);
await q("INSERT INTO runners(id,capacity,heartbeat_at) VALUES('ui-runner',5,now()) ON CONFLICT DO NOTHING");
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
let code=0;
try{
const page=await browser.newPage({viewport:{width:1280,height:1000}});page.setDefaultTimeout(8000);
const errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('**/*',async route=>{
 const req=route.request(),url=new URL(req.url());
 if(url.origin==='https://oidc.test'){
  const cors={'access-control-allow-origin':'https://connect.test','access-control-allow-methods':'POST,GET,OPTIONS','access-control-allow-headers':'content-type'};
  if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
  const r=await h.oidcFetch(req.url(),{body:req.postData()||''});if(r.status===302)return route.fulfill({contentType:'text/html',body:`<script>location.replace(${JSON.stringify(r.headers.get('location'))})</script>`});
  return route.fulfill({status:r.status,headers:{...Object.fromEntries(r.headers),...cors},body:await r.text()});
 }
 if(url.origin!=='https://connect.test')return route.abort();
 if(url.pathname.startsWith('/v1/')){
  const r=await h.injectRequest(url.pathname+url.search,req.method(),req.postData()?JSON.parse(req.postData()):undefined,{...req.headers(),authorization:auth});
  return route.fulfill({status:r.status,headers:{'content-type':'application/json'},body:typeof r.body==='string'?r.body:JSON.stringify(r.body??null)});
 }
 if(url.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',body:`window.EULAB_CONFIG=${JSON.stringify({apiUrl:'',issuer:h.issuer,clientId:'connect-admin'})}`});
 const file=resolve('dist/web','.'+(url.pathname==='/'?'/index.html':url.pathname));if(!file.startsWith(resolve('dist/web')+'/'))return route.abort();
 const type={'.html':'text/html','.js':'application/javascript','.css':'text/css','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png'}[extname(file)]||'application/octet-stream';
 try{return route.fulfill({contentType:type,body:await readFile(file)});}catch{return route.fulfill({status:404,body:''});}
});
const shot=name=>page.screenshot({path:`${out}/${name}.png`,fullPage:true});
await page.goto('https://connect.test/');await page.getByRole('button',{name:/Accedi con EULab SSO/i}).click();
await page.getByRole('navigation',{name:'Navigazione principale'}).getByRole('button',{name:/n8n/i}).click();
const create=page.getByRole('button',{name:'Crea connessione',exact:true}),consent=page.getByLabel(/Ho capito e autorizzo/);
const finish=async()=>{await page.getByText('Numero pronto.').waitFor();assert(await create.isDisabled(),'senza consenso non si crea');await consent.check();await create.click();await page.getByRole('heading',{name:'Connessione creata'}).waitFor();};
// 1. numero già collegato: preselezionato, passa dalla sua app
await finish();await shot('1-numero-esistente');
let rows=await q('SELECT archive_id,installation_id FROM n8n_connections');
assert.deepEqual(rows.map(r=>[r.archive_id,r.installation_id]),[[h.archive,h.installation]]);
await page.getByLabel('L’ho copiata e salvata in n8n').check();await page.getByRole('button',{name:'Chiudi e nascondi'}).click();
console.log('ok numero già collegato');
// 2. numero nuovo con QR
await page.getByLabel('Collega un numero nuovo').check();
assert(await create.isDisabled(),'il numero di prima non resta scelto');
await page.getByLabel('App a cui collegarlo').selectOption(h.otherInstallation);
await page.getByRole('button',{name:'Collega WhatsApp',exact:true}).click();
await page.getByText('Preparo il collegamento…').waitFor();
const fresh=(await q('SELECT id FROM wa_sessions WHERE owner_subject=$1 AND id<>$2',[h.actor,h.session]))[0].id;
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
await q("UPDATE wa_sessions SET state='pairing',qr=$2 WHERE id=$1",[fresh,png]);
await page.getByAltText('QR per collegare WhatsApp').waitFor();await shot('2-numero-nuovo-qr');
const archive=randomUUID();await q("INSERT INTO wa_archives(id,installation_id,number) VALUES($1,$2,'15550000009')",[archive,h.otherInstallation]);
await q("UPDATE wa_sessions SET state='connected',qr=NULL,number='15550000009',archive_id=$2 WHERE id=$1",[fresh,archive]);
await finish();await shot('3-numero-nuovo-creato');
rows=await q('SELECT archive_id FROM n8n_connections');assert(rows.some(r=>r.archive_id===archive),'connessione sul numero nuovo');
assert.deepEqual(errors,[]);console.log('ok numero nuovo con QR');
}catch(e){code=1;console.error('NON RIUSCITA',String(e.stack||e).slice(0,900));for(const p of browser.contexts().flatMap(c=>c.pages())){await p.screenshot({path:`${out}/errore.png`,fullPage:true});console.error((await p.locator('body').innerText()).slice(0,1500));}}
await browser.close();await h.close();process.exit(code);
