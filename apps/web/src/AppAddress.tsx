import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';

/** Cambio di indirizzo di un'app approvata: prima il controllo, poi la conferma. */
type Source={id:string;app_id:string;approved_app_id:string|null;name:string;environment:string;origins:string[];enabled:boolean;integration_approved:boolean};
type Result={from:string;to:string;installations:number;catalogUrl:string|null;redirectUri:string|null;webhookUrl:string|null;applied:boolean;warnings:string[]};

export function AppAddress({sdk,appId,changed}:{sdk:ConnectBrowser;appId:string;changed:()=>Promise<void>}){
 const [choices,setChoices]=useState<{key:string;source:Source;origin:string}[]|null>(null),[selected,setSelected]=useState(''),[to,setTo]=useState('');
 const [preview,setPreview]=useState<Result|null>(null),[result,setResult]=useState<Result|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{let active=true;void sdk.request<Source[]>('/v1/connect-sources').then(list=>{if(!active)return;
  const found=list.filter(s=>s.enabled&&s.integration_approved&&(s.approved_app_id||s.app_id)===appId).flatMap(source=>source.origins.map(origin=>({key:source.id+' '+origin,source,origin})));
  setChoices(found);setSelected(found[0]?.key||'');}).catch(e=>{if(active)setError((e as Error).message);});return()=>{active=false;};},[appId]);
 const choice=choices?.find(c=>c.key===selected);
 async function send(check:boolean){
  if(!choice)return;setBusy(true);setError('');
  try{
   const target=/^https?:\/\//.test(to.trim())?to.trim():'https://'+to.trim();
   let origin:string;try{origin=new URL(target).origin;}catch{throw new Error('Indirizzo non valido');}
   const value=await sdk.request<Result>(`/v1/connect-sources/${encodeURIComponent(choice.source.id)}/address`,'POST',{from:choice.origin,to:origin,preview:check});
   if(check)setPreview(value);else{setResult(value);setPreview(null);await changed();}
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 }
 if(!choices)return error?<p className="error" role="alert">{error}</p>:<p className="small muted">Caricamento…</p>;
 if(!choices.length)return <p className="empty">Questa app non ha un collegamento approvato: l’indirizzo si cambia da Installazioni.</p>;
 const warnings=(r:Result)=>r.warnings.map(w=><p className="error mt" role="status" key={w}>{w}</p>);
 if(result)return <div><p className="notice" role="status">Indirizzo cambiato: {result.to}</p>{warnings(result)}
  <p className="small muted mt">Ultimo passo: pubblica l’app con il nuovo indirizzo nella sua configurazione. Finché non lo fai, i suoi accessi tramite Connect restano fermi.</p></div>;
 return <div>
  <form onSubmit={e=>{e.preventDefault();void send(true);}}>
   {choices.length>1&&<label className="field">Indirizzo da cambiare<select aria-label="Indirizzo da cambiare" value={selected} disabled={busy} onChange={e=>{setSelected(e.target.value);setPreview(null);}}>{choices.map(c=><option key={c.key} value={c.key}>{c.origin} · {c.source.name}</option>)}</select></label>}
   {choices.length===1&&<p className="small">Indirizzo attuale: <strong>{choice?.origin}</strong></p>}
   <label className="field mt">Nuovo indirizzo<input aria-label="Nuovo indirizzo" required value={to} disabled={busy} onChange={e=>{setTo(e.target.value);setPreview(null);}} placeholder="https://app.eulab.cloud" autoCapitalize="none" spellCheck={false}/></label>
   <div className="row mt"><button className={preview?'btn':'btn primary'} disabled={busy||!to.trim()}>{busy&&!preview?'Controllo…':'Controlla'}</button></div>
  </form>
  {preview&&<div className="mt">
   <p className="notice" role="status">{preview.catalogUrl?'Il nuovo indirizzo risponde ed è la stessa app.':'L’app non dichiara una matrice: controlla tu che il nuovo indirizzo sia giusto.'}</p>
   <div className="table-wrap mt"><table><thead><tr><th>Cosa cambia</th><th>Nuovo valore</th></tr></thead><tbody>
    <tr><td>Installazioni ({preview.installations})</td><td className="feature-code">{preview.to}</td></tr>
    {preview.redirectUri&&<tr><td>Ritorno dal login</td><td className="feature-code">{preview.redirectUri}</td></tr>}
    {preview.catalogUrl&&<tr><td>Matrice delle funzioni</td><td className="feature-code">{preview.catalogUrl}</td></tr>}
    {preview.webhookUrl&&<tr><td>Eventi di pagamento</td><td className="feature-code">{preview.webhookUrl}</td></tr>}
   </tbody></table></div>
   {warnings(preview)}
   <p className="small muted mt">Licenze, utenti, abbonamenti e chiavi restano gli stessi. Gli accessi all’app si fermano finché non la pubblichi con il nuovo indirizzo: tieni pronta la pubblicazione.</p>
   <div className="row mt"><button type="button" className="btn primary" disabled={busy} onClick={()=>void send(false)}>{busy?'Cambio in corso…':'Cambia indirizzo'}</button></div>
  </div>}
  {error&&<p className="error mt" role="alert">{error}</p>}
 </div>;
}
