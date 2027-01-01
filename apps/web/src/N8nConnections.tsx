import React,{useEffect,useMemo,useState} from 'react';
import type {ConnectBrowser,WhatsAppArchive} from '../../../packages/sdk/src/browser';
import {authorName,canBill,canRead,createConnectionBody,NO_BILLING,NO_READ,phone,type BillingChoice,type Connection,type ReadChoice} from './n8n-connection-data';
import {N8nNumber} from './N8nNumber';

/**
 * Integrazioni → n8n (EUL-2362, specifica EUL-2358 §6–§7).
 * Una «Connessione n8n» lega una persona, un'installazione e un numero a una stringa di connessione
 * (base64 di {apiUrl, connectionId, secret}) da incollare nella credenziale del nodo n8n.
 * Il contratto admin è `/v1/admin/n8n-connections` (GET, POST, DELETE /:id, POST /:id/rotate).
 * Finché il backend (figli 1–3) non è in main l'endpoint risponde 404: la pagina passa ai dati simulati e lo dice.
 */
type Row=Record<string,any>;
type Subscription={id:string;installationId:string;url:string;enabled:boolean;events?:string[]};
type Delivery={id:string;installationId:string;state:string;attempts:number;status:number|null;event?:string;at?:string|null};
type Issued={connectionId:string;connectionString:string;expiresAt:string|null;rotated:boolean;archiveNumber:string|null};

const DAY=86400000;
const stamp=(v:string|null|undefined)=>v?new Date(v).toLocaleString('it-IT',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
const day=(v:string|null)=>v?new Date(v).toLocaleDateString('it-IT',{day:'2-digit',month:'short',year:'numeric'}):'Nessuna scadenza';
const expiryDays=[['30','30 giorni'],['90','90 giorni (consigliato)'],['180','180 giorni'],['365','1 anno']];

function status(c:Connection,now=Date.now()):[string,string]{
 if(c.revokedAt)return ['Revocata','red'];
 if(c.expiresAt){const left=new Date(c.expiresAt).getTime()-now;if(left<=0)return ['Scaduta','red'];if(left<=14*DAY)return ['In scadenza','amber'];}
 return ['Attiva','green'];
}
const isLive=(c:Connection)=>!c.revokedAt&&(!c.expiresAt||new Date(c.expiresAt).getTime()>Date.now());
const b64=(value:object)=>{const bytes=new TextEncoder().encode(JSON.stringify(value));let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s);};
const randomSecret=()=>{const a=new Uint8Array(24);crypto.getRandomValues(a);return Array.from(a,x=>x.toString(16).padStart(2,'0')).join('');};
const apiUrl=()=>window.EULAB_CONFIG.apiUrl||location.origin;

/** Dati simulati: servono finché i figli 1–3 non sono in main, e per gli screenshot. */
const sim={
 connections:null as Connection[]|null,
 init(installations:Row[]){
  if(this.connections)return this.connections;
  const i=installations[0]?.id||'installazione-demo',j=installations[1]?.id||i,now=Date.now();
  return this.connections=[
   {id:'c-sim-1',installationId:i,archiveId:'a-sim-1',number:'+393331112233',createdAt:new Date(now-40*DAY).toISOString(),expiresAt:new Date(now+50*DAY).toISOString(),lastUsedAt:new Date(now-12*60000).toISOString(),revokedAt:null,actor:'Eugenio'},
   {id:'c-sim-2',installationId:j,archiveId:'a-sim-2',number:'+393474445566',createdAt:new Date(now-80*DAY).toISOString(),expiresAt:new Date(now+9*DAY).toISOString(),lastUsedAt:new Date(now-3*DAY).toISOString(),revokedAt:null,actor:'Eugenio'},
   {id:'c-sim-3',installationId:i,archiveId:'a-sim-1',number:'+393331112233',createdAt:new Date(now-120*DAY).toISOString(),expiresAt:new Date(now-30*DAY).toISOString(),lastUsedAt:null,revokedAt:new Date(now-31*DAY).toISOString(),actor:'Eugenio'},
  ];
 },
 subscriptions(list:Connection[]):Subscription[]{const seen=new Set<string>(),live=list.filter(isLive).filter(c=>!seen.has(c.installationId)&&!!seen.add(c.installationId));return live.flatMap((c,k)=>[{id:`s-sim-${k}a`,installationId:c.installationId,url:`https://n8n.studio-rossi.example/webhook/${k?'ordini':'messaggi'}-whatsapp`,enabled:true,events:['message.received','message.interactive_response']},{id:`s-sim-${k}b`,installationId:c.installationId,url:'https://n8n.studio-rossi.example/webhook/esito-invii',enabled:k===0,events:['message.sent','message.ack']}]);},
 deliveries(list:Connection[]):Delivery[]{const first=list.find(isLive);if(!first)return [];const now=Date.now();return [['message.received','delivered',1,200,2],['message.ack','delivered',1,200,6],['message.received','retrying',2,502,19],['message.sent','delivered',1,204,47],['message.received','failed',5,0,130]].map(([event,state,attempts,code,min],k)=>({id:`d-sim-${k}`,installationId:first.installationId,state:state as string,attempts:attempts as number,status:code?code as number:null,event:event as string,at:new Date(now-(min as number)*60000).toISOString()}));},
};
const deliveryState=(v:string):[string,string]=>({delivered:['Consegnata','green'],pending:['In coda','amber'],retrying:['Nuovo tentativo','amber'],failed:['Fallita','red'],cancelled:['Annullata','red']} as Record<string,[string,string]>)[v]||[v,'blue'];

