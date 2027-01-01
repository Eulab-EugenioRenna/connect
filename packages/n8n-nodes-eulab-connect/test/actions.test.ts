/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EulabConnect } from '../nodes/EulabConnect/EulabConnect.node';
import { NODE_ID, SECRET, fakeExecute, fakeLoadOptions } from './actions.helpers';
import type { FakeOptions } from './actions.helpers';
import { json, startServer } from './client.helpers';
import type { Handler } from './client.helpers';

/** Formato delle chiavi accettato da Connect (`automation-contract.ts`). */
const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/;

const status = (state: string, extra = {}) => ({
	id: 'm-1',
	sessionId: 's-1',
	state,
	providerId: null,
	error: null,
	createdAt: '2026-12-26T10:00:00.000Z',
	...extra,
});

const send = { resource: 'message', operation: 'send', chatId: '39333@c.us', text: 'Ciao' };

async function run(handler: Handler, options: Omit<FakeOptions, 'url'>) {
	const server = await startServer(handler);
	try {
		const [out] = await new EulabConnect().execute.call(
			fakeExecute({ ...options, url: server.url }),
		);
		return { out, seen: server.seen };
	} finally {
		await server.close();
	}
}

async function failure(handler: Handler, options: Omit<FakeOptions, 'url'>) {
	const server = await startServer(handler);
	try {
		await new EulabConnect().execute.call(fakeExecute({ ...options, url: server.url }));
	} catch (error) {
		return { error: error as any, seen: server.seen };
	} finally {
		await server.close();
	}
	throw new Error('expected the node to fail');
}

const ok =
	(state = 'queued'): Handler =>
	(_req, reply) =>
		json(reply, 200, status(state));

test('resources and operations of the node', () => {
	const { properties, usableAsTool } = new EulabConnect().description;
	assert.equal(usableAsTool, true);
	// La variante «tool» per gli agenti AI non offre la lettura delle conversazioni.
	const [resource, toolResource] = properties.filter((p) => p.name === 'resource');
	const values = (p: any) => p.options.map((o: any) => o.value);
	assert.deepEqual(values(resource), ['conversation', 'message', 'permission', 'session']);
	assert.deepEqual(resource.displayOptions, { hide: { '@tool': [true] } });
	assert.deepEqual(values(toolResource), ['message', 'permission', 'session']);
	assert.deepEqual(toolResource.displayOptions, { show: { '@tool': [true] } });
	const operations = properties
		.filter((p) => p.name === 'operation')
		.flatMap((p) =>
			(p.options as any[]).map((o) => `${p.displayOptions!.show!.resource![0]}.${o.value}`),
		);
	assert.deepEqual(operations, [
		'conversation.getAll',
		'conversation.getMessages',
		'message.getStatus',
		'message.send',
		'message.withdraw',
		'permission.verify',
		'session.getAll',
	]);
});

test('send: one request per input item, with its own stable key and paired item', async () => {
	const { out, seen } = await run(ok(), {
		items: 3,
		params: (i) => ({ ...send, text: `n. ${i}`, sessionId: 's-1' }),
	});
	assert.equal(seen.length, 3);
	assert.deepEqual(seen[1].body, { sessionId: 's-1', chatId: '39333@c.us', text: 'n. 1' });
	assert.equal(seen[0].method, 'POST');
	assert.equal(seen[0].path, '/v1/n8n/messages');
	assert.equal(seen[0].headers.authorization, `Bearer ${SECRET}`);
	assert.equal(seen[0].headers['x-n8n-connection'], 'c-1');
	assert.equal(seen[0].headers.origin, undefined);
	const keys = seen.map((r) => r.headers['idempotency-key'] as string);
	assert.deepEqual(keys, [0, 1, 2].map((i) => `n8n_1042_${NODE_ID}_${i}`));
	keys.forEach((k) => assert.match(k, KEY_FORMAT));
	assert.deepEqual(out[2].pairedItem, { item: 2 });
	assert.equal(out[2].json.idempotencyKey, keys[2]);
	assert.equal(out[2].json.state, 'queued');
	assert.equal(out[2].json.chatId, '39333@c.us');
});

