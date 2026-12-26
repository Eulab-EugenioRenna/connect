// Controlla il pacchetto n8n prima della pubblicazione e ne crea il tarball. Non pubblica niente.
// Uso: node scripts/verify-n8n-package.mjs [--tag n8n-nodes-v<versione>]
// Serve la build già fatta (npm run build nel pacchetto). Tarball in dist/releases/n8n/.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFile,mkdir,readFile,readdir,rm} from 'node:fs/promises';
import {isBuiltin} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const directory='packages/n8n-nodes-eulab-connect';
const root=fileURLToPath(new URL('../',import.meta.url)),source=join(root,directory),destination=join(root,'dist/releases/n8n');
const {values:{tag}}=parseArgs({options:{tag:{type:'string'}}});
const json=async file=>JSON.parse(await readFile(join(source,file),'utf8'));
const manifest=await json('package.json'),lock=await json('package-lock.json');
const passed=message=>console.log('OK  '+message);

// Requisiti n8n per i nodi verificati.
assert.match(manifest.name,/^(@[^/]+\/)?n8n-nodes-/,'il nome deve iniziare con n8n-nodes-');
assert(manifest.keywords?.includes('n8n-community-node-package'),'manca la parola chiave n8n-community-node-package');
assert.equal(manifest.license,'MIT','n8n accetta solo licenza MIT');
assert.notEqual(manifest.private,true,'il pacchetto è private');
assert.equal(manifest.publishConfig?.registry,undefined,'publishConfig.registry non ammesso');
passed(`${manifest.name}@${manifest.version}: nome, parola chiave e licenza MIT`);

for(const field of ['dependencies','optionalDependencies','bundleDependencies','bundledDependencies'])
 assert.equal(Object.keys(manifest[field]??{}).length,0,`dipendenze runtime non ammesse (${field})`);
assert.deepEqual(Object.keys(manifest.peerDependencies??{}),['n8n-workflow'],'peerDependencies ammessa: solo n8n-workflow');
passed('zero dipendenze runtime');

const cli=lock.packages?.['node_modules/@n8n/node-cli']?.version;
assert(manifest.devDependencies?.['@n8n/node-cli']&&cli,'@n8n/node-cli assente da devDependencies o dal lockfile');
const [major,minor]=cli.split('.').map(Number);
assert(major>0||minor>=23,`@n8n/node-cli ${cli}: serve 0.23.0 o successivo`);
passed(`@n8n/node-cli ${cli} (richiesto >= 0.23.0)`);

// La provenance viene rifiutata da npm se il repository non coincide con quello del workflow.
assert.equal(manifest.repository?.url,'git+https://github.com/Eulab-EugenioRenna/connect.git','repository.url non coincide con il repo GitHub');
assert.equal(manifest.repository?.directory,directory,'repository.directory errata');
passed('repository coerente con il workflow (provenance)');

assert.match(manifest.version,/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/,'versione non valida');
if(tag!==undefined){
 assert.equal(tag,`n8n-nodes-v${manifest.version}`,`il tag ${tag} non coincide con package.json (${manifest.version})`);
 passed(`tag ${tag} = versione del pacchetto`);
}

await rm(destination,{recursive:true,force:true});await mkdir(destination,{recursive:true});
const packed=spawnSync('npm',['pack','--json','--ignore-scripts','--pack-destination',destination],{cwd:source,encoding:'utf8',timeout:120_000});
assert.equal(packed.status,0,packed.error?.message||packed.stderr);
const output=JSON.parse(packed.stdout),record=Array.isArray(output)?output[0]:Object.values(output)[0];
const files=record.files.map(file=>file.path);
for(const file of files)assert.match(file,/^(dist\/|package\.json$|README\.md$|LICENSE(\.md)?$)/,'file inatteso nel pacchetto: '+file);
for(const file of files)assert.doesNotMatch(file,/(^|\/)(node_modules|test|\.env[^/]*)(\/|$)|\.test\.[cm]?js$/,'file da non pubblicare: '+file);
assert(files.includes('README.md'),'manca README.md');
const entries=[...manifest.n8n?.nodes??[],...manifest.n8n?.credentials??[]];
assert(manifest.n8n?.nodes?.length&&manifest.n8n?.credentials?.length,'nodi o credenziali non dichiarati in package.json');
for(const entry of entries)assert(files.includes(entry),'dichiarato in package.json ma assente dal pacchetto (build fatta?): '+entry);
passed(`${files.length} file, solo dist/ e README; ${entries.length} voci n8n presenti`);

// Il codice compilato non deve richiedere moduli che l'installazione non porta con sé.
for(const file of (await readdir(join(source,'dist'),{recursive:true})).filter(name=>name.endsWith('.js'))){
 const code=await readFile(join(source,'dist',file),'utf8');
 for(const [,name] of code.matchAll(/(?:\brequire\(|\bimport\()\s*["']([^"']+)["']/g))
  assert(name.startsWith('.')||name==='n8n-workflow'||isBuiltin(name),`dist/${file} richiede il modulo esterno "${name}"`);
}
passed('il codice compilato richiede solo n8n-workflow e moduli di Node');

const sha256=createHash('sha256').update(await readFile(join(destination,record.filename))).digest('hex');
const distTag=manifest.version.includes('-')?'next':'latest';
console.log(`Tarball dist/releases/n8n/${record.filename} (sha256 ${sha256}), tag npm "${distTag}". Niente è stato pubblicato.`);
if(process.env.GITHUB_OUTPUT)await appendFile(process.env.GITHUB_OUTPUT,`tarball=${record.filename}\ndist_tag=${distTag}\n`);
