import React,{useEffect,useState} from 'react';
import type {ConnectBrowser} from '../../../packages/sdk/src/browser';

type Overview={mode:'live'|'test'|null;configured:{secretKey:boolean;webhookSecret:boolean;portal:boolean};webhookUrl:string;stripeError:string|null;
 stripe:null|{account:{id:string;name:string;chargesEnabled:boolean;payoutsEnabled:boolean;country:string;currency:string};webhook:null|{id:string;status:string;events:number;apiVersion:string|null};webhookError:string|null};
 lastEvent:null|{type:string;receivedAt:string;processedAt:string|null;error:string|null};events:{total:number;errors:number;today:number};
 apps:{appId:string;name:string;enabled:boolean;declared:boolean;publishedAt:string|null;publishedMode:string|null;publishError:string|null;upToDate:boolean;plans:number;addons:number;fromMonthly:number|null;currency:string|null;active:number}[];
 sales:{active:number;trialing:number;pastDue:number;canceled:number;needsAdmin:number;monthly:{currency:string;amount:number}[]};
 subscriptions:{id:string;appId:string;appName:string;customerName:string|null;status:string;access:boolean;plan:string|null;cycle:string|null;addons:string[];currentPeriodEnd:string|null;cancelAtPeriodEnd:boolean;activationState:string;createdAt:string;amount:number;currency:string|null}[]};

