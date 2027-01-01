#!/usr/bin/env node
// Prova end-to-end dell'integrazione n8n. Uso: node tests/n8n-e2e/run.mjs [versioni n8n…] [--keep]
// Costruisce API e nodo, avvia lo stack in una rete senza uscita, esegue gli scenari, ferma tutto.
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,rmSync,writeFileSync,readdirSync,chmodSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url)),repo=path.resolve(here,'../..'),tmp=path.join(here,'.tmp');
const pack=path.join(repo,'packages/n8n-nodes-eulab-connect');
const args=process.argv.slice(2),keep=args.includes('--keep');
const versions=args.filter(a=>!a.startsWith('--'));
if(!versions.length)versions.push('1.123.112','3.7.6');
const env={...process.env,PATH:process.env.PATH+':/usr/local/bin',
 E2E_DATA_KEY:randomBytes(32).toString('hex'),E2E_MIGRATION_KEY:randomBytes(32).toString('hex'),
 // I flussi PDG contengono i gruppi veri: restano fuori dal repository e si leggono soltanto.
 E2E_PDG_DIR:process.env.E2E_PDG_DIR||'/Volumes/EULAB/brain/.local/n8n-pdg'};

function run(command,argv,{cwd=repo,input,allowFail=false,timeout=900000}={}){
 const r=spawnSync(command,argv,{cwd,env,input,encoding:'utf8',timeout,maxBuffer:64*1024*1024});
 const output=(r.stdout||'')+(r.stderr||'');
 if(!allowFail&&r.status!==0)throw new Error(`${command} ${argv.join(' ')} → ${r.status??r.error?.message}\n${output.slice(-4000)}`);
 return {status:r.status,stdout:r.stdout||'',output};
}
const compose=(argv,options)=>run('docker',['compose','-f',path.join(here,'compose.yaml'),...argv],options);
const step=text=>console.log(`\n▶ ${text}`);
// Nessun gruppo o numero vero nei log: restano solo gli identificativi sintetici della prova.
const redact=text=>text.replace(/\b\d{8,}(?:-\d+)?@(g\.us|c\.us|lid)\b/g,(m)=>/^(120363000000000001|1555000000\d)@/.test(m)?m:'<omesso>@'+m.split('@')[1])
 .replace(/n8nc_[A-Za-z0-9_-]+/g,'n8nc_<omesso>').replace(/\u001b\[[0-9;]*m/g,'');

step('Costruzione di API, runner e nodo');
if(!existsSync(path.join(repo,'node_modules/typescript')))run('npm',['ci','--ignore-scripts','--no-audit','--no-fund']);
run('npx',['tsc','-p','apps/api/tsconfig.json']);
if(!existsSync(path.join(pack,'node_modules/@n8n/node-cli')))run('npm',['ci','--ignore-scripts','--no-audit','--no-fund'],{cwd:pack});
run('npm',['run','build'],{cwd:pack});
rmSync(tmp,{recursive:true,force:true});mkdirSync(path.join(tmp,'pkg'),{recursive:true});mkdirSync(path.join(tmp,'certs'));
run('npm',['pack','--pack-destination',path.join(tmp,'pkg')],{cwd:pack});

step('Certificati di prova (CA usa e getta)');
const certs=path.join(tmp,'certs');
writeFileSync(path.join(certs,'leaf.cnf'),'subjectAltName=DNS:n8n.e2e.test,DNS:connect.e2e.test\nextendedKeyUsage=serverAuth\n');
run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','3','-subj','/CN=EULAB e2e CA','-keyout','ca.key','-out','ca.pem'],{cwd:certs});
run('openssl',['req','-newkey','rsa:2048','-nodes','-subj','/CN=n8n.e2e.test','-keyout','server.key','-out','server.csr'],{cwd:certs});
run('openssl',['x509','-req','-in','server.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','3','-extfile','leaf.cnf','-out','server.pem'],{cwd:certs});
for(const f of readdirSync(certs))chmodSync(path.join(certs,f),0o644);
if(!existsSync(env.E2E_PDG_DIR)){env.E2E_PDG_DIR=path.join(tmp,'pdg-vuota');mkdirSync(env.E2E_PDG_DIR);console.log('Flussi PDG assenti: lo scenario S11 fallirà.');}

let failures=0;
for(const version of versions){
 env.N8N_VERSION=version;
 const report=[],note=text=>{console.log(text);report.push(text);};
 try{
  step(`n8n ${version}: avvio`);
  compose(['down','-v','--remove-orphans'],{allowFail:true});
  compose(['up','-d','--quiet-pull','postgres','redis','identity','llm','api','proxy','runner']);
  const installed=compose(['run','--rm','-T','install']).output;
  if(!installed.includes('n8n-nodes-eulab-connect'))throw new Error('Pacchetto non installato:\n'+installed);
  compose(['up','-d','--wait','n8n'],{timeout:600000});
  note(`# n8n ${version} · ${new Date().toISOString()}`);
  note('n8n --version: '+compose(['exec','-T','n8n','n8n','--version']).stdout.trim().split('\n').at(-1)+' · node '+compose(['exec','-T','n8n','node','--version']).stdout.trim());
  note('Immagine: '+run('docker',['image','inspect','n8nio/n8n:'+version,'--format','{{index .RepoDigests 0}}']).stdout.trim()+' · commit del repository '+run('git',['rev-parse','--short','HEAD']).stdout.trim());
  note('Installazione del pacchetto con npm in ~/.n8n/nodes (procedura di docs/N8N.md): riuscita');
  const egress=compose(['exec','-T','n8n','node','-e',"fetch('https://1.1.1.1',{signal:AbortSignal.timeout(5000)}).then(()=>console.log('APERTA'),()=>console.log('CHIUSA'))"]).stdout.trim();
  note('Uscita su Internet dal contenitore n8n: '+egress);
  if(egress!=='CHIUSA')throw new Error('La rete di prova esce su Internet: mi fermo');
  note(compose(['run','--rm','-T','driver','node','tests/n8n-e2e/setup.mjs']).stdout.trim());
  for(const [dir,label] of [['/flows/templates','template di examples/n8n'],['/flows/pdg','flussi PDG']]){
   const r=compose(['exec','-T','n8n','n8n','import:workflow','--separate','--input='+dir],{allowFail:true});
   note(`Import ${label}: ${r.output.match(/Successfully imported \d+ workflows?\.?/i)?.[0]??'FALLITO → '+r.output.slice(-600)}`);
  }
  const extra=process.env.E2E_ONLY?['-e','E2E_ONLY='+process.env.E2E_ONLY]:[];
  const scenarios=compose(['run','--rm','-T',...extra,'driver','node','tests/n8n-e2e/scenarios.mjs'],{allowFail:true,timeout:1500000});
  note(scenarios.output.split('\n').filter(l=>!l.startsWith('RISULTATI ')&&!/Container |Network |Volume /.test(l)).join('\n').trim());
  if(scenarios.status!==0)failures++;
 }catch(error){failures++;note('INTERROTTA: '+error.message);}
 finally{
  const logs=service=>compose(['logs','--no-color','--no-log-prefix',service],{allowFail:true}).output.split('\n');
  // Fuori le tracce di pila e i tentativi di n8n verso api.n8n.io, che la rete chiusa respinge di proposito.
  const errors=lines=>lines.filter(l=>/error|warn|fail|denied|fallit/i.test(l)&&!/DeprecationWarning|trace-deprecation|^\s+at |^Caused by|api\.n8n\.io|durable system task/.test(l));
  for(const [service,lines] of [['n8n',errors(logs('n8n')).slice(-40)],['runner',errors(logs('runner')).slice(-30)],['api',errors(logs('api')).slice(-30)]])
   report.push(`\n## Log ${service} (errori e avvisi, ultime righe)\n${lines.join('\n')||'nessuno'}`);
  mkdirSync(path.join(here,'log'),{recursive:true});
  writeFileSync(path.join(here,'log',`esiti-n8n-${version}.txt`),redact(report.join('\n'))+'\n');
  if(!keep)compose(['down','-v','--remove-orphans'],{allowFail:true});
 }
}
if(!keep){
 rmSync(tmp,{recursive:true,force:true});
 const left=run('docker',['ps','-aq','--filter','label=com.docker.compose.project=eulab-n8n-e2e']).stdout.trim();
 console.log(left?'\nATTENZIONE: contenitori della prova rimasti: '+left:'\nContenitori, rete e volumi della prova rimossi.');
}
process.exit(failures?1:0);
