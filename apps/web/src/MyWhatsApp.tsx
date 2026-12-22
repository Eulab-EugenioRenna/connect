import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';

type WaApp={installationId:string;appName:string;customerName:string;icon:string|null;connectionId:string|null;using:boolean;otherConnection:boolean;otherInterrupted:boolean};
type WaConn={id:string;number:string|null;state:'queued'|'pairing'|'connected'|'disconnecting'|'disconnected'|'failed';method:'qr'|'phone';qr:string|null;linkCode:string|null;apps:string[]};
type WaState={connections:WaConn[];apps:WaApp[]};

const label:Record<string,[string,string]>={queued:['In preparazione','amber'],pairing:['Da collegare sul telefono','amber'],connected:['Collegato','green'],disconnecting:['Scollegamento in corso','amber'],failed:['Interrotto','red'],disconnected:['Scollegato','red']};
const initials=(name:string)=>name.split(/\s+/).filter(Boolean).slice(0,2).map(p=>p[0]!.toUpperCase()).join('')||'EU';
const pretty=(n:string)=>n.startsWith('39')&&n.length>=11?`+39 ${n.slice(2,5)} ${n.slice(5)}`:'+'+n;
const name=(c:WaConn,i:number)=>c.number?pretty(c.number):`Numero ${i+1} (da collegare)`;

/**
 * I WhatsApp sono dell'account, non delle app: la persona può collegare più numeri (per esempio uno per attività)
 * e sceglie, app per app, quale numero usa. Ogni app lo usa con i suoi comandi.
 */
