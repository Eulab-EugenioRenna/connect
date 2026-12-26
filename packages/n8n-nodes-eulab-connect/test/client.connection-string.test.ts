/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EulabConnectError, encodeConnectionString, parseConnectionString } from '../src/client';

const credentials = {
	apiUrl: 'https://connect.example.com',
	connectionId: 'c-123',
	secret: 'sek_ret-value',
};

test('decodes a base64 connection string', () => {
	assert.deepEqual(parseConnectionString(encodeConnectionString(credentials)), credentials);
});

test('decodes base64url without padding', () => {
	const odd = { ...credentials, secret: 'è?>~~~ü' };
	const url = encodeConnectionString(odd)
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
	assert.deepEqual(parseConnectionString(url), odd);
});

test('ignores spaces and line breaks added by copy and paste', () => {
	const text = encodeConnectionString(credentials);
	const wrapped = `  ${text.slice(0, 10)}\n${text.slice(10, 20)} \r\n${text.slice(20)}\n`;
	assert.deepEqual(parseConnectionString(wrapped), credentials);
});

test('accepts plain JSON and strips the trailing slash of the URL', () => {
	const parsed = parseConnectionString(
		JSON.stringify({ ...credentials, apiUrl: 'https://connect.example.com/base/' }),
	);
	assert.equal(parsed.apiUrl, 'https://connect.example.com/base');
});

test('allows http only on loopback', () => {
	assert.equal(
		parseConnectionString(
			encodeConnectionString({ ...credentials, apiUrl: 'http://127.0.0.1:3000' }),
		).apiUrl,
		'http://127.0.0.1:3000',
	);
	assert.throws(
		() =>
			parseConnectionString(
				encodeConnectionString({ ...credentials, apiUrl: 'http://connect.example.com' }),
			),
		(e: EulabConnectError) => e.kind === 'connection_string' && /https/.test(e.message),
	);
});

for (const [name, value] of [
	['empty', ''],
	['not a string', 42],
	['not base64', 'questo non è base64!!'],
	['base64 of non JSON', btoa('hello')],
	['JSON array', JSON.stringify([1])],
	['missing secret', JSON.stringify({ apiUrl: credentials.apiUrl, connectionId: 'c' })],
	[
		'URL with credentials',
		JSON.stringify({ ...credentials, apiUrl: 'https://u:p@connect.example.com' }),
	],
	[
		'URL with query',
		JSON.stringify({ ...credentials, apiUrl: 'https://connect.example.com/?a=1' }),
	],
	['not a URL', JSON.stringify({ ...credentials, apiUrl: 'connect' })],
] as const) {
	test(`rejects an invalid connection string: ${name}`, () => {
		assert.throws(
			() => parseConnectionString(value),
			(e: EulabConnectError) =>
				e instanceof EulabConnectError &&
				e.kind === 'connection_string' &&
				!e.message.includes(credentials.secret),
		);
	});
}
