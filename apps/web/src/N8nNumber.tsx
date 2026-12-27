import React,{useEffect,useRef,useState} from 'react';
import type {ConnectBrowser,WhatsAppArchive} from '../../../packages/sdk/src/browser';
import {WaPairing,label,name} from './MyWhatsApp';
import {appChoices,appsOf,archiveFor,freeApps,type WaState} from './n8n-number';

/**
 * Primo passo di «Nuova connessione»: quale WhatsApp userà n8n. O uno già collegato al proprio account,
 * o uno nuovo collegato qui (QR o codice). Il numero passa sempre da un'app: se ne ha già una si usa quella.
 */
export function N8nNumber({sdk,onChoose}:{sdk:ConnectBrowser;onChoose:(installationId:string,archive:WhatsAppArchive|null)=>void}){
 const [wa,setWa]=useState<WaState|null>(null),[picked,setPicked]=useState(''),[app,setApp]=useState(''),[adding,setAdding]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [method,setMethod]=useState<'qr'|'phone'>('qr'),[tel,setTel]=useState(''),[newApp,setNewApp]=useState(''),[ready,setReady]=useState(false);
 const choose=useRef(onChoose);choose.current=onChoose;
 async function load(){try{const v=await sdk.request<WaState>('/v1/me/whatsapp');setWa({connections:v.connections||[],apps:v.apps||[]});return v;}catch(e){setError((e as Error).message);setWa(w=>w||{connections:[],apps:[]});return null;}}
 useEffect(()=>{void load();},[]);
 const conns=(wa?.connections||[]).filter(c=>!['disconnected','disconnecting'].includes(c.state)),apps=wa?.apps||[];
 const waiting=conns.some(c=>['queued','pairing'].includes(c.state));
 useEffect(()=>{if(!waiting)return;const t=setInterval(()=>void load(),3000);return()=>clearInterval(t);},[waiting]);
 const current=conns.find(c=>c.id===picked),choices=appChoices(current,apps),linked=!!current&&current.apps.includes(app),free=freeApps(apps);
 useEffect(()=>{if(!picked&&conns.length===1&&conns[0]!.state==='connected')setPicked(conns[0]!.id);},[wa]);
 useEffect(()=>{if(current&&!choices.some(a=>a.installationId===app))setApp(choices.length===1||current.apps.length?choices[0]?.installationId||'':'');},[picked,wa]);
 // L'archivio si cerca solo quando il numero è collegato e l'app lo usa davvero.
 useEffect(()=>{
  setReady(false);choose.current('',null);if(!current||current.state!=='connected'||!linked)return;let alive=true;
  void sdk.whatsapp(app).archives().then(list=>{if(!alive)return;const found=archiveFor(list,current.number);if(found){setReady(true);choose.current(app,found);}else setError('Non trovo l’archivio di questo numero: riprova tra qualche secondo.');}).catch(e=>{if(alive)setError((e as Error).message);});
  return()=>{alive=false;};
 },[picked,app,linked,current?.state]);
 async function run(fn:()=>Promise<unknown>){setBusy(true);setError('');try{await fn();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const connect=()=>run(async()=>{
  const before=new Set((wa?.connections||[]).map(c=>c.id));
  await sdk.request('/v1/me/whatsapp','POST',{installationIds:[newApp],...(method==='phone'?{phone:tel}:{})});
  const v=await load(),fresh=v?.connections.find(c=>!before.has(c.id));if(fresh){setPicked(fresh.id);setApp(newApp);}setAdding(false);
 });
 if(!wa)return <p className="muted">Carico i tuoi WhatsApp…</p>;
 return <div className="n8n-number">
  {error&&<p className="error" role="alert">{error}</p>}
  <fieldset className="wa-choose"><legend>Quale WhatsApp userà n8n?</legend>
   {conns.map((c,i)=><label className="wa-check" key={c.id}><input type="radio" name="n8n-wa" checked={picked===c.id} onChange={()=>{setPicked(c.id);setAdding(false);setError('');}}/><span>{name(c,i)} <small className="muted">· {label[c.state]?.[0]}{appsOf(c,apps).length?' · usato da '+appsOf(c,apps).map(a=>a.appName).join(', '):''}</small></span></label>)}
   <label className="wa-check"><input type="radio" name="n8n-wa" checked={adding} onChange={()=>{setAdding(true);setPicked('');setApp('');setError('');}}/><span>Collega un numero nuovo</span></label>
  </fieldset>
  {adding&&<div className="wa-start mt">{!free.length?<p className="empty">Le tue app usano già tutte un numero. Libera un’app in «Il mio profilo», poi torna qui.</p>:<>
   <div className="field-grid">
    <div className="field"><label htmlFor="n8n-new-app">App a cui collegarlo</label><select id="n8n-new-app" value={newApp} onChange={e=>setNewApp(e.target.value)}><option value="">Scegli un’app</option>{free.map(a=><option key={a.installationId} value={a.installationId}>{a.appName} · {a.customerName}</option>)}</select></div>
    <div className="field"><label htmlFor="n8n-method">Come colleghi il telefono</label><select id="n8n-method" value={method} onChange={e=>setMethod(e.target.value as 'qr'|'phone')}><option value="qr">Con il QR</option><option value="phone">Con un codice</option></select></div>
    {method==='phone'&&<div className="field"><label htmlFor="n8n-tel">Il numero WhatsApp</label><input id="n8n-tel" inputMode="tel" placeholder="+39 333 1234567" value={tel} onChange={e=>setTel(e.target.value)}/></div>}
   </div>
   <button type="button" className="btn primary mt" disabled={busy||!newApp||(method==='phone'&&!tel.trim())} onClick={()=>void connect()}>{busy?'Preparo…':'Collega WhatsApp'}</button></>}
  </div>}
  {current&&<WaPairing c={current}/>}
  {current?.state==='queued'&&<p className="muted mt">Preparo il collegamento…</p>}
  {current?.state==='failed'&&<p className="mt">Questo numero si è interrotto. <button type="button" className="btn" disabled={busy} onClick={()=>void run(async()=>{await sdk.request(`/v1/me/whatsapp/${current.id}/reconnect`,'POST');await load();})}>Ricollega</button></p>}
  {current?.state==='connected'&&(choices.length>1||!linked)&&<div className="field mt"><label htmlFor="n8n-app">App da cui passa il numero</label><select id="n8n-app" value={app} onChange={e=>setApp(e.target.value)}><option value="">Scegli un’app</option>{choices.map(a=><option key={a.installationId} value={a.installationId}>{a.appName} · {a.customerName}</option>)}</select>
   {!choices.length&&<small className="muted">Nessuna app libera: aprine una in «Il mio profilo».</small>}
   {!!app&&!linked&&<button type="button" className="btn mt" disabled={busy} onClick={()=>void run(async()=>{await sdk.request(`/v1/me/whatsapp/${current.id}/apps/${app}`,'POST');await load();})}>Usa questo numero con l’app</button>}</div>}
  {ready&&<p className="small muted mt" role="status">Numero pronto.</p>}
 </div>;
}
