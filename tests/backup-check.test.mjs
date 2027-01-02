import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,utimes,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const script=resolve('deploy/scripts/check-backup.sh');
const dump=name=>`connect-${name}-giornaliero.dump`;
const profiles=name=>`connect-${name}-giornaliero-profiles.tar.gz`;
const pair=(name,hours)=>({[dump(name)]:hours,[profiles(name)]:hours});

// files: nome → età in ore. Il controllo non deve mai toccare la cartella.
async function check(files,env={}){
 const directory=await mkdtemp(join(tmpdir(),'connect-backup-check-'));
 try{
  for(const [name,hours] of Object.entries(files)){
   const path=join(directory,name),when=new Date(Date.now()-hours*3600_000);
   await writeFile(path,'copia');await utimes(path,when,when);
  }
  const result=spawnSync('sh',[script],{encoding:'utf8',env:{PATH:process.env.PATH,CONNECT_BACKUP_DIR:directory,...env}});
  assert.deepEqual((await readdir(directory)).sort(),Object.keys(files).sort());
  const output=result.stdout+result.stderr;
  // Il log di GitHub è pubblico: niente nomi di file né percorsi.
  assert.ok(!output.includes(directory)&&!output.includes('giornaliero'),output);
  return {status:result.status,output};
 }finally{await rm(directory,{recursive:true,force:true});}
}

test('backup check passes with fresh copies',async()=>{
 const two=await check({...pair('a',25),...pair('b',1)});
 assert.equal(two.status,0,two.output);assert.match(two.output,/Copie in ordine: 2/);
 assert.equal((await check(pair('a',25))).status,0,'25 ore è ancora entro il limite');
 assert.equal((await check({[dump('a')]:1})).status,0,'senza runner non c’è l’archivio dei profili');
});

test('backup check fails when the newest copy is older than 26 hours',async()=>{
 const result=await check({...pair('a',51),...pair('b',27)});
 assert.equal(result.status,1);assert.match(result.output,/nessuna copia nelle ultime 26 ore/);
});

test('backup check fails when copies beyond the last two remain',async()=>{
 const three=await check({...pair('a',49),...pair('b',25),...pair('c',1)});
 assert.equal(three.status,1);assert.match(three.output,/3 copie del database, al massimo 2/);
 const orphan=await check({...pair('a',1),[profiles('vecchia')]:900});
 assert.equal(orphan.status,1);assert.match(orphan.output,/1 file oltre le copie/);
 const interrupted=await check({...pair('a',1),[`${dump('b')}.part`]:30,'.nascosto':30});
 assert.equal(interrupted.status,1);assert.match(interrupted.output,/2 file oltre le copie/);
 const running=await check({...pair('a',1),[`${dump('b')}.part`]:0});
 assert.equal(running.status,0,running.output);
});

test('backup check fails on an empty or missing folder',async()=>{
 const empty=await check({});
 assert.equal(empty.status,1);assert.match(empty.output,/nessuna copia nelle ultime 26 ore/);
 const missing=spawnSync('sh',[script],{encoding:'utf8',env:{PATH:process.env.PATH,CONNECT_BACKUP_DIR:join(tmpdir(),'connect-backup-check-assente',String(process.pid))}});
 assert.equal(missing.status,1);assert.match(missing.stdout,/cartella delle copie manca o non è leggibile/);
});

test('backup check marks errors for GitHub when it runs in Actions',async()=>{
 const result=await check({},{GITHUB_ACTIONS:'true'});
 assert.match(result.output,/^::error title=Copie di Connect::/m);
});
