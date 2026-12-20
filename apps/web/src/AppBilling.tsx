import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';

/** Vendita online di un'app (docs/PAGAMENTI.md): catalogo dichiarato dall'app, pubblicazione su Stripe, abbonamenti. */
type Price={code:string;cycle:'month'|'year';amount:number;currency:string;tax_behavior:string};
type Item={code:string;kind:'plan'|'addon';name:string;functions:string[];archived:boolean};
type Status={appId:string;enabled:boolean;mode:'test'|'live'|null;declared:{sourceVersion:number;declaredAt:string}|null;published:{mode:string;at:string}|null;publishError:string|null;upToDate:boolean;items:Item[];prices:Price[]};
type Subscription={id:string;customerName:string|null;localTenantId:string|null;status:string;access:boolean;plan:string|null;cycle:string|null;addons:string[];currentPeriodEnd:string|null;cancelAtPeriodEnd:boolean;version:number;activationState:string;activationError:string|null;updatedAt:string};

const euro=(cents:number)=>(cents/100).toLocaleString('it-IT',{style:'currency',currency:'EUR'});
const date=(v:string|null)=>v?new Date(v).toLocaleDateString('it-IT',{day:'2-digit',month:'short',year:'numeric'}):'—';
const statusLabel:Record<string,string>={active:'Attivo',trialing:'In prova',past_due:'Pagamento in ritardo',canceled:'Disdetto',unpaid:'Non pagato',incomplete:'In attesa',incomplete_expired:'Scaduto',paused:'In pausa'};

export function AppBilling({sdk,appId}:{sdk:ConnectBrowser;appId:string}){
 const [status,setStatus]=useState<Status|null>(null),[subs,setSubs]=useState<Subscription[]>([]),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 async function load(){
  const [s,list]=await Promise.all([sdk.request<Status>(`/v1/applications/${appId}/billing`),sdk.request<Subscription[]>(`/v1/applications/${appId}/billing/subscriptions`)]);
  setStatus(s);setSubs(list);
 }
 useEffect(()=>{void load().catch(e=>setError((e as Error).message));},[appId]);
 async function run(fn:()=>Promise<string>){setBusy(true);setError('');setNotice('');try{setNotice(await fn());await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const publish=()=>run(async()=>{const r=await sdk.request<{published:boolean;reason?:string;mode?:string}>(`/v1/applications/${appId}/billing/publish`,'POST');return r.published?`Catalogo pubblicato su Stripe (${r.mode==='live'?'produzione':'prova'}).`:'Stripe è già allineato.';});
 const toggle=(enabled:boolean)=>run(async()=>{await sdk.request(`/v1/applications/${appId}/billing/settings`,'PUT',{enabled});return enabled?'Vendita online accesa: i clienti possono pagare dall’app.':'Vendita online spenta: nessun nuovo pagamento.';});
 const retry=(id:string)=>run(async()=>{const r=await sdk.request<{activationState:string}>(`/v1/applications/${appId}/billing/subscriptions/${id}/sync`,'POST');return r.activationState==='done'?'Attivazione completata: il prodotto riceve l’evento.':'Ancora bloccata: controlla la pratica in Attivazioni e migrazioni.';});
 if(!status)return error?<div className="error">{error}</div>:<p className="small muted">Caricamento…</p>;
 const priceOf=(code:string,cycle:string)=>status.prices.find(p=>p.code===code&&p.cycle===cycle);
 const stripe=status.mode==='live'?'Stripe in produzione':status.mode==='test'?'Stripe in prova':'Stripe non configurato';
 return <div className="stack">
  <p className="small muted">I piani li dichiara l’app nella stessa matrice delle funzioni. Connect li pubblica su Stripe, incassa e dà licenza e funzioni a chi paga.</p>
  <div className="row between" style={{flexWrap:'wrap'}}>
   <div className="row" style={{flexWrap:'wrap'}}>
    <span className={'badge '+(status.mode?'green':'amber')}><span className="dot"/>{stripe}</span>
    <span className={'badge '+(status.upToDate?'green':'amber')}>{!status.declared?'Nessun piano dichiarato':status.upToDate?'Stripe allineato':'Da pubblicare'}</span>
   </div>
   <label className="row small">Vendita online<span className="switch"><input type="checkbox" aria-label="Vendita online" checked={status.enabled} disabled={busy} onChange={e=>void toggle(e.target.checked)}/><span className="track"/></span></label>
  </div>
  {status.publishError&&<div className="notice warning">Ultima pubblicazione non riuscita: {status.publishError}</div>}
  {status.declared?<div className="table-wrap"><table><thead><tr><th>Piano</th><th>Mensile</th><th>Annuale</th><th>Funzioni</th></tr></thead><tbody>
   {status.items.map(i=><tr key={i.code}><td className="title-cell">{i.name}<small>{i.kind==='addon'?'Componente aggiuntivo':'Piano'} · <span className="feature-code">{i.code}</span>{i.archived?' · archiviato':''}</small></td>
    <td>{priceOf(i.code,'month')?euro(priceOf(i.code,'month')!.amount):'—'}</td><td>{priceOf(i.code,'year')?euro(priceOf(i.code,'year')!.amount):'—'}</td>
    <td><span className="feature-desc">{i.functions.join(', ')||'—'}</span></td></tr>)}
   {!status.items.length&&<tr><td colSpan={4} className="empty">Dichiarato dall’app (v{status.declared.sourceVersion}), non ancora pubblicato su Stripe.</td></tr>}
  </tbody></table></div>:<div className="empty">L’app non dichiara ancora piani. Va aggiunta la sezione <code>billing</code> alla sua matrice (schemaVersion 2).</div>}
  {status.declared&&!status.upToDate&&status.mode&&<div className="row"><button className="btn primary" disabled={busy} onClick={()=>void publish()}>{status.mode==='live'?'Pubblica su Stripe (produzione)':'Pubblica su Stripe'}</button></div>}
  <div>
   <h3>Abbonamenti</h3>
   {subs.length?<div className="table-wrap mt"><table><thead><tr><th>Cliente</th><th>Piano</th><th>Stato</th><th>Rinnovo</th><th></th></tr></thead><tbody>
    {subs.map(s=><tr key={s.id}><td className="title-cell">{s.customerName||'In attivazione'}<small>{s.localTenantId||'—'}</small></td>
     <td>{s.plan?`${s.plan} · ${s.cycle==='year'?'annuale':'mensile'}`:'—'}{s.addons.length>0&&<small className="feature-desc">+ {s.addons.join(', ')}</small>}</td>
     <td><span className={'badge '+(s.access?'green':'red')}>{statusLabel[s.status]||s.status}</span>{s.cancelAtPeriodEnd&&<small className="feature-desc">Disdetto, finisce alla scadenza</small>}{s.activationState==='needs_admin'&&<small className="feature-desc">Attivazione ferma: {s.activationError}</small>}</td>
     <td>{date(s.currentPeriodEnd)}</td>
     <td>{s.activationState==='needs_admin'&&<button className="btn" disabled={busy} onClick={()=>void retry(s.id)}>Riprova</button>}</td></tr>)}
   </tbody></table></div>:<p className="small muted mt">Nessun abbonamento ancora.</p>}
  </div>
  {notice&&<div className="notice">{notice}</div>}{error&&<div className="error">{error}</div>}
 </div>;
}
