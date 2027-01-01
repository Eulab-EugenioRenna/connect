/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	EulabConnectError,
	describeReason,
	createClient,
	createClientFromConnectionString,
	createN8nTransport,
	deriveIdempotencyKey,
	encodeConnectionString,
} from '../src/client';
import type { N8nHttpRequestHelper } from '../src/client';
import { fetchTransport, json, startServer } from './client.helpers';

const SECRET = 'topsecret-value-123';

async function setup(handler: Parameters<typeof startServer>[0]) {
	const server = await startServer(handler);
	const client = createClient({
		credentials: { apiUrl: server.url, connectionId: 'c-1', secret: SECRET },
		transport: fetchTransport,
	});
	return { server, client };
}

const me = {
	connectionId: 'c-1',
	installationId: 'i-1',
	archiveId: 'a-1',
	scopes: ['n8n.events', 'n8n.send'],
	expiresAt: '2027-03-01T00:00:00.000Z',
};

test('me() sends the connection headers and returns the typed answer', async () => {
	const { server, client } = await setup((_req, reply) => json(reply, 200, me));
	try {
		assert.deepEqual(await client.me(), me);
		const [seen] = server.seen;
		assert.equal(seen.method, 'GET');
		assert.equal(seen.path, '/v1/n8n/me');
		assert.equal(seen.headers.authorization, `Bearer ${SECRET}`);
		assert.equal(seen.headers['x-n8n-connection'], 'c-1');
		assert.equal(seen.headers.origin, undefined);
	} finally {
		await server.close();
	}
});

test('createClientFromConnectionString decodes the string and calls the right server', async () => {
	const server = await startServer((_req, reply) => json(reply, 200, me));
	try {
		const string = encodeConnectionString({
			apiUrl: server.url + '/',
			connectionId: 'c-9',
			secret: SECRET,
		});
		await createClientFromConnectionString(string, fetchTransport).me();
		assert.equal(server.seen[0].headers['x-n8n-connection'], 'c-9');
	} finally {
		await server.close();
	}
});

const readable: Array<[string, number, unknown, string, RegExp]> = [
	['revoked connection', 401, { code: 'connection_revoked' }, 'connection_revoked', /revoked/],
	[
		'expired connection',
		401,
		{ error: { code: 'connection_expired' } },
		'connection_expired',
		/expired/,
	],
	['expired license', 403, { reason: 'license_expired' }, 'license_expired', /license has expired/],
	[
		'person lost the role',
		403,
		{ code: 'role_missing' },
		'permission_denied',
		/no longer have the required role/,
	],
	['daily limit', 429, { code: 'n8n_daily_send_limit_reached' }, 'daily_limit', /daily sending limit/],
	[
		'browser origin',
		403,
		{ code: 'origin_rejected' },
		'origin_rejected',
		/only be used from a server/,
	],
	[
		'plain 401',
		401,
		{ statusCode: 401, message: 'Unauthorized' },
		'unauthorized',
		/did not accept the connection/,
	],
	['402', 402, {}, 'license_expired', /license/],
	['plain 403', 403, { message: 'Forbidden' }, 'permission_denied', /not allowed/],
	['404', 404, {}, 'not_found', /could not find/],
	// Corpi reali di Connect (NestJS: il codice è nel campo `message`)
	[
		'nest: revoked',
		403,
		{ statusCode: 403, message: 'connection_revoked', error: 'Forbidden' },
		'connection_revoked',
		/revoked/,
	],
	[
		'nest: expired',
		403,
		{ statusCode: 403, message: 'connection_expired', error: 'Forbidden' },
		'connection_expired',
		/expired/,
	],
	[
		'nest: wrong secret',
		401,
		{ statusCode: 401, message: 'n8n_credential_invalid', error: 'Unauthorized' },
		'unauthorized',
		/connection ID or the secret is wrong/,
	],
	[
		'nest: browser',
		403,
		{ statusCode: 403, message: 'server_authorization_required' },
		'origin_rejected',
		/only be used from a server/,
	],
	[
		'nest: scope',
		403,
		{ statusCode: 403, message: 'scope_not_granted' },
		'scope_missing',
		/scope required/,
	],
	[
		'nest: license expired',
		403,
		{ statusCode: 403, message: 'license_expired' },
		'license_expired',
		/license has expired/,
	],
	[
		'nest: license inactive',
		403,
		{ statusCode: 403, message: 'license_inactive' },
		'license_expired',
		/not active/,
	],
	[
		'nest: function not bought',
		403,
		{ statusCode: 403, message: 'feature_not_purchased' },
		'license_expired',
		/does not include/,
	],
	[
		'nest: person disabled',
		403,
		{ statusCode: 403, message: 'identity_provider_disabled' },
		'permission_denied',
		/account is disabled/,
	],
	[
		'nest: membership ended',
		403,
		{ statusCode: 403, message: 'membership_disabled' },
		'permission_denied',
		/no longer a member/,
	],
	[
		'nest: not implemented yet',
		501,
		{ statusCode: 501, message: 'n8n_actions_not_implemented' },
		'server',
		/not available yet/,
	],
	['validation', 400, { message: 'chatId mancante' }, 'validation', /chatId mancante/],
	['409', 409, {}, 'conflict', /Conflict/],
	['server error', 503, 'bad gateway', 'server', /HTTP 503/],
	['unexpected status', 302, {}, 'unexpected_response', /HTTP 302/],
];

