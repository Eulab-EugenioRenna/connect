import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';
import {draftBody,sameDraft,toDraft,toggleFunction,type OpenConfig,type OpenDraft} from './open-registration-ui';

/** Registrazione aperta di un'app (docs/REGISTRAZIONE-APERTA-API.md): interruttore, funzioni apribili, tetto giornaliero, persone registrate. Solo EULAB Admin. */
type Person={subject:string;displayName:string;phoneMasked:string;blocked:boolean;createdAt:string;lastSeenAt:string|null;installationId:string;domain:string;customerName:string};
type People={items:Person[];total:number;page:number};
const date=(v:string|null)=>v?new Date(v).toLocaleDateString('it-IT',{day:'2-digit',month:'short',year:'numeric'}):'Mai';
const PAGE=50;

export function OpenRegistration({sdk,appId}:{sdk:ConnectBrowser;appId:string}){
 const base=`/v1/applications/${encodeURIComponent(appId)}/open-registration`;
 const [config,setConfig]=useState<OpenConfig|null>(null),[draft,setDraft]=useState<OpenDraft|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [people,setPeople]=useState<People|null>(null),[page,setPage]=useState(1),[search,setSearch]=useState(''),[query,setQuery]=useState(''),[confirm,setConfirm]=useState(''),[peopleError,setPeopleError]=useState('');
 useEffect(()=>{let active=true;void sdk.request<OpenConfig>(base).then(c=>{if(active){setConfig(c);setDraft(toDraft(c));}}).catch(e=>{if(active)setError((e as Error).message);});return()=>{active=false;};},[appId]);
 async function loadPeople(p=page,q=query){
  try{const params=new URLSearchParams({page:String(p)});if(q)params.set('search',q);setPeople(await sdk.request<People>(`${base}/people?${params}`));setPeopleError('');}catch(e){setPeopleError((e as Error).message);}
 }
 useEffect(()=>{void loadPeople(page,query);},[appId,page,query]);
 async function save(){
  if(!draft)return;const body=draftBody(draft);if('error' in body){setError(body.error);setNotice('');return;}
  setBusy(true);setError('');setNotice('');
  try{const c=await sdk.request<OpenConfig>(base,'PUT',body);setConfig(c);setDraft(toDraft(c));setNotice(c.enabled?'Registrazione aperta accesa per questa app. Le altre app non cambiano.':'Registrazione aperta spenta. Le persone già registrate non entrano più.');}
  catch(e){setError((e as Error).message);}finally{setBusy(false);}
 }
 async function block(p:Person){
  setBusy(true);setPeopleError('');setNotice('');
  try{await sdk.request(`${base}/people/${encodeURIComponent(p.subject)}`,'PUT',{blocked:!p.blocked});await loadPeople();setNotice(p.blocked?`${p.displayName} sbloccato.`:`${p.displayName} bloccato: i suoi dispositivi non entrano più.`);}
  catch(e){setPeopleError((e as Error).message);}finally{setBusy(false);}
 }
 async function remove(p:Person){
  setBusy(true);setPeopleError('');setNotice('');
  try{await sdk.request(`${base}/people/${encodeURIComponent(p.subject)}`,'DELETE');setConfirm('');await loadPeople();setNotice(`${p.displayName} cancellato: identità e numero rimossi.`);}
  catch(e){setPeopleError((e as Error).message);}finally{setBusy(false);}
 }
 if(!config||!draft)return error?<p className="error" role="alert">{error}</p>:<p className="small muted">Caricamento…</p>;
 const dirty=!sameDraft(draft,toDraft(config));
 const pages=people?Math.max(1,Math.ceil(people.total/PAGE)):1;
 return <div className="stack">
  <p className="small muted">Chiunque può registrarsi con nome e telefono (codice via messaggio) e usa solo le funzioni che scegli qui, nella sua installazione. Spenta di default; vale solo per questa app. Ogni modifica resta nel registro.</p>
  <div className="row between" style={{flexWrap:'wrap'}}>
   <span className={'badge '+(config.enabled?'green':'amber')}><span className="dot"/>{config.enabled?'Registrazione aperta':'Spenta'}</span>
   <label className="row small">Registrazione aperta<span className="switch"><input type="checkbox" aria-label="Registrazione aperta" checked={draft.enabled} disabled={busy} onChange={e=>setDraft({...draft,enabled:e.target.checked})}/><span className="track"/></span></label>
  </div>
  <fieldset className="field" style={{border:0,padding:0,margin:0}}>
   <legend className="field-label">Funzioni apribili</legend>
   {config.available.length?<div className="stack">{config.available.map(f=><label className="row small" key={f.key}>
    <input type="checkbox" aria-label={'Funzione '+f.name} checked={draft.functions.includes(f.key)} disabled={busy} onChange={e=>setDraft({...draft,functions:toggleFunction(draft.functions,f.key,e.target.checked)})}/>
    <span>{f.name} <span className="feature-code">{f.key}</span></span></label>)}</div>
    :<p className="empty">L’app non ha ancora funzioni attive: acquisisci la matrice da «Funzioni».</p>}
   {draft.functions.some(k=>!config.available.some(f=>f.key===k))&&<p className="small muted mt">Alcune funzioni scelte non sono più attive nell’app: togliendole al salvataggio spariscono dalla lista.</p>}
  </fieldset>
  <label className="field">Tetto giornaliero di invii del codice<input aria-label="Tetto giornaliero di invii" inputMode="numeric" value={draft.dailyCap} disabled={busy} onChange={e=>setDraft({...draft,dailyCap:e.target.value})}/></label>
  {draft.retentionMonths!==undefined&&<label className="field">Cancellazione dei dati inattivi (mesi senza accessi)<input aria-label="Mesi senza accessi prima della cancellazione" inputMode="numeric" value={draft.retentionMonths} disabled={busy} onChange={e=>setDraft({...draft,retentionMonths:e.target.value})}/><span className="small muted">Dopo questi mesi senza accessi identità, numero e dispositivi si cancellano da soli.</span></label>}
  <div className="row"><button className="btn primary" disabled={busy||!dirty} onClick={()=>void save()}>{busy?'Salvataggio…':'Salva'}</button></div>
  {notice&&<div className="notice" role="status">{notice}</div>}{error&&<div className="error" role="alert">{error}</div>}
  <div>
   <h3>Persone registrate{people?` (${people.total})`:''}</h3>
   <form className="row mt" onSubmit={e=>{e.preventDefault();setPage(1);setQuery(search.trim());}}>
    <input aria-label="Cerca per nome" placeholder="Cerca per nome" value={search} onChange={e=>setSearch(e.target.value)}/><button className="btn">Cerca</button>
   </form>
   {peopleError&&<div className="error mt" role="alert">{peopleError}</div>}
   {people&&(people.items.length?<div className="table-wrap mt"><table><thead><tr><th>Nome</th><th>Telefono</th><th>Registrata</th><th>Ultimo accesso</th><th></th></tr></thead><tbody>
    {people.items.map(p=><tr key={p.subject}>
     <td className="title-cell">{p.displayName}<small>{p.customerName} · {p.domain}</small>{p.blocked&&<span className="badge red">Bloccata</span>}</td>
     <td className="feature-code">{p.phoneMasked}</td><td>{date(p.createdAt)}</td><td>{date(p.lastSeenAt)}</td>
     <td><div className="table-actions">
      <button className="btn" disabled={busy} onClick={()=>void block(p)}>{p.blocked?'Sblocca':'Blocca'}</button>
      {confirm===p.subject
       ?<><button className="btn danger" disabled={busy} onClick={()=>void remove(p)}>Conferma: cancella identità e numero</button><button className="btn ghost" disabled={busy} onClick={()=>setConfirm('')}>Annulla</button></>
       :<button className="btn danger" disabled={busy} onClick={()=>setConfirm(p.subject)}>Cancella</button>}
     </div></td></tr>)}
   </tbody></table></div>:<p className="empty mt">{query?'Nessuna persona con questo nome.':'Nessuna persona registrata.'}</p>)}
   {people&&people.total>PAGE&&<div className="row mt"><button className="btn" disabled={page<=1} onClick={()=>setPage(page-1)}>Precedenti</button><span className="small muted">Pagina {page} di {pages}</span><button className="btn" disabled={page>=pages} onClick={()=>setPage(page+1)}>Successive</button></div>}
  </div>
 </div>;
}
