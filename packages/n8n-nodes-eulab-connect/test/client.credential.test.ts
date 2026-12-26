/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IHttpRequestOptions } from 'n8n-workflow';
import { EulabConnectApi } from '../credentials/EulabConnectApi.credentials';
import { encodeConnectionString } from '../src/client';
import { fetchTransport, json, startServer } from './client.helpers';

const credential = new EulabConnectApi();

test('the credential has a single field: the connection string', () => {
	assert.equal(credential.name, 'eulabConnectApi');
	assert.equal(credential.displayName, 'EULAB Connect API');
	assert.deepEqual(
		credential.properties.map((p) => [p.name, p.type, p.typeOptions?.password]),
		[['connectionString', 'string', true]],
	);
});

test('the Test button calls GET /v1/n8n/me with the decoded connection', async () => {
	const server = await startServer((_req, reply) =>
		json(reply, 200, {
			connectionId: 'c-7',
			installationId: 'i',
			archiveId: null,
			scopes: [],
			expiresAt: null,
		}),
	);
	try {
		const connectionString = encodeConnectionString({
			apiUrl: server.url,
			connectionId: 'c-7',
			secret: 'abc',
		});
		const testRequest = credential.test as { request: IHttpRequestOptions };
		assert.equal(testRequest.request.method, 'GET');
		assert.equal(testRequest.request.url, '/me');

		// Come fa n8n: la richiesta del test passa da `authenticate`, poi parte.
		const authenticate = credential.authenticate as (
			c: { connectionString: string },
			r: IHttpRequestOptions,
		) => Promise<IHttpRequestOptions>;
		const final = await authenticate({ connectionString }, { ...testRequest.request });
		const response = await fetchTransport({
			method: 'GET',
			url: (final.baseURL ?? '') + (final.url ?? ''),
			headers: final.headers as Record<string, string>,
		});

		assert.equal(response.status, 200);
		assert.equal(server.seen[0].path, '/v1/n8n/me');
		assert.equal(server.seen[0].headers.authorization, 'Bearer abc');
		assert.equal(server.seen[0].headers['x-n8n-connection'], 'c-7');
	} finally {
		await server.close();
	}
});

test('an invalid connection string makes the Test fail with a readable message', async () => {
	const authenticate = credential.authenticate as (
		c: { connectionString: string },
		r: IHttpRequestOptions,
	) => Promise<IHttpRequestOptions>;
	await assert.rejects(
		authenticate({ connectionString: 'boh' }, { url: '/me' }),
		/connection string is not valid/,
	);
});