export function N8nConnections({sdk,installations,customers,identities}:{sdk:ConnectBrowser;installations:Row[];customers:Row[];identities:Row[]}){
 const [connections,setConnections]=useState<Connection[]|null>(null),[simulated,setSimulated]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [installationId,setInstallationId]=useState(''),[archives,setArchives]=useState<WhatsAppArchive[]>([]),[archiveId,setArchiveId]=useState(''),[days,setDays]=useState('90'),[consent,setConsent]=useState(false);
 const [read,setRead]=useState<ReadChoice>(NO_READ),[readEnabled,setReadEnabled]=useState(false);
 const [billing,setBilling]=useState<BillingChoice>(NO_BILLING);
 const [manual,setManual]=useState(false),[chosen,setChosen]=useState<WhatsAppArchive|null>(null);
 const [issued,setIssued]=useState<Issued|null>(null),[copied,setCopied]=useState(false),[saved,setSaved]=useState(false),[confirm,setConfirm]=useState<{id:string;kind:'rotate'|'revoke'}|null>(null);
 const [subs,setSubs]=useState<Subscription[]>([]),[deliveries,setDeliveries]=useState<Delivery[]>([]),[watchError,setWatchError]=useState('');
 const installationLabel=(id:string)=>{const i=installations.find(x=>x.id===id);if(!i)return id;const owner=customers.find(c=>c.id===i.customer_id)?.name;return `${i.domain}${i.base_path||''}${owner?' · '+owner:''}`;};

 async function load(){
  setError('');
  try{setConnections(await sdk.request<Connection[]>('/v1/admin/n8n-connections'));setSimulated(false);}
  catch(e){
   if((e as {status?:number}).status===404||(e as {status?:number}).status===501){setSimulated(true);setConnections([...sim.init(installations)]);}
   else{setError((e as Error).message);setConnections([]);}
  }
 }
 useEffect(()=>{void load();},[]);
 // La lettura si può scegliere solo se il server la permette (N8N_READ_ENABLED); nel dubbio resta non disponibile.
 useEffect(()=>{void sdk.request<Row>('/v1/admin/n8n-connections/settings').then(s=>setReadEnabled(s?.readEnabled===true)).catch(()=>setReadEnabled(false));},[]);

 // Numeri collegati dell'installazione scelta.
 useEffect(()=>{
  if(!simulated&&!manual)return;setArchives([]);setArchiveId('');if(!installationId)return;let alive=true;
  void sdk.whatsapp(installationId).archives().then(list=>{if(!alive)return;const items=list.length||!simulated?list:[{id:'a-sim-new',number:'393339998877',installation_id:installationId}];setArchives(items);if(items.length===1)setArchiveId(items[0].id);}).catch(e=>{if(!alive)return;if(simulated){setArchives([{id:'a-sim-new',number:'393339998877',installation_id:installationId}]);return;}setError((e as Error).message);});
  return()=>{alive=false;};
 },[installationId,simulated,manual]);

 // Sottoscrizioni webhook attive e ultime consegne: endpoint esistenti delle installazioni con una connessione attiva.
 const watched=useMemo(()=>[...new Set((connections||[]).filter(isLive).map(c=>c.installationId))],[connections]);
 useEffect(()=>{
  if(!connections)return;let alive=true;
  if(simulated){setSubs(sim.subscriptions(connections));setDeliveries(sim.deliveries(connections));setWatchError('');return;}
  void (async()=>{
   const s:Subscription[]=[],d:Delivery[]=[];let failed=0;
   await Promise.all(watched.map(async id=>{
    const root=`/v1/installations/${id}/whatsapp`;
    try{for(const w of await sdk.request<Row[]>(root+'/webhooks'))s.push({id:w.id,installationId:id,url:w.url,enabled:!!w.enabled});for(const x of (await sdk.request<Row[]>(root+'/deliveries')).slice(0,10))d.push({id:x.id,installationId:id,state:x.state,attempts:x.attempts,status:x.last_status??null,at:x.updated_at||x.created_at||null});}catch{failed++;}
   }));
   if(alive){setSubs(s);setDeliveries(d.sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,10));setWatchError(failed?`Non ho potuto leggere i webhook di ${failed} installazione/i.`:'');}
  })();
  return()=>{alive=false;};
 },[connections,simulated,watched.join(',')]);

 function present(connection:Row|null,result:Row,rotated:boolean,fallback:{archiveNumber:string|null}){
  const secret=result.secret??result.connection?.secret;
  const id=result.connection?.id??result.id??connection?.id;
  const string:string=result.connectionString??result.connection_string??(secret&&id?b64({apiUrl:apiUrl(),connectionId:id,secret}):'');
  if(!string)throw new Error('Il server non ha restituito la stringa di connessione.');
  setIssued({connectionId:id,connectionString:string,expiresAt:result.expiresAt??result.connection?.expiresAt??connection?.expiresAt??null,rotated,archiveNumber:fallback.archiveNumber});setCopied(false);setSaved(false);
 }
 async function create(){
  if(!installationId||!archiveId||!consent||(read.wanted&&!read.consent)||(billing.wanted&&!billing.consent))return;setBusy(true);setError('');
  const archive=manual||simulated?archives.find(a=>a.id===archiveId):chosen;
  try{
   if(simulated){
    const now=Date.now(),id='c-sim-'+(Math.random().toString(36).slice(2,8)),c:Connection={id,installationId,archiveId,number:phone(archive?.number),createdAt:new Date(now).toISOString(),expiresAt:new Date(now+Number(days)*DAY).toISOString(),lastUsedAt:null,revokedAt:null,actor:'Amministrazione EULAB',scopes:[...(read.wanted?['n8n.read']:[]),...(billing.wanted?['n8n.billing']:[])]};
    sim.connections=[c,...(sim.connections||[])];setConnections([...sim.connections]);present(c,{id,secret:randomSecret(),expiresAt:c.expiresAt},false,{archiveNumber:c.number});
   }else{
    const result=await sdk.request<Row>('/v1/admin/n8n-connections','POST',createConnectionBody(installationId,archiveId,days,consent,read,billing));
    present(null,result,false,{archiveNumber:phone(archive?.number)});await load();
   }
   setConsent(false);setRead(NO_READ);setBilling(NO_BILLING);if(manual||simulated)setArchiveId(archives.length===1?archiveId:'');
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 }
 async function rotate(c:Connection){
  setBusy(true);setError('');setConfirm(null);
  try{
   if(simulated){const expiresAt=new Date(Date.now()+90*DAY).toISOString();sim.connections=(sim.connections||[]).map(x=>x.id===c.id?{...x,expiresAt,lastUsedAt:null}:x);setConnections([...sim.connections]);present(c,{id:c.id,secret:randomSecret(),expiresAt},true,{archiveNumber:c.number});}
   else{const result=await sdk.request<Row>(`/v1/admin/n8n-connections/${encodeURIComponent(c.id)}/rotate`,'POST',{});present(c,{...result,id:result.id??c.id},true,{archiveNumber:c.number});await load();}
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 }
 async function revoke(c:Connection){
  setBusy(true);setError('');setConfirm(null);
  try{
   if(simulated){sim.connections=(sim.connections||[]).map(x=>x.id===c.id?{...x,revokedAt:new Date().toISOString()}:x);setConnections([...sim.connections]);}
   else{await sdk.request(`/v1/admin/n8n-connections/${encodeURIComponent(c.id)}`,'DELETE');await load();}
   if(issued?.connectionId===c.id)setIssued(null);setNotice('Connessione revocata: n8n non può più inviare né ricevere.');setTimeout(()=>setNotice(''),4000);
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 }
 async function copy(){
  if(!issued)return;
  try{await navigator.clipboard.writeText(issued.connectionString);}
  catch{const t=document.getElementById('n8n-string') as HTMLTextAreaElement|null;t?.select();document.execCommand('copy');}
  setCopied(true);
 }

 if(!connections)return error?<div className="error">{error}</div>:<div className="loading">Carico le connessioni n8n…</div>;
 const canCreate=!!installationId&&!!archiveId&&consent&&(!read.wanted||read.consent)&&(!billing.wanted||billing.consent)&&!busy;
 return <>
  {simulated&&<div className="notice" role="status"><strong>Dati simulati.</strong> Il servizio delle connessioni n8n non è ancora attivo su questo server: ciò che vedi e crei qui è di prova, non esiste nulla in Connect e la stringa generata non funziona in n8n.</div>}
  {error&&<div role="alert" className="error">{error}</div>}
  {notice&&<div className="success" role="status">{notice}</div>}

  {issued&&<section className="card mt" aria-labelledby="n8n-issued">
   <div className="row between"><div><h2 id="n8n-issued">{issued.rotated?'Nuova stringa di connessione':'Connessione creata'}</h2><p className="muted mt-title">{phone(issued.archiveNumber)} · valida fino al {day(issued.expiresAt)}</p></div><span className="badge amber"><span className="dot"/>Visibile una sola volta</span></div>
   <p className="small mt">Copiala adesso e incollala nella credenziale «EULAB Connect» di n8n. Chiusa questa schermata non si potrà più rivedere: se la perdi dovrai ruotarla.{issued.rotated&&' La stringa precedente non funziona più.'}</p>
   <div className="field mt"><label htmlFor="n8n-string">Stringa di connessione</label><textarea id="n8n-string" className="code" readOnly rows={4} value={issued.connectionString} onFocus={e=>e.currentTarget.select()}/></div>
   <div className="card-foot"><button className="btn" onClick={()=>void copy()}>{copied?'Copiata ✓':'Copia stringa'}</button>
    <label className="wa-check"><input type="checkbox" checked={saved} onChange={e=>setSaved(e.target.checked)}/>L’ho copiata e salvata in n8n</label>
    <button className="btn primary" disabled={!saved} onClick={()=>setIssued(null)}>Chiudi e nascondi</button></div>
  </section>}

  <section className="card mt" aria-labelledby="n8n-new">
   <h2 id="n8n-new">Nuova connessione</h2>
   <p className="muted mt-title">Scegli un WhatsApp già collegato o collegane uno nuovo, poi incolla la stringa in n8n. n8n riceve gli eventi del numero e può inviare messaggi da quel numero, con gli stessi limiti di licenza e ruolo di una persona.</p>
   <form className="mt" onSubmit={e=>{e.preventDefault();void create();}}>
    {simulated||manual?<div className="field-grid">
     <div className="field"><label htmlFor="n8n-installation">Installazione</label><select id="n8n-installation" value={installationId} onChange={e=>setInstallationId(e.target.value)}><option value="">Seleziona un’installazione</option>{installations.map(i=><option key={i.id} value={i.id}>{installationLabel(i.id)}</option>)}</select></div>
     <div className="field"><label htmlFor="n8n-archive">Numero WhatsApp</label><select id="n8n-archive" value={archiveId} disabled={!installationId||!archives.length} onChange={e=>setArchiveId(e.target.value)}><option value="">{!installationId?'Prima scegli l’installazione':archives.length?'Seleziona un numero':'Nessun numero collegato'}</option>{archives.map(a=><option key={a.id} value={a.id}>{phone(a.number)}</option>)}</select></div>
    </div>:<N8nNumber sdk={sdk} onChoose={(installation,archive)=>{setInstallationId(installation);setArchiveId(archive?.id||'');setChosen(archive);}}/>}
    {!simulated&&<p className="mt"><button type="button" className="btn ghost" onClick={()=>{setManual(!manual);setInstallationId('');setArchiveId('');setChosen(null);}}>{manual?'Torna ai tuoi WhatsApp':'Il numero è di un’attività, non tuo?'}</button></p>}
    <div className="field-grid">
     <div className="field"><label htmlFor="n8n-days">Scadenza</label><select id="n8n-days" value={days} onChange={e=>setDays(e.target.value)}>{expiryDays.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></div>
    </div>
    <fieldset className="wa-choose mt"><legend>Consenso al trattamento dei dati</legend>
     <p className="small">I messaggi e i numeri di telefono di questo WhatsApp (contenuto delle chat, nomi e numeri dei contatti) verranno inviati al server n8n in cui incollerai la stringa. Da quel momento restano anche nei log delle esecuzioni di n8n, secondo le sue impostazioni. Se il server non è tuo, chi lo gestisce potrà leggerli: il titolare del trattamento deve esserne informato.</p>
     <label className="wa-check"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>Ho capito e autorizzo l’invio di messaggi e numeri di questo WhatsApp al mio server n8n</label>
    </fieldset>
    <fieldset className="wa-choose mt"><legend>Lettura delle conversazioni (facoltativa)</legend>
     <label className="wa-check"><input type="checkbox" checked={read.wanted} disabled={!readEnabled} onChange={e=>setRead({wanted:e.target.checked,consent:false})}/>Permetti a n8n di leggere le conversazioni di questo numero (sola lettura)</label>
     {!readEnabled&&<p className="small muted">La lettura è spenta su questo server. Si accende con la variabile <code>N8N_READ_ENABLED=true</code>.</p>}
     {read.wanted&&<>
      <p className="small mt">Oltre ai messaggi nuovi, n8n potrà leggere <strong>anche lo storico</strong> già salvato in Connect per questo numero: elenco delle chat private e di gruppo, nomi, numeri e testo dei messaggi, di tutte le persone che hanno scritto o ricevuto. Niente foto, audio o documenti, e nessuna modifica. Serve il diritto «leggere WhatsApp» di chi crea la connessione e ogni lettura finisce nel registro operazioni. Il titolare del trattamento deve saperlo.</p>
      <label className="wa-check"><input type="checkbox" checked={read.consent} onChange={e=>setRead({wanted:true,consent:e.target.checked})}/>Ho capito e autorizzo il mio server n8n a leggere le conversazioni di questo WhatsApp</label>
     </>}
    </fieldset>
    <fieldset className="wa-choose mt"><legend>Licenze e pagamenti (facoltativi)</legend>
     <label className="wa-check"><input type="checkbox" checked={billing.wanted} onChange={e=>setBilling({wanted:e.target.checked,consent:false})}/>Avvisa n8n quando cambia un abbonamento</label>
     {billing.wanted&&<>
      <p className="small mt">n8n riceverà ogni cambio di abbonamento di <strong>tutti i clienti, di tutte le app</strong>, non solo di questa installazione: codice del cliente e dell’azienda, piano, stato, scadenza e importo dell’ultimo pagamento. Nessun dato di carta. Serve essere amministratore di Connect: se chi crea la connessione smette di esserlo, gli avvisi si fermano.</p>
      <label className="wa-check"><input type="checkbox" checked={billing.consent} onChange={e=>setBilling({wanted:true,consent:e.target.checked})}/>Ho capito e autorizzo l’invio degli abbonamenti di tutti i clienti al mio server n8n</label>
     </>}
    </fieldset>
    <div className="card-foot"><button className="btn primary" disabled={!canCreate}>{busy?'Creazione…':'Crea connessione'}</button></div>
   </form>
  </section>

  <section className="card mt people-table" aria-labelledby="n8n-list">
   <h2 id="n8n-list">Connessioni</h2>
   <p className="muted mt-title">La stringa non si può rivedere. «Ruota» ne crea una nuova e disattiva subito la vecchia; «Revoca» chiude la connessione.</p>
   <div className="table-wrap mt"><table><thead><tr><th>Numero e installazione</th><th>Stato</th><th>Scadenza</th><th>Ultimo uso</th><th/></tr></thead><tbody>
    {connections.map(c=>{const [text,tone]=status(c),pending=confirm?.id===c.id?confirm.kind:null,author=authorName(c.actor,identities);return <tr key={c.id}>
     <td className="title-cell">{phone(c.number)}<small>{installationLabel(c.installationId)}</small>{canRead(c)&&<small className="feature-desc">Legge anche le conversazioni</small>}{canBill(c)&&<small className="feature-desc">Riceve gli abbonamenti di tutti i clienti</small>}{author&&<small className="feature-desc">Creata da {author} · {day(c.createdAt)}</small>}</td>
     <td data-label="Stato"><span className={`badge ${tone}`}><span className="dot"/>{text}</span></td>
     <td data-label="Scadenza">{c.revokedAt?<>Revocata il {day(c.revokedAt)}</>:day(c.expiresAt)}</td>
     <td data-label="Ultimo uso">{c.lastUsedAt?stamp(c.lastUsedAt):'Mai usata'}</td>
     <td><div className="table-actions">{c.revokedAt?null:pending?<>
       <span className="small muted">{pending==='rotate'?'La stringa attuale smette di funzionare.':'n8n perde l’accesso subito.'}</span>
       <button className={`btn ${pending==='revoke'?'danger':'primary'}`} disabled={busy} onClick={()=>void(pending==='rotate'?rotate(c):revoke(c))}>{pending==='rotate'?'Sì, ruota':'Sì, revoca'}</button>
       <button className="btn ghost" onClick={()=>setConfirm(null)}>Annulla</button></>:<>
       <button className="btn" disabled={busy} onClick={()=>setConfirm({id:c.id,kind:'rotate'})}>Ruota</button>
       <button className="btn danger" disabled={busy} onClick={()=>setConfirm({id:c.id,kind:'revoke'})}>Revoca</button></>}</div></td></tr>;})}
   </tbody></table>{!connections.length&&<p className="empty">Nessuna connessione. Creane una qui sopra per collegare n8n.</p>}</div>
  </section>

  <section className="card mt people-table" aria-labelledby="n8n-subs">
   <h2 id="n8n-subs">Sottoscrizioni webhook attive</h2>
   <p className="muted mt-title">Gli indirizzi a cui Connect invia gli eventi dei numeri collegati. Il nodo Trigger di n8n li registra da solo quando il workflow si attiva.</p>
   {watchError&&<p className="small muted mt">{watchError}</p>}
   <div className="table-wrap mt"><table><thead><tr><th>Indirizzo</th><th>Installazione</th><th>Eventi</th><th>Stato</th></tr></thead><tbody>
    {subs.map(s=><tr key={s.id}><td className="title-cell"><span className="feature-code">{s.url}</span></td><td data-label="Installazione">{installationLabel(s.installationId)}</td><td data-label="Eventi">{s.events?.length?s.events.map(x=><div className="feature-code" key={x}>{x}</div>):<small className="feature-desc">Tutti</small>}</td><td><span className={`badge ${s.enabled?'green':'amber'}`}><span className="dot"/>{s.enabled?'Attiva':'Disabilitata'}</span></td></tr>)}
   </tbody></table>{!subs.length&&<p className="empty">Nessuna sottoscrizione attiva.</p>}</div>
  </section>

  <section className="card mt people-table" aria-labelledby="n8n-deliveries">
   <h2 id="n8n-deliveries">Ultime consegne</h2>
   <p className="muted mt-title">Gli ultimi 10 eventi inviati ai webhook, con l’esito e il numero di tentativi.</p>
   <div className="table-wrap mt"><table><thead><tr><th>Quando</th><th>Evento</th><th>Esito</th><th>Tentativi</th><th>HTTP</th></tr></thead><tbody>
    {deliveries.map(d=>{const [text,tone]=deliveryState(d.state);return <tr key={d.id}><td className="title-cell">{d.at?stamp(d.at):'—'}<small>{installationLabel(d.installationId)}</small></td><td data-label="Evento"><span className="feature-code">{d.event||'—'}</span></td><td data-label="Esito"><span className={`badge ${tone}`}><span className="dot"/>{text}</span></td><td data-label="Tentativi">{d.attempts}</td><td data-label="HTTP">{d.status||'—'}</td></tr>;})}
   </tbody></table>{!deliveries.length&&<p className="empty">Nessuna consegna recente.</p>}</div>
  </section>
 </>;
}