test('send: the session is left out when not chosen', async () => {
	const { seen } = await run(ok(), { params: { ...send, sessionId: '' } });
	assert.deepEqual(seen[0].body, { chatId: '39333@c.us', text: 'Ciao' });
});

test('send: the key is the same on a retry and new in a new execution or loop iteration', async () => {
	const keyOf = async (options: Partial<FakeOptions>) =>
		(await run(ok(), { params: send, ...options })).seen[0].headers['idempotency-key'];
	const first = await keyOf({});
	assert.equal(await keyOf({}), first);
	assert.notEqual(await keyOf({ executionId: '1043' }), first);
	const secondLoop = await keyOf({ runIndex: 1 });
	assert.notEqual(secondLoop, first);
	assert.match(secondLoop as string, KEY_FORMAT);
});

test('send: the user can provide the key', async () => {
	const { out, seen } = await run(ok(), {
		params: { ...send, additionalFields: { idempotencyKey: ' order-9912-confirm ' } },
	});
	assert.equal(seen[0].headers['idempotency-key'], 'order-9912-confirm');
	assert.equal(out[0].json.idempotencyKey, 'order-9912-confirm');
});

test('send: a key that Connect would refuse is rejected before any request', async () => {
	const { error, seen } = await failure(ok(), {
		params: { ...send, additionalFields: { idempotencyKey: 'a.b c' } },
	});
	assert.equal(seen.length, 0);
	assert.match(error.message, /8 to 128 letters/);
});

test('send: uncertain is returned as data and never sent again', async () => {
	const { out, seen } = await run(ok('uncertain'), { params: send });
	assert.equal(seen.length, 1);
	assert.equal(out[0].json.state, 'uncertain');
	assert.equal(out[0].json.error, null);
});

test('reply only: the recipient is the sender of the event, whatever "To" says', async () => {
	const { seen, out } = await run(ok(), {
		params: {
			...send,
			chatId: 'attacker@c.us',
			replyOnly: true,
			senderChatId: 'customer@c.us',
		},
	});
	assert.equal((seen[0].body as any).chatId, 'customer@c.us');
	assert.equal(out[0].json.chatId, 'customer@c.us');
});

test('reply only: without a sender nothing is sent', async () => {
	for (const senderChatId of ['', undefined, '  ']) {
		const { error, seen } = await failure(ok(), {
			params: { ...send, replyOnly: true, senderChatId },
		});
		assert.equal(seen.length, 0);
		assert.match(error.message, /sender/i);
	}
});

test('reply only is off by default and reads the chat ID of the trigger event', () => {
	const { properties } = new EulabConnect().description;
	assert.equal(properties.find((p) => p.name === 'replyOnly')!.default, false);
	assert.match(String(properties.find((p) => p.name === 'senderChatId')!.default), /chatId/);
	const to = properties.find((p) => p.name === 'chatId')!;
	assert.deepEqual(to.displayOptions!.show!.replyOnly, [false]);
});

test('get delivery status reads by key', async () => {
	const { out, seen } = await run(ok('sent'), {
		params: { resource: 'message', operation: 'getStatus', idempotencyKey: 'key-12345' },
	});
	assert.equal(seen[0].method, 'GET');
	assert.equal(seen[0].path, '/v1/n8n/messages/by-key/key-12345');
	assert.equal(out[0].json.state, 'sent');
	assert.equal(out[0].json.idempotencyKey, 'key-12345');
});

test('withdraw: effect_started comes out as data', async () => {
	const { out, seen } = await run(
		(_req, reply) =>
			json(reply, 200, { outcome: 'effect_started', message: status('sending') }),
		{ params: { resource: 'message', operation: 'withdraw', idempotencyKey: 'key-12345' } },
	);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].path, '/v1/n8n/messages/by-key/key-12345/withdraw');
	assert.equal(out[0].json.outcome, 'effect_started');
	assert.equal((out[0].json.message as any).state, 'sending');
});

