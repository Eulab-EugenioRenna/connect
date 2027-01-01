// Strumenti della prova: database, API di n8n e di Connect, comandi al provider simulato e al proxy.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import pg from 'pg';

export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function until(label,fn,timeout=90000,interval=500){
 const end=Date.now()+timeout;let last;
 while(Date.now()<end){try{const value=await fn();if(value)return value;}catch(e){last=e;}await sleep(interval);}
 throw new Error(`Tempo scaduto: ${label}${last?` (${last.message})`:''}`);
}
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
export const q=async(sql,params=[])=>(await pool.query(sql,params)).rows;
export const closeDb=()=>pool.end();

export async function call(url,{method='GET',body,headers={}}={}){
 const r=await fetch(url,{method,headers:{...body===undefined?{}:{'content-type':'application/json'},...headers},body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
 const text=await r.text();let parsed=text;try{parsed=JSON.parse(text);}catch{}
 return {status:r.status,body:parsed,headers:r.headers};
}
const ok=(r,what)=>{assert(r.status>=200&&r.status<300,`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0,400)}`);return r.body;};

export const provider={
 state:async()=>(await call('http://runner:4000/')).body,
 sent:async()=>(await provider.state()).calls,
 inbound:async(chatId,text=`messaggio di prova ${randomUUID().slice(0,8)}`)=>(await call('http://runner:4000/inbound',{method:'POST',body:{chatId,text}})).body,
 ack:async(id,to,ack)=>call('http://runner:4000/ack',{method:'POST',body:{id,to,ack}}),
 hold:async on=>call('http://runner:4000/hold',{method:'POST',body:{on}})
};
export const proxy={
 log:async()=>(await call('http://proxy:8081/')).body,
 reset:async()=>call('http://proxy:8081/',{method:'DELETE'}),
 loseNextAnswer:async(host,path)=>call('http://proxy:8081/fault',{method:'POST',body:{host,method:'POST',path}})
};

const STATE='/state/state.json';
export const state=await readFile(STATE,'utf8').then(JSON.parse,()=>({}));
export const saveState=()=>writeFile(STATE,JSON.stringify(state));

export async function n8n(method,path,body){
 const r=await call('http://n8n:5678'+path,{method,body,headers:{'browser-id':'eulab-e2e',...state.cookie?{cookie:state.cookie}:{}}});
 const cookie=r.headers.getSetCookie().find(c=>c.startsWith('n8n-auth='));
 if(cookie)state.cookie=cookie.split(';')[0];
 return r;
}
export const rest=async(method,path,body)=>{const value=ok(await n8n(method,path,body),`n8n ${method} ${path}`);return value?.data??value;};

export async function admin(method,path,body){
 const {token}=(await call('http://identity:8080/mint')).body;
 return ok(await call('https://connect.e2e.test'+path,{method,body,headers:{authorization:'Bearer '+token}}),`Connect ${method} ${path}`);
}

export const workflow=id=>rest('GET','/rest/workflows/'+id);
export async function save(wf){return rest('PATCH',`/rest/workflows/${wf.id}?forceSave=true`,{name:wf.name,nodes:wf.nodes,connections:wf.connections,settings:wf.settings,pinData:wf.pinData||{},versionId:wf.versionId});}
// Da n8n 2 in poi attivazione e disattivazione hanno effetto poco dopo la risposta: si aspetta l'effetto,
// cioè la sottoscrizione in Connect creata o rimossa per i workflow con il Trigger EULAB.
const hasTrigger=wf=>wf.nodes.some(n=>n.type==='n8n-nodes-eulab-connect.eulabConnectTrigger'&&!n.disabled);
const subscriptionCount=async()=>(await q('SELECT count(*)::int AS n FROM n8n_subscriptions WHERE connection_id=$1 AND deleted_at IS NULL',[state.connection]))[0].n;
export async function activate(id){
 const wf=await workflow(id),before=await subscriptionCount();
 const r=await n8n('POST',`/rest/workflows/${id}/activate`,{versionId:wf.versionId});
 // n8n 1.x non ha /activate: si attiva con PATCH.
 if(r.status===404)await rest('PATCH','/rest/workflows/'+id,{active:true,versionId:wf.versionId});
 else ok(r,'attivazione '+wf.name);
 const after=await workflow(id);assert(after.active||after.activeVersionId,`«${wf.name}» non risulta attivo`);
 if(hasTrigger(wf))await until('sottoscrizione creata',async()=>await subscriptionCount()>before,30000,200);
}
export async function deactivate(id){
 const wf=await workflow(id),before=await subscriptionCount();
 const r=await n8n('POST',`/rest/workflows/${id}/deactivate`,{});
 if(r.status===404)await rest('PATCH','/rest/workflows/'+id,{active:false,versionId:wf.versionId});
 else ok(r,'disattivazione '+id);
 if(hasTrigger(wf)&&(wf.active||wf.activeVersionId))await until('sottoscrizione rimossa',async()=>await subscriptionCount()<before,30000,200);
}
/** Chiama un webhook di produzione appena attivato, aspettando che n8n l'abbia registrato. */
export async function webhook(path,options){
 return until('webhook registrato: '+path,async()=>{
  const r=await call('https://n8n.e2e.test/webhook/'+path,options);
  return !(r.status===404&&/not registered/.test(r.body?.message??''))&&r;
 },30000,200);
}

/** I dati delle esecuzioni sono salvati in formato «flatted»: i riferimenti sono indici in stringa. */
export function unflatten(text){
 const input=JSON.parse(text),done=new Array(input.length);
 const get=i=>{
  if(done[i]!==undefined)return done[i];
  const v=input[i];if(typeof v!=='object'||v===null)return done[i]=v;
  const out=done[i]=Array.isArray(v)?[]:{};
  for(const k in v)out[k]=typeof v[k]==='string'?get(Number(v[k])):v[k];
  return out;
 };
 return get(0);
}
export async function executions(workflowId){
 const data=await rest('GET',`/rest/executions?filter=${encodeURIComponent(JSON.stringify({workflowId}))}&limit=100`);
 return data.results??data;
}
export async function executionData(id){
 const run=await rest('GET','/rest/executions/'+id);
 return {status:run.status,result:unflatten(run.data).resultData};
}
/** Uscite di un nodo in tutte le esecuzioni concluse del workflow. */
export async function outputs(workflowId,node){
 const items=[];
 for(const e of await executions(workflowId)){
  if(!e.stoppedAt)continue;
  for(const run of (await executionData(e.id)).result.runData?.[node]??[])items.push(...(run.data?.main?.[0]??[]).map(i=>i.json));
 }
 return items;
}

const credentialRef=()=>({eulabConnectApi:{id:state.credential,name:'EULAB Connect (prova)'}});
export const withCredential=wf=>{for(const n of wf.nodes)if(n.type.startsWith('n8n-nodes-eulab-connect.'))n.credentials=credentialRef();return wf;};

/** Un workflow usa e getta «Webhook → nodi EULAB Connect», per provare una singola operazione. */
export async function operation(steps,input={},{errorOutput=false}={}){
 const path='op-'+randomUUID(),names=['Prova',...steps.map((_,i)=>'Passo '+(i+1))];
 const nodes=[{id:randomUUID(),name:'Prova',type:'n8n-nodes-base.webhook',typeVersion:2,position:[0,0],webhookId:randomUUID(),parameters:{httpMethod:'POST',path,responseMode:'lastNode',responseData:'allEntries',options:{}}},
  ...steps.map((parameters,i)=>({id:randomUUID(),name:names[i+1],type:'n8n-nodes-eulab-connect.eulabConnect',typeVersion:1,position:[220*(i+1),0],onError:errorOutput?'continueErrorOutput':'continueRegularOutput',parameters}))];
 const connections=Object.fromEntries(names.slice(0,-1).map((n,i)=>[n,{main:[[{node:names[i+1],type:'main',index:0}]]}]));
 // Con l'uscita di errore risponde il nodo collegato a quella uscita: se l'errore andasse su «riuscito» non partirebbe.
 if(errorOutput){
  nodes.push({id:randomUUID(),name:'Errore',type:'n8n-nodes-base.noOp',typeVersion:1,position:[220*(steps.length+1),120],parameters:{}});
  connections[names.at(-1)]={main:[[],[{node:'Errore',type:'main',index:0}]]};
 }
 const wf=await rest('POST','/rest/workflows',withCredential({name:'Prova · '+path,nodes,connections,settings:{executionOrder:'v1'},active:false}));
 await activate(wf.id);
 try{return ok(await webhook(path,{method:'POST',body:input}),'webhook di prova');}
 finally{await deactivate(wf.id);}
}
export const send=(chatId,text,extra={})=>({resource:'message',operation:'send',replyOnly:false,chatId,text,additionalFields:extra});

/** «Esegui workflow» dall'editor: parte dal trigger indicato, usa i dati fissati (pinData) e non attiva nulla. */
export async function manualRun(id,trigger){
 const wf=await workflow(id);
 // n8n 1.x vuole il workflow nel corpo; le versioni successive lo leggono dal database.
 let r=await n8n('POST',`/rest/workflows/${id}/run`,{workflowData:wf,triggerToStartFrom:{name:trigger}});
 if(r.status>=400)r=await n8n('POST',`/rest/workflows/${id}/run`,{triggerToStartFrom:{name:trigger}});
 ok(r,'esecuzione manuale di '+wf.name);
}
