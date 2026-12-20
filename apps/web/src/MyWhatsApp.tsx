import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';

type WaApp={installationId:string;appName:string;customerName:string;icon:string|null;home:boolean;using:boolean;otherConnection:boolean};
type WaState={connection:null|{id:string;number:string|null;state:'queued'|'pairing'|'connected'|'disconnecting'|'disconnected'|'failed';method:'qr'|'phone';qr:string|null;linkCode:string|null;homeInstallationId:string};apps:WaApp[]};

const label:Record<string,[string,string]>={queued:['In preparazione','amber'],pairing:['Da collegare sul telefono','amber'],connected:['Collegato','green'],disconnecting:['Scollegamento in corso','amber'],failed:['Interrotto','red'],disconnected:['Scollegato','red']};
const initials=(name:string)=>name.split(/\s+/).filter(Boolean).slice(0,2).map(p=>p[0]!.toUpperCase()).join('')||'EU';
const pretty=(n:string)=>n.startsWith('39')&&n.length>=11?`+39 ${n.slice(2,5)} ${n.slice(5)}`:'+'+n;

/**
 * Il WhatsApp della persona: uno solo, usato da tutte le app EULAB che sceglie.
 * Ogni app lo usa con i suoi comandi e i suoi riferimenti; la connessione è la stessa.
 */
export function MyWhatsApp({sdk}:{sdk:ConnectBrowser}){
 const [wa,setWa]=useState<WaState|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[unavailable,setUnavailable]=useState(false);
 const [start,setStart]=useState({installationId:'',method:'phone' as 'phone'|'qr',phone:''});
 async function load(){try{const v=await sdk.request<WaState>('/v1/me/whatsapp');setWa(v);setUnavailable(false);setStart(s=>({...s,installationId:s.installationId||v.apps.find(a=>!a.otherConnection)?.installationId||''}));}catch{setUnavailable(true);}}
 useEffect(()=>{void load();},[]);
 // Mentre si collega o si scollega, lo stato si aggiorna da solo.
 const pending=!!wa?.connection&&['queued','pairing','disconnecting'].includes(wa.connection.state);
 useEffect(()=>{if(!pending)return;const t=setInterval(()=>void load(),3000);return()=>clearInterval(t);},[pending]);
 async function run(fn:()=>Promise<unknown>){setBusy(true);setError('');try{await fn();await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}

 if(unavailable)return null;
 const c=wa?.connection,free=wa?.apps.filter(a=>!a.otherConnection)||[];
 return <section className="card mt wa-me" aria-labelledby="my-wa">
  <div className="row between"><div><h2 id="my-wa">Il tuo WhatsApp</h2><p className="muted mt-title">Un numero solo, per tutte le app EULAB che scegli. Ogni app lo usa con i suoi comandi; il collegamento è uno.</p></div>
   {c&&<span className={`badge ${label[c.state]?.[1]||'amber'}`}><span className="dot"/>{label[c.state]?.[0]||c.state}</span>}</div>
  {error&&<p className="error mt" role="alert">{error}</p>}
  {!wa&&<p className="muted mt">Caricamento…</p>}

  {wa&&!c&&<div className="wa-start mt">
   {!free.length&&<p className="empty">Nessuna delle tue app può usare un WhatsApp personale in questo momento.</p>}
   {!!free.length&&<form onSubmit={e=>{e.preventDefault();void run(()=>sdk.request('/v1/me/whatsapp','POST',{installationId:start.installationId,...(start.method==='phone'?{phone:start.phone}:{})}));}}>
    <div className="field-grid">
     <div className="field"><label htmlFor="wa-app">Prima app che lo usa</label><select id="wa-app" value={start.installationId} onChange={e=>setStart({...start,installationId:e.target.value})}>{free.map(a=><option key={a.installationId} value={a.installationId}>{a.appName} · {a.customerName}</option>)}</select></div>
     <div className="field"><label htmlFor="wa-method">Come colleghi il telefono</label><select id="wa-method" value={start.method} onChange={e=>setStart({...start,method:e.target.value as 'phone'|'qr'})}><option value="phone">Con un codice (dal telefono)</option><option value="qr">Con il QR (da un altro schermo)</option></select></div>
    </div>
    {start.method==='phone'&&<div className="field"><label htmlFor="wa-phone">Il tuo numero WhatsApp</label><input id="wa-phone" inputMode="tel" placeholder="+39 333 1234567" required value={start.phone} onChange={e=>setStart({...start,phone:e.target.value})}/></div>}
    <p className="small muted">Dopo il collegamento potrai darlo alle altre tue app con un tocco, senza ricollegare il telefono.</p>
    <button className="btn primary" disabled={busy||!start.installationId}>Collega WhatsApp</button>
   </form>}
  </div>}

  {c&&<>
   {c.state==='pairing'&&<div className="wa-pair mt">
    {c.method==='phone'?<>{c.linkCode?<><p className="small muted">Sul telefono apri WhatsApp → Dispositivi collegati → Collega un dispositivo → «Collega con il numero di telefono», poi scrivi questo codice:</p><div className="wa-code" aria-label="Codice di collegamento">{c.linkCode.slice(0,4)}-{c.linkCode.slice(4)}</div></>:<p className="muted">Codice in preparazione…</p>}</>
     :<>{c.qr?.startsWith('data:image/png;base64,')?<><p className="small muted">Sul telefono apri WhatsApp → Dispositivi collegati → Collega un dispositivo, e inquadra il QR.</p><img className="qr" src={c.qr} alt="QR per collegare WhatsApp"/></>:<p className="muted">QR in preparazione…</p>}</>}
   </div>}
   {c.number&&<div className="wa-number mt"><span className="kicker">Numero collegato</span><strong>{pretty(c.number)}</strong></div>}
   <div className="wa-apps mt">{wa!.apps.map(a=><div className="wa-app" key={a.installationId}>
    <div className={'wa-app-icon'+(a.icon?' real':'')} aria-hidden="true">{a.icon?<img src={a.icon} alt=""/>:initials(a.appName)}</div>
    <div className="wa-app-name"><strong>{a.appName}</strong><small className="muted">{a.customerName}{a.home?' · collegato da qui':''}</small></div>
    {a.home?<span className="badge green"><span className="dot"/>In uso</span>
     :a.otherConnection?<span className="small muted">Usa già un altro numero</span>
     :<div className="wa-toggle"><span className="small muted">{a.using?'In uso':'Non usa'}</span><label className="switch"><input aria-label={`Usa il tuo WhatsApp in ${a.appName}`} type="checkbox" checked={a.using} disabled={busy} onChange={e=>void run(()=>sdk.request('/v1/me/whatsapp/apps/'+a.installationId,e.target.checked?'POST':'DELETE'))}/><span className="track"/></label></div>}
   </div>)}</div>
   <div className="card-foot">
    {c.state==='failed'&&<button className="btn primary" disabled={busy} onClick={()=>void run(()=>sdk.request('/v1/me/whatsapp/reconnect','POST'))}>Ricollega</button>}
    {c.state!=='disconnecting'&&<button className="btn" disabled={busy} onClick={()=>{if(confirm('Scollegare il tuo WhatsApp da tutte le app? I messaggi già ricevuti restano nell’app dove è stato collegato.'))void run(()=>sdk.request('/v1/me/whatsapp/disconnect','POST'));}}>Scollega da tutte le app</button>}
   </div>
  </>}
 </section>;
}