export function MyWhatsApp({sdk}:{sdk:ConnectBrowser}){
 const [wa,setWa]=useState<WaState|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[unavailable,setUnavailable]=useState(false);
 const [adding,setAdding]=useState(false);
 const [start,setStart]=useState({apps:null as string[]|null,method:'phone' as 'phone'|'qr',phone:''});
 async function load(){try{const v=await sdk.request<WaState>('/v1/me/whatsapp');setWa({connections:v.connections||[],apps:v.apps});setUnavailable(false);}catch{setUnavailable(true);}}
 useEffect(()=>{void load();},[]);
 // Mentre un numero si collega o si scollega, lo stato si aggiorna da solo.
 const pending=!!wa?.connections.some(c=>['queued','pairing','disconnecting'].includes(c.state));
 useEffect(()=>{if(!pending)return;const t=setInterval(()=>void load(),3000);return()=>clearInterval(t);},[pending]);
 async function run(fn:()=>Promise<unknown>){setBusy(true);setError('');try{await fn();await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}

 if(unavailable)return null;
 const conns=wa?.connections||[],apps=wa?.apps||[];
 // Per un numero nuovo: le app libere, quelle su un numero interrotto e quelle già su un tuo numero (si spostano).
 const choosable=apps.filter(a=>!a.otherConnection);
 const defaults=choosable.filter(a=>!a.using).map(a=>a.installationId);
 const chosen=start.apps??defaults;
 const showForm=wa&&(adding||!conns.length);
 function choose(a:WaApp,value:string){
  void run(async()=>{
   if(value)await sdk.request(`/v1/me/whatsapp/${value}/apps/${a.installationId}`,'POST');
   else if(a.connectionId)await sdk.request(`/v1/me/whatsapp/${a.connectionId}/apps/${a.installationId}`,'DELETE');
  });
 }
 return <section className="card mt wa-me" aria-labelledby="my-wa">
  <div className="row between"><div><h2 id="my-wa">I tuoi WhatsApp</h2><p className="muted mt-title">Sono del tuo account, non delle app: puoi collegare più numeri e scegliere quale usa ogni app EULAB. Ogni app lo usa con i suoi comandi.</p></div>
   {!!conns.length&&!adding&&<button className="btn" disabled={busy} onClick={()=>{setAdding(true);setStart({apps:null,method:'phone',phone:''});}}>Aggiungi un numero</button>}</div>
  {error&&<p className="error mt" role="alert">{error}</p>}
  {!wa&&<p className="muted mt">Caricamento…</p>}

  {conns.map((c,i)=><div className="wa-number-card mt" key={c.id}>
   <div className="row between"><div className="wa-number"><span className="kicker">Numero</span><strong>{name(c,i)}</strong></div>
    <span className={`badge ${label[c.state]?.[1]||'amber'}`}><span className="dot"/>{label[c.state]?.[0]||c.state}</span></div>
   {c.state==='pairing'&&<div className="wa-pair mt">
    {c.method==='phone'?<>{c.linkCode?<><p className="small muted">Sul telefono apri WhatsApp → Dispositivi collegati → Collega un dispositivo → «Collega con il numero di telefono», poi scrivi questo codice:</p><div className="wa-code" aria-label="Codice di collegamento">{c.linkCode.slice(0,4)}-{c.linkCode.slice(4)}</div></>:<p className="muted">Codice in preparazione…</p>}</>
     :<>{c.qr?.startsWith('data:image/png;base64,')?<><p className="small muted">Sul telefono apri WhatsApp → Dispositivi collegati → Collega un dispositivo, e inquadra il QR.</p><img className="qr" src={c.qr} alt="QR per collegare WhatsApp"/></>:<p className="muted">QR in preparazione…</p>}</>}
   </div>}
   <p className="small muted mt">{c.apps.length?'Lo usano: '+apps.filter(a=>c.apps.includes(a.installationId)).map(a=>a.appName).join(', '):'Nessuna app lo usa per ora.'}</p>
   <div className="card-foot">
    {c.state==='failed'&&<button className="btn primary" disabled={busy} onClick={()=>void run(()=>sdk.request(`/v1/me/whatsapp/${c.id}/reconnect`,'POST'))}>Ricollega</button>}
    {c.state!=='disconnecting'&&<button className="btn" disabled={busy} onClick={()=>{if(confirm(`Scollegare ${name(c,i)}? Il numero si scollega per tutte le app che lo usano; i messaggi già ricevuti restano.`))void run(()=>sdk.request(`/v1/me/whatsapp/${c.id}/disconnect`,'POST'));}}>Scollega questo numero</button>}
   </div>
  </div>)}

  {!!conns.length&&<div className="wa-apps mt"><h3 className="kicker">Quale numero usa ogni app</h3>{apps.map(a=><div className="wa-app" key={a.installationId}>
   <div className={'wa-app-icon'+(a.icon?' real':'')} aria-hidden="true">{a.icon?<img src={a.icon} alt=""/>:initials(a.appName)}</div>
   <div className="wa-app-name"><strong>{a.appName}</strong><small className="muted">{a.customerName}{a.otherInterrupted?' · aveva un numero interrotto: scegline uno tuo':''}</small></div>
   {a.otherConnection?<span className="small muted">Usa il numero attivo di un’altra persona o dell’attività</span>
    :<select aria-label={`Numero WhatsApp per ${a.appName}`} value={a.connectionId||''} disabled={busy} onChange={e=>choose(a,e.target.value)}>
      <option value="">Nessuno</option>
      {conns.map((c,i)=><option key={c.id} value={c.id}>{name(c,i)}{c.state!=='connected'?` · ${label[c.state]?.[0]||c.state}`:''}</option>)}
     </select>}
  </div>)}</div>}

  {showForm&&<div className="wa-start mt">
   {!choosable.length&&<p className="empty">Nessuna delle tue app può usare un WhatsApp personale in questo momento.</p>}
   {!!choosable.length&&<form onSubmit={e=>{e.preventDefault();void run(async()=>{await sdk.request('/v1/me/whatsapp','POST',{installationIds:chosen,...(start.method==='phone'?{phone:start.phone}:{})});setAdding(false);});}}>
    {!!conns.length&&<h3 className="kicker">Nuovo numero</h3>}
    <fieldset className="wa-choose"><legend>App che lo useranno</legend>{choosable.map(a=><label key={a.installationId} className="wa-check"><input type="checkbox" checked={chosen.includes(a.installationId)} onChange={e=>setStart({...start,apps:e.target.checked?[...chosen,a.installationId]:chosen.filter(x=>x!==a.installationId)})}/><span>{a.appName} <small className="muted">· {a.customerName}{a.using?' · passa a questo numero':''}</small></span></label>)}</fieldset>
    <div className="field-grid">
     <div className="field"><label htmlFor="wa-method">Come colleghi il telefono</label><select id="wa-method" value={start.method} onChange={e=>setStart({...start,method:e.target.value as 'phone'|'qr'})}><option value="phone">Con un codice (dal telefono)</option><option value="qr">Con il QR (da un altro schermo)</option></select></div>
    </div>
    {start.method==='phone'&&<div className="field"><label htmlFor="wa-phone">Il numero WhatsApp</label><input id="wa-phone" inputMode="tel" placeholder="+39 333 1234567" required value={start.phone} onChange={e=>setStart({...start,phone:e.target.value})}/></div>}
    <p className="small muted">Potrai cambiare il numero di ogni app quando vuoi, senza ricollegare il telefono.</p>
    <div className="row"><button className="btn primary" disabled={busy||!chosen.length}>Collega WhatsApp</button>{!!conns.length&&<button type="button" className="btn" onClick={()=>setAdding(false)}>Annulla</button>}</div>
   </form>}
  </div>}
 </section>;
}