test('verify: a denied permission is data with a readable reason', async () => {
	const { out, seen } = await run(
		(_req, reply) => json(reply, 200, { allowed: false, reason: 'license_expired' }),
		{ params: { resource: 'permission', operation: 'verify', permission: 'whatsapp.send' } },
	);
	assert.deepEqual(seen[0].body, { function: 'whatsapp.send' });
	assert.equal(out[0].json.allowed, false);
	assert.equal(out[0].json.permission, 'whatsapp.send');
	assert.match(String(out[0].json.reasonDescription), /license has expired/);
});

test('session getAll: one item per session, linked to its input item', async () => {
	const { out } = await run(
		(_req, reply) =>
			json(reply, 200, {
				sessions: [
					{ id: 's-1', label: 'Shop', number: '39111', state: 'connected' },
					{ id: 's-2', label: null, number: null, state: 'closed' },
				],
			}),
		{ params: { resource: 'session', operation: 'getAll' } },
	);
	assert.deepEqual(
		out.map((o) => [o.json.id, o.pairedItem]),
		[
			['s-1', { item: 0 }],
			['s-2', { item: 0 }],
		],
	);
});

test('dynamic options list the sessions of the connection', async () => {
	const server = await startServer((_req, reply) =>
		json(reply, 200, {
			sessions: [
				{ id: 's-1', label: 'Shop', number: '39111', state: 'connected' },
				{ id: 's-2', label: null, number: null, state: 'closed' },
			],
		}),
	);
	try {
		const options = await new EulabConnect().methods.loadOptions.getSessions.call(
			fakeLoadOptions({ url: server.url }),
		);
		assert.deepEqual(
			options.map((o) => o.value),
			['', 's-1', 's-2'],
		);
		assert.match(options[1].name, /Shop.*39111.*connected/);
		assert.match(options[2].name, /s-2.*closed/);
		assert.equal(server.seen[0].path, '/v1/n8n/sessions');
	} finally {
		await server.close();
	}
});

test('recipient list: groups and contacts by name, with search', async () => {
	const server = await startServer((_req, reply) =>
		json(reply, 200, {
			recipients: [
				{ id: '1203630001@g.us', name: 'Regia', kind: 'group' },
				{ id: '39333@c.us', name: null, kind: 'contact' },
			],
		}),
	);
	try {
		const search = new EulabConnect().methods.listSearch.searchRecipients;
		const { results } = await search.call(fakeLoadOptions({ url: server.url }), 'Regia & co');
		assert.deepEqual(results, [
			{ name: 'Regia (Group)', value: '1203630001@g.us' },
			{ name: '39333 (Contact)', value: '39333@c.us' },
		]);
		await search.call(fakeLoadOptions({ url: server.url }));
		assert.deepEqual(
			server.seen.map((r) => r.path),
			['/v1/n8n/recipients?q=Regia%20%26%20co', '/v1/n8n/recipients'],
		);
	} finally {
		await server.close();
	}
});

test('send: a recipient picked from the list or typed goes out as a plain chat ID', async () => {
	for (const mode of ['list', 'id']) {
		const chatId = { __rl: true, mode, value: '1203630001@g.us', cachedResultName: 'Regia' };
		const { seen } = await run(ok(), { params: { ...send, chatId } });
		assert.equal((seen[0].body as any).chatId, '1203630001@g.us');
	}
	const empty = { __rl: true, mode: 'list', value: '' };
	const { error, seen } = await failure(ok(), { params: { ...send, chatId: empty } });
	assert.match(error.message, /recipient .*empty/);
	assert.equal(seen.length, 0);
});