for (const [name, status, body, kind, pattern] of readable) {
	test(`readable error: ${name}`, async () => {
		const { server, client } = await setup((_req, reply) => json(reply, status, body));
		try {
			await assert.rejects(client.me(), (e: EulabConnectError) => {
				assert.ok(e instanceof EulabConnectError);
				assert.equal(e.kind, kind);
				assert.equal(e.status, status);
				assert.match(e.message, pattern);
				assert.ok(!e.message.includes(SECRET));
				return true;
			});
		} finally {
			await server.close();
		}
	});
}

test('429 exposes Retry-After and is retryable', async () => {
	const { server, client } = await setup((_req, reply) =>
		json(reply, 429, { code: 'rate_limited' }, { 'Retry-After': '7' }),
	);
	try {
		await assert.rejects(client.listSessions(), (e: EulabConnectError) => {
			assert.equal(e.kind, 'rate_limited');
			assert.equal(e.retryAfterSeconds, 7);
			assert.equal(e.retryable, true);
			return true;
		});
	} finally {
		await server.close();
	}
});

test('a revoked connection is not retryable', async () => {
	const { server, client } = await setup((_req, reply) =>
		json(reply, 401, { code: 'connection_revoked' }),
	);
	try {
		await assert.rejects(client.me(), (e: EulabConnectError) => e.retryable === false);
	} finally {
		await server.close();
	}
});

test('network failure becomes a readable error without the secret', async () => {
	const server = await startServer((_req, reply) => json(reply, 200, {}));
	const url = server.url;
	await server.close();
	const client = createClient({
		credentials: { apiUrl: url, connectionId: 'c-1', secret: SECRET },
		transport: async () => {
			throw new Error(`connect ECONNREFUSED while sending Bearer ${SECRET}`);
		},
	});
	await assert.rejects(client.me(), (e: EulabConnectError) => {
		assert.equal(e.kind, 'network');
		assert.match(e.message, /Could not reach EULAB Connect/);
		assert.ok(!e.message.includes(SECRET));
		assert.equal(e.retryable, true);
		return true;
	});
});

test('sendMessage requires an idempotency key and sends it', async () => {
	const status = {
		id: 'm-1',
		sessionId: 's-1',
		state: 'queued',
		providerId: null,
		error: null,
		createdAt: 'x',
	};
	const { server, client } = await setup((_req, reply) => json(reply, 200, status));
	try {
		const input = { chatId: '393331234567', text: 'Ciao' };
		await assert.rejects(
			client.sendMessage(input, '  '),
			(e: EulabConnectError) => e.kind === 'validation',
		);
		assert.equal(server.seen.length, 0);
		assert.deepEqual(await client.sendMessage(input, 'k-1'), status);
		const [seen] = server.seen;
		assert.equal(seen.method, 'POST');
		assert.equal(seen.path, '/v1/n8n/messages');
		assert.equal(seen.headers['idempotency-key'], 'k-1');
		assert.equal(seen.headers['content-type'], 'application/json');
		assert.deepEqual(seen.body, input);
	} finally {
		await server.close();
	}
});

test('message status and withdrawal use the key in the path (encoded)', async () => {
	const msg = {
		id: 'm-1',
		sessionId: 's',
		state: 'cancelled',
		providerId: null,
		error: null,
		createdAt: 'x',
	};
	const { server, client } = await setup((req, reply) =>
		json(reply, 200, req.path.endsWith('/withdraw') ? { outcome: 'withdrawn', message: msg } : msg),
	);
	try {
		await client.getMessageByKey('n8n/1 2');
		const out = await client.withdrawMessage('n8n/1 2');
		assert.equal(out.outcome, 'withdrawn');
		assert.equal(server.seen[0].path, '/v1/n8n/messages/by-key/n8n%2F1%202');
		assert.equal(server.seen[1].method, 'POST');
		assert.equal(server.seen[1].path, '/v1/n8n/messages/by-key/n8n%2F1%202/withdraw');
	} finally {
		await server.close();
	}
});

