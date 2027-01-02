import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// EUL-3143 · Dietro il tunnel `$remote_addr` è sempre cloudflared: il limite di nginx non può contare quello.
const template = () => readFile(new URL('../infra/production/nginx.conf.template', import.meta.url), 'utf8');
const directives = async () => (await template()).split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean).join('\n');

test('Il limite conta il visitatore scritto da Cloudflare, con ripiego su chi parla a nginx', async () => {
  const conf = await directives();
  assert.match(conf, /^map \$http_cf_connecting_ip \$connect_client \{ default \$http_cf_connecting_ip; '' \$remote_addr; \}$/m);
  const keys = [...conf.matchAll(/^limit_req_zone (\S+) zone=/gm)].map(m => m[1]);
  assert.deepEqual(keys, ['$connect_client', '$connect_client']);
});

test('La verifica in entrata ha un limite a parte, più alto di quello del resto di /v1/', async () => {
  const conf = await directives();
  const rate = (zone: string) => Number(new RegExp(`zone=${zone}:\\S+ rate=(\\d+)r/s;`).exec(conf)![1]);
  assert.equal(rate('connect'), 15);
  assert(rate('inbound') >= 10 * rate('connect'));
  assert.match(conf, /location \/v1\/ \{\nlimit_req zone=connect burst=30 nodelay;/);
  // Annidata: eredita intestazioni e tempi da /v1/; `limit_req` e `proxy_pass` sono i suoi.
  assert.match(conf, /location \/v1\/inbound-verification \{\nlimit_req zone=inbound burst=\d+ nodelay;\nproxy_pass http:\/\/api:3000;\n\}/);
});

test('L’indirizzo di chi parla non si riscrive: allow/deny e PROXY_HOPS=2 restano com’erano', async () => {
  const conf = await directives();
  assert.doesNotMatch(conf, /real_ip/);
  assert.equal(conf.match(/^include \/etc\/nginx\/ingress-allow\.conf;\nallow 127\.0\.0\.1;\ndeny all;$/gm)?.length, 2);
  assert.match(conf, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
});