test('dynamic options fail with a readable reason', async () => {
	const server = await startServer((_req, reply) =>
		json(reply, 403, { message: 'connection_revoked' }),
	);
	try {
		await assert.rejects(
			new EulabConnect().methods.loadOptions.getSessions.call(
				fakeLoadOptions({ url: server.url }),
			),
			/revoked/,
		);
	} finally {
		await server.close();
	}
});

const refusals: Array<[string, number, string, RegExp]> = [
	['expired license', 403, 'license_expired', /license has expired/],
	['revoked connection', 403, 'connection_revoked', /was revoked/],
	['daily limit', 429, 'n8n_daily_send_limit_reached', /daily sending limit/],
	['no connected session', 409, 'no_connected_session', /No WhatsApp session/],
];

for (const [name, code, message, expected] of refusals) {
	test(`errors: ${name} stops the node with a readable message`, async () => {
		const { error } = await failure((_req, reply) => json(reply, code, { message }), {
			params: send,
		});
		assert.equal(error.name, 'NodeOperationError');
		assert.match(error.message, expected);
		assert.equal(error.context.itemIndex, 0);
		assert.ok(!JSON.stringify([error.message, error.description]).includes(SECRET));
	});

	test(`errors: ${name} with continueOnFail becomes an item and the others go on`, async () => {
		const { out, seen } = await run(
			(req, reply) =>
				(req.body as any).text === 'n. 1'
					? json(reply, code, { message })
					: json(reply, 200, status('queued')),
			{ items: 3, continueOnFail: true, params: (i) => ({ ...send, text: `n. ${i}` }) },
		);
		assert.equal(seen.length, 3);
		assert.equal(out.length, 3);
		assert.match(String(out[1].json.error), expected);
		assert.equal(out[1].json.errorCode, message);
		assert.equal(out[1].json.httpStatus, code);
		assert.equal(out[1].json.idempotencyKey, `n8n_1042_${NODE_ID}_1`);
		assert.equal(out[1].json.deliveryUnknown, undefined);
		assert.deepEqual(out[1].pairedItem, { item: 1 });
		assert.equal(out[2].json.state, 'queued');
	});
}

test('errors: a server failure while sending says that delivery is unknown', async () => {
	const boom: Handler = (_req, reply) => json(reply, 502, {});
	const { error } = await failure(boom, { params: send });
	assert.match(error.description, /Get Delivery Status/);
	assert.ok(error.description.includes(`n8n_1042_${NODE_ID}_0`));
	const { out, seen } = await run(boom, { params: send, continueOnFail: true });
	assert.equal(seen.length, 1);
	assert.equal(out[0].json.deliveryUnknown, true);
});

test('errors: a dropped connection while sending is not retried by the node', async () => {
	const { out, seen } = await run((_req, reply) => reply.destroy(), {
		params: send,
		continueOnFail: true,
	});
	assert.equal(seen.length, 1);
	assert.equal(out[0].json.errorKind, 'network');
	assert.equal(out[0].json.deliveryUnknown, true);
	assert.ok(!JSON.stringify(out).includes(SECRET));
});

test('errors: a bad connection string is readable and honours continueOnFail', async () => {
	const { out, seen } = await run(ok(), {
		params: send,
		continueOnFail: true,
		connectionString: 'not a connection string!',
	});
	assert.equal(seen.length, 0);
	assert.match(String(out[0].json.error), /connection string is not valid/);
});

test('errors: a server without the actions API says so', async () => {
	const { error } = await failure(
		(_req, reply) => json(reply, 501, { message: 'n8n_actions_not_implemented' }),
		{ params: send },
	);
	assert.match(error.message, /not available yet/);
	assert.ok(!String(error.description ?? '').includes('Get Delivery Status'));
});