test('subscriptions: create, check (null on 404) and delete (idempotent)', async () => {
	const { server, client } = await setup((req, reply) => {
		if (req.method === 'POST') return json(reply, 201, { id: 'sub-1', secret: 'whsec' });
		json(reply, 404, { code: 'not_found' });
	});
	try {
		const input = {
			url: 'https://n8n.example.com/webhook/x',
			events: ['message.received' as const],
		};
		assert.deepEqual(await client.createSubscription(input), { id: 'sub-1', secret: 'whsec' });
		assert.deepEqual(server.seen[0].body, input);
		assert.equal(await client.getSubscription('sub-1'), null);
		await client.deleteSubscription('sub-1');
		assert.equal(server.seen[2].method, 'DELETE');
	} finally {
		await server.close();
	}
});

test('deleteSubscription still fails on other errors', async () => {
	const { server, client } = await setup((_req, reply) => json(reply, 500, {}));
	try {
		await assert.rejects(
			client.deleteSubscription('sub-1'),
			(e: EulabConnectError) => e.kind === 'server',
		);
	} finally {
		await server.close();
	}
});

test('pollEvents sends only the cursor and limit that are set', async () => {
	const { server, client } = await setup((_req, reply) =>
		json(reply, 200, { events: [], cursor: 'c2' }),
	);
	try {
		await client.pollEvents({ after: 'a b', limit: 50 });
		await client.pollEvents();
		assert.equal(server.seen[0].path, '/v1/n8n/events?after=a%20b&limit=50');
		assert.equal(server.seen[1].path, '/v1/n8n/events');
	} finally {
		await server.close();
	}
});

test('verify posts the function name', async () => {
	const { server, client } = await setup((_req, reply) =>
		json(reply, 200, { allowed: false, reason: 'license_expired' }),
	);
	try {
		assert.deepEqual(await client.verify('whatsapp.send'), {
			allowed: false,
			reason: 'license_expired',
		});
		assert.deepEqual(server.seen[0].body, { function: 'whatsapp.send' });
	} finally {
		await server.close();
	}
});

test('createN8nTransport maps this.helpers.httpRequest and never throws on HTTP errors', async () => {
	const calls: Parameters<N8nHttpRequestHelper>[0][] = [];
	const helper: N8nHttpRequestHelper = async (options) => {
		calls.push(options);
		return { statusCode: 403, headers: { 'retry-after': '2' }, body: { code: 'license_expired' } };
	};
	const client = createClient({
		credentials: { apiUrl: 'https://connect.example.com', connectionId: 'c-1', secret: SECRET },
		transport: createN8nTransport(helper),
		timeoutMs: 5000,
	});
	await assert.rejects(client.me(), (e: EulabConnectError) => e.kind === 'license_expired');
	assert.equal(calls[0].url, 'https://connect.example.com/v1/n8n/me');
	assert.equal(calls[0].returnFullResponse, true);
	assert.equal(calls[0].ignoreHttpStatusErrors, true);
	assert.equal(calls[0].timeout, 5000);
});

test('deriveIdempotencyKey is stable and distinguishes executions, nodes and items', () => {
	const base = { executionId: '123', nodeName: 'Send WhatsApp', itemIndex: 0 };
	assert.equal(deriveIdempotencyKey(base), deriveIdempotencyKey({ ...base }));
	assert.equal(deriveIdempotencyKey(base), 'n8n.123.Send-WhatsApp.0');
	const keys = new Set([
		deriveIdempotencyKey(base),
		deriveIdempotencyKey({ ...base, executionId: '124' }),
		deriveIdempotencyKey({ ...base, nodeName: 'Other' }),
		deriveIdempotencyKey({ ...base, itemIndex: 1 }),
	]);
	assert.equal(keys.size, 4);
});

test('describeReason explains the reasons returned by /me and /verify', () => {
	assert.match(describeReason('license_expired') ?? '', /license has expired/);
	assert.match(describeReason('access_revoked') ?? '', /access was revoked/);
	assert.equal(describeReason('granted'), undefined);
	assert.equal(describeReason(undefined), undefined);
});

test('me() returns the fields of the real endpoint, including the author rights', async () => {
	const real = {
		id: 'c-1',
		installationId: 'i-1',
		archiveId: 'a-1',
		number: '+393331234567',
		scopes: ['n8n.events', 'n8n.send'],
		label: 'n8n produzione',
		status: 'active',
		expiresAt: '2027-03-01T00:00:00.000Z',
		lastUsedAt: null,
		current: { allowed: false, reason: 'license_expired' },
	};
	const { server, client } = await setup((_req, reply) => json(reply, 200, real));
	try {
		const result = await client.me();
		assert.equal(result.number, '+393331234567');
		assert.equal(result.current?.reason, 'license_expired');
	} finally {
		await server.close();
	}
});
