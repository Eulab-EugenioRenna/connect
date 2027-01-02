import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { clientIp } from '../apps/api/src/open-registration/client-ip.js';
import { DEFAULT_LIMITS, limitsFromEnv } from '../apps/api/src/open-registration/limits.js';
import { checkDestination } from '../apps/api/src/open-registration/phone-rules.js';
import { createPhoneVerifier } from '../apps/api/src/open-registration/verifier.js';

// EUL-3141 · La registrazione aperta si accende in produzione solo con le variabili; senza, non cambia niente.
const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8');
const service = (compose: string, name: string) => compose.split(new RegExp(`^  ${name}:\\n`, 'm'))[1]!.split(/^  [a-z]+:\n|^volumes:/m)[0]!;

/** Le variabili che il codice dell'API legge davvero, comprese quelle composte (`..._LIMIT_<NOME>`). */
async function variablesReadByApi() {
  const dir = new URL('../apps/api/src/open-registration/', import.meta.url);
  const source = (await Promise.all((await readdir(dir)).map(file => readFile(new URL(file, dir), 'utf8')))).join('\n');
  const names = new Set(source.match(/(?<=env\.)OPEN_REGISTRATION_[A-Z_]*[A-Z]/g));
  const limits = /const ENV_NAMES[^=]*= \{([^}]*)\}/.exec(source)![1]!;
  for (const [, name] of limits.matchAll(/'([A-Z_]+)'/g)) names.add(`OPEN_REGISTRATION_LIMIT_${name}`);
  return [...names].sort();
}

/** L'ambiente dell'API con il compose di produzione e nessuna variabile impostata. */
async function productionDefaults() {
  const api = service(await read('deploy/compose.production.yml'), 'api');
  return Object.fromEntries([...api.matchAll(/^ {6}(OPEN_REGISTRATION_[A-Z_]+): \$\{\1:-([^}]*)\}$/gm)].map(m => [m[1]!, m[2]!]));
}

test('Il compose di produzione passa all’API ogni OPEN_REGISTRATION_* che il codice legge', async () => {
  const expected = await variablesReadByApi();
  assert(expected.includes('OPEN_REGISTRATION_PROVIDER') && expected.includes('OPEN_REGISTRATION_LIMIT_APP_DAY'), expected.join(' '));
  assert.deepEqual(Object.keys(await productionDefaults()).sort(), expected);
});

test('Senza variabili la registrazione aperta resta spenta, come senza il compose nuovo', async () => {
  const env = await productionDefaults();
  // Unico valore non vuoto: i proxy davanti all'API (Cloudflare + cloudflared), che da spento non conta.
  assert.deepEqual(Object.entries(env).filter(([, value]) => value !== ''), [['OPEN_REGISTRATION_PROXY_HOPS', '2']]);
  assert.equal(createPhoneVerifier(env), null);
  assert.deepEqual(limitsFromEnv(env), DEFAULT_LIMITS);
  for (const number of ['+393331234567', '+4915112345678', '+39892000000'])
    assert.deepEqual(checkDestination(number, env), checkDestination(number, {}));
});

test('Dietro il tunnel conta l’indirizzo del visitatore, non quello di cloudflared', async () => {
  const env = await productionDefaults();
  // Cloudflare scrive il visitatore, nginx accoda chi gli parla (cloudflared); ciò che il visitatore scrive da sé sta a sinistra.
  const request = (forwarded: string) => ({ headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: '172.18.0.5' } });
  assert.equal(clientIp(request('203.0.113.9, 192.168.2.14'), env), '203.0.113.9');
  assert.equal(clientIp(request('10.9.9.9, 203.0.113.9, 192.168.2.14'), env), '203.0.113.9');
});

test('La preparazione SSO è nell’immagine bootstrap', async () => {
  const dockerfile = await read('Dockerfile');
  assert.match(dockerfile, /COPY [^\n]*scripts\/setup-open-registration-sso\.mjs[^\n]*\.\/scripts\//);
  assert.match(dockerfile.split('AS bootstrap\n')[1]!.split('\nFROM ')[0]!, /dist\/runtime\/open-registration-sso\.mjs \.\/open-registration-sso\.mjs/);
  assert.match(await read('scripts/build-runtime.mjs'), /'open-registration-sso':'scripts\/setup-open-registration-sso\.mjs'/);
});