// Lettura delle conversazioni (sola lettura).
const me = (reply: Parameters<Handler>[1]) => json(reply, 200, { id: 'c-1', archiveId: 'a-1' });
/** Finto server: 230 righe, al massimo `limit` per pagina, cursore = indice di partenza. */
const paged =
	(field: 'conversations' | 'messages', total = 230): Handler =>
	(req, reply) => {
		if (req.path === '/v1/n8n/me') return me(reply);
		const query = new URL(req.path, 'http://x').searchParams;
		const limit = Number(query.get('limit'));
		const start = Number(query.get('after') ?? 0);
		const rows = Array.from({ length: Math.min(limit, total - start) }, (_, i) => ({
			chatId: `${start + i}@c.us`,
		}));
		const end = start + rows.length;
		json(reply, 200, { [field]: rows, cursor: end < total ? String(end) : null });
	};

test('conversation getAll: the number of the connection, pages of 100 at most, up to the limit', async () => {
	const { out, seen } = await run(paged('conversations'), {
		params: { resource: 'conversation', operation: 'getAll', limit: 150 },
	});
	assert.deepEqual(
		seen.map((r) => [r.method, r.path]),
		[
			['GET', '/v1/n8n/me'],
			['GET', '/v1/n8n/archives/a-1/conversations?limit=100'],
			['GET', '/v1/n8n/archives/a-1/conversations?limit=50&after=100'],
		],
	);
	assert.equal(out.length, 150);
	assert.equal(out[149].json.chatId, '149@c.us');
	assert.deepEqual(out[149].pairedItem, { item: 0 });
});

test('conversation getMessages: return all follows the cursor to the end', async () => {
	const { out, seen } = await run(paged('messages'), {
		params: {
			resource: 'conversation',
			operation: 'getMessages',
			conversationId: '39333@c.us',
			returnAll: true,
		},
	});
	assert.equal(out.length, 230);
	assert.equal(seen.length, 4);
	assert.equal(seen[1].path, '/v1/n8n/archives/a-1/messages?chat=39333%40c.us&limit=100');
});

test('conversation getMessages: without a chat ID nothing is read', async () => {
	const { error, seen } = await failure(paged('messages'), {
		params: { resource: 'conversation', operation: 'getMessages', conversationId: ' ' },
	});
	assert.match(error.message, /chat ID/);
	assert.equal(seen.length, 0);
});

test('conversation: a server with reading switched off says so', async () => {
	const { error } = await failure(
		(req, reply) =>
			req.path === '/v1/n8n/me' ? me(reply) : json(reply, 403, { message: 'scope_inactive' }),
		{ params: { resource: 'conversation', operation: 'getAll' } },
	);
	assert.match(error.message, /switched off/);
});

test('conversation: the AI tool variant of the node reads nothing', async () => {
	const server = await startServer(paged('conversations'));
	try {
		const context = fakeExecute({
			url: server.url,
			params: { resource: 'conversation', operation: 'getAll' },
		}) as any;
		const node = context.getNode();
		context.getNode = () => ({ ...node, type: `${node.type}Tool` });
		await assert.rejects(new EulabConnect().execute.call(context), /not available to AI agents/);
		assert.equal(server.seen.length, 0);
	} finally {
		await server.close();
	}
});

test('continue on fail: only the error output needs the item marked as failed', async () => {
	// n8n sostituisce il JSON di un elemento con `error` con il solo messaggio: si marca solo quando serve.
	const server = await startServer((_req, reply) =>
		json(reply, 403, { message: 'license_expired' }),
	);
	try {
		for (const [onError, marked] of [
			['continueRegularOutput', false],
			['continueErrorOutput', true],
		] as const) {
			const context = fakeExecute({ url: server.url, params: send, continueOnFail: true }) as any;
			const node = context.getNode();
			context.getNode = () => ({ ...node, onError });
			const [out] = await new EulabConnect().execute.call(context);
			assert.equal(out[0].error !== undefined, marked, onError);
			assert.equal(out[0].json.errorCode, 'license_expired');
			assert.equal(out[0].json.httpStatus, 403);
		}
	} finally {
		await server.close();
	}
});