const money=(cents:number,currency='eur')=>(cents/100).toLocaleString('it-IT',{style:'currency',currency:currency.toUpperCase()});
const date=(v:string|null)=>v?new Date(v).toLocaleDateString('it-IT',{day:'2-digit',month:'short',year:'numeric'}):'—';
const when=(v:string)=>new Date(v).toLocaleString('it-IT',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
const statusLabel:Record<string,[string,string]>={active:['Attivo','green'],trialing:['In prova','green'],past_due:['Pagamento in ritardo','amber'],canceled:['Disdetto','red'],unpaid:['Non pagato','red'],incomplete:['In attesa','amber'],incomplete_expired:['Scaduto','red'],paused:['In pausa','amber']};

/** Pagamenti: la connessione con Stripe, i prodotti di ogni app e le vendite, in un posto solo. */
export function Payments({sdk,openApp}:{sdk:ConnectBrowser;openApp:(appId:string,name:string)=>void}){
 const [data,setData]=useState<Overview|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function load(){setBusy(true);setError('');try{setData(await sdk.request<Overview>('/v1/billing-admin/overview'));}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 useEffect(()=>{void load();},[]);
 if(!data)return error?<div className="error">{error}</div>:<div className="loading">Verifica di Stripe in corso…</div>;
 const s=data.stripe,checks:[string,boolean,string][]=[
  ['Chiave Stripe',data.configured.secretKey,data.mode==='live'?'Produzione: soldi veri':data.mode==='test'?'Modalità di prova':'Manca STRIPE_SECRET_KEY sul server'],
  ['Account Stripe',!!s?.account.chargesEnabled,s?`${s.account.name||s.account.id} · incassi ${s.account.chargesEnabled?'attivi':'non attivi'} · accrediti ${s.account.payoutsEnabled?'attivi':'non attivi'}`:data.stripeError||'Non verificato'],
  ['Webhook su Stripe',s?.webhook?.status==='enabled',s?.webhook?`Attivo, ${s.webhook.events} tipi di evento`:s?.webhookError||'Nessun webhook verso Connect su questo account'],
  ['Firma del webhook',data.configured.webhookSecret,data.configured.webhookSecret?'Configurata sul server':'Manca STRIPE_WEBHOOK_SECRET'],
  ['Portale clienti',data.configured.portal,data.configured.portal?'Portale di Connect (carta, fatture, disdetta)':'Usa il portale predefinito dell’account'],
  ['Eventi ricevuti',!!data.lastEvent&&!data.lastEvent.error,data.lastEvent?`Ultimo: ${data.lastEvent.type}, ${when(data.lastEvent.receivedAt)}${data.lastEvent.error?' · errore: '+data.lastEvent.error:''} · oggi ${data.events.today}${data.events.errors?` · con errore ${data.events.errors}`:''}`:'Ancora nessun evento da Stripe (arriva al primo pagamento)'],
 ];
 const allOk=checks.slice(0,5).every(c=>c[1]);
 return <>
  <section className="card">
   <div className="row between"><div><h2>Connessione Stripe</h2><p className="muted mt-title">Connect è l’unico punto collegato a Stripe: incassa per tutte le app e avvisa ognuna.</p></div>
    <div className="row"><span className={`badge ${data.mode==='live'?'green':data.mode==='test'?'amber':'red'}`}><span className="dot"/>{data.mode==='live'?'Live':data.mode==='test'?'Prova':'Spento'}</span><button className="btn" disabled={busy} onClick={()=>void load()}>{busy?'Verifica…':'Verifica ora'}</button></div></div>
   <div className="pay-checks mt">{checks.map(([label,ok,detail])=><div className="pay-check" key={label}><span className={'pay-dot '+(ok?'ok':'ko')} aria-hidden="true">{ok?'✓':'!'}</span><div><strong>{label}</strong><small className="muted">{detail}</small></div></div>)}</div>
   <p className="small muted mt">Indirizzo del webhook: <span className="feature-code">{data.webhookUrl}</span>{allOk?' · tutto pronto per incassare.':''}</p>
  </section>

  <div className="pay-kpis mt">
   <div className="pay-kpi"><span className="kicker">Entrate mensili</span><strong>{data.sales.monthly.length?data.sales.monthly.map(m=>money(m.amount,m.currency)).join(' + '):money(0)}</strong><small className="muted">Stimate dagli abbonamenti attivi</small></div>
   <div className="pay-kpi"><span className="kicker">Abbonamenti attivi</span><strong>{data.sales.active}</strong><small className="muted">{data.sales.trialing} in prova</small></div>
   <div className="pay-kpi"><span className="kicker">Pagamenti in ritardo</span><strong className={data.sales.pastDue?'warn':''}>{data.sales.pastDue}</strong><small className="muted">L’accesso resta finché Stripe riprova</small></div>
   <div className="pay-kpi"><span className="kicker">Da sistemare</span><strong className={data.sales.needsAdmin?'warn':''}>{data.sales.needsAdmin}</strong><small className="muted">Pagati ma attivazione da completare</small></div>
  </div>

  <section className="card mt"><h2>Prodotti in vendita</h2><p className="muted mt-title">I piani li dichiara ogni app; da qui si pubblicano su Stripe e si accende la vendita.</p>
   <div className="table-wrap mt"><table><thead><tr><th>App</th><th>Piani</th><th>Da</th><th>Stripe</th><th>Vendita</th><th>Clienti</th><th/></tr></thead><tbody>
    {data.apps.map(a=><tr key={a.appId}><td className="title-cell">{a.name}<small className="feature-code">{a.appId}</small></td>
     <td>{a.plans} piani{a.addons?` · ${a.addons} extra`:''}</td><td>{a.fromMonthly!=null?money(a.fromMonthly,a.currency||'eur')+'/mese':'—'}</td>
     <td><span className={`badge ${a.publishError?'red':a.upToDate?'green':'amber'}`}><span className="dot"/>{a.publishError?'Errore':a.upToDate?'Pubblicato':'Da pubblicare'}</span></td>
     <td><span className={`badge ${a.enabled?'green':'amber'}`}><span className="dot"/>{a.enabled?'Accesa':'Spenta'}</span></td>
     <td>{a.active}</td><td><div className="table-actions"><button className="btn" onClick={()=>openApp(a.appId,a.name)}>Gestisci</button></div></td></tr>)}
   </tbody></table>{!data.apps.length&&<p className="empty">Nessuna app ha ancora dichiarato piani. Un’app li aggiunge nella matrice delle funzioni (docs/PAGAMENTI.md).</p>}</div>
  </section>

  <section className="card mt"><h2>Vendite</h2>
   <div className="table-wrap mt"><table><thead><tr><th>Cliente</th><th>App</th><th>Piano</th><th>Importo</th><th>Stato</th><th>Rinnovo</th></tr></thead><tbody>
    {data.subscriptions.map(x=>{const st=statusLabel[x.status]||[x.status,'amber'];return <tr key={x.id}><td className="title-cell">{x.customerName||'Nuovo cliente'}<small>dal {date(x.createdAt)}</small></td><td>{x.appName}</td>
     <td>{x.plan||'—'}{x.addons.length?<small className="feature-desc"> + {x.addons.join(', ')}</small>:null}</td><td>{x.currency?money(x.amount,x.currency):'—'}{x.cycle?<small className="feature-desc">{x.cycle==='year'?'/anno':'/mese'}</small>:null}</td>
     <td><span className={`badge ${st[1]}`}><span className="dot"/>{st[0]}</span>{x.activationState==='needs_admin'&&<small className="feature-desc">Attivazione da completare</small>}</td>
     <td>{x.cancelAtPeriodEnd?'Termina il ':''}{date(x.currentPeriodEnd)}</td></tr>;})}
   </tbody></table>{!data.subscriptions.length&&<p className="empty">Ancora nessuna vendita.</p>}</div>
  </section>
 </>;
}
