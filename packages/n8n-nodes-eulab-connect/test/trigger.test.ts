/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EulabConnectTrigger } from '../nodes/EulabConnectTrigger/EulabConnectTrigger.node';
import { fakeHook, fakeWebhook, fakeConnect, signed } from './trigger.helpers';

const node = new EulabConnectTrigger();
const hooks = node.webhookMethods.default;
const PROD = 'https://n8n.example.com/webhook/abc/webhook';
const TEST = 'https://n8n.example.com/webhook-test/abc/webhook';
const run = (options: Parameters<typeof fakeWebhook>[0]) => {
	const fake = fakeWebhook(options);
	return node.webhook.call(fake.context).then((result) => ({ result, ...fake }));
};

const chatMessage = (over: Record<string, unknown> = {}) => ({
	messageId: 'm-1',
	providerId: 'false_393331234567@c.us_3EB0AAA',
	sessionId: 's-1',
	archiveId: 'a-1',
	chatId: '393331234567@c.us',
	direction: 'in',
	fromMe: false,
	senderId: '393331234567@c.us',
	recipientId: '390000000000@c.us',
	occurredAt: '2026-12-26T10:00:00.000Z',
	kind: 'chat',
	body: { text: 'Ciao', senderName: 'Mario', quotedText: null, selectedButtonId: null },
	...over,
});
const envelope = (kind = 'message.received', payload: unknown = chatMessage()) => ({
	id: randomUUID(),
	kind,
	createdAt: '2026-12-26T10:00:01.000Z',
	installationId: 'i-1',
	sessionId: 's-1',
	payload,
});

/** Workflow attivo: registra la sottoscrizione e restituisce dati statici + segreto. */
async function activated(params: Record<string, unknown> = {}) {
	const connect = await fakeConnect();
	const staticData: Record<string, any> = {};
	const context = fakeHook({ url: connect.url, webhookUrl: PROD, staticData, params });
	assert.equal(await hooks.checkExists.call(context), false);
	assert.equal(await hooks.create.call(context), true);
	const [subscription] = [...connect.subscriptions.values()];
	return { connect, staticData, context, subscription, secret: subscription.secret as string };
}
const workflowJson = (result: any) => result.workflowData?.[0]?.[0]?.json;

test('activation registers the URL, checkExists finds it, deactivation removes it', async () => {
	const { connect, staticData, context, subscription } = await activated();
	try {
		assert.equal(subscription.url, PROD);
		assert.deepEqual(subscription.events, ['message.received']);
		assert.equal('includeOwnMessages' in subscription, false);
		assert.equal('archiveId' in subscription, false);
		assert.equal(staticData.subscriptions[PROD].id, subscription.id);
		assert.equal(staticData.subscriptions[PROD].secret, subscription.secret);
		assert.equal(await hooks.checkExists.call(context), true);
		assert.equal(await hooks.delete.call(context), true);
		assert.equal(connect.subscriptions.size, 0);
		assert.deepEqual(staticData.subscriptions, {});
		assert.equal(await hooks.delete.call(context), true);
	} finally {
		await connect.close();
	}
});

test('checkExists is false (and nothing stays behind) when removed or configuration changed', async () => {
	const { connect, staticData, subscription } = await activated();
	try {
		const changed = fakeHook({
			url: connect.url,
			webhookUrl: PROD,
			staticData,
			params: {
				events: ['bot.completed'],
				options: { includeOwnMessages: true, archiveId: 'a-1' },
			},
		});
		assert.equal(await hooks.checkExists.call(changed), false);
		assert.equal(connect.subscriptions.size, 0);
		await hooks.create.call(changed);
		const [created] = [...connect.subscriptions.values()];
		assert.notEqual(created.id, subscription.id);
		assert.equal(created.includeOwnMessages, true);
		assert.equal(created.archiveId, 'a-1');
		connect.subscriptions.clear();
		assert.equal(await hooks.checkExists.call(changed), false);
		assert.deepEqual(staticData.subscriptions, {});
	} finally {
		await connect.close();
	}
});

test('no event type selected: activation fails without registering', async () => {
	const connect = await fakeConnect();
	try {
		const context = fakeHook({
			url: connect.url,
			webhookUrl: PROD,
			staticData: {},
			params: { events: [] },
		});
		await assert.rejects(hooks.create.call(context), /at least one event/i);
		assert.equal(connect.seen.length, 0);
	} finally {
		await connect.close();
	}
});

test('a failed removal keeps id and secret, the next activation cleans up', async () => {
	const { connect, staticData, context, subscription } = await activated();
	try {
		connect.failDelete = true;
		assert.equal(await hooks.delete.call(context), false);
		assert.equal(staticData.subscriptions[PROD].id, subscription.id);
		connect.failDelete = false;
		assert.equal(await hooks.delete.call(context), true);
		assert.equal(connect.subscriptions.size, 0);
	} finally {
		await connect.close();
	}
});

test('manual test: the test URL gets its own subscription, removed without touching production', async () => {
	const { connect, staticData, subscription, secret } = await activated();
	try {
		// n8n passa alla prova i dati statici del workflow salvato (con la sottoscrizione di produzione).
		const testData = structuredClone(staticData);
		const manual = fakeHook({
			url: connect.url,
			webhookUrl: TEST,
			staticData: testData,
			activationMode: 'manual',
		});
		assert.equal(await hooks.checkExists.call(manual), false);
		await hooks.create.call(manual);
		assert.equal(connect.subscriptions.size, 2);
		const testSecret = testData.subscriptions[TEST].secret;

		// In `webhook()` n8n non dice da quale URL è arrivata la chiamata: vale il segreto che firma.
		for (const key of [testSecret, secret]) {
			const { result } = await run({ staticData: testData, ...signed(envelope(), key) });
			assert.ok(workflowJson(result));
		}

		assert.equal(await hooks.delete.call(manual), true);
		assert.deepEqual([...connect.subscriptions.keys()], [subscription.id]);
		assert.deepEqual(Object.keys(testData.subscriptions), [PROD]);
	} finally {
		await connect.close();
	}
});

test('activation on a new public URL removes the subscription of the old one', async () => {
	const { connect, staticData } = await activated();
	try {
		const moved = 'https://new.example.com/webhook/abc/webhook';
		const context = fakeHook({ url: connect.url, webhookUrl: moved, staticData });
		assert.equal(await hooks.checkExists.call(context), false);
		await hooks.create.call(context);
		assert.deepEqual(
			[...connect.subscriptions.values()].map((s) => s.url),
			[moved],
		);
		assert.deepEqual(Object.keys(staticData.subscriptions), [moved]);
	} finally {
		await connect.close();
	}
});

test('valid signature: the workflow starts with ready-made fields and the raw payload', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const event = envelope();
		const { result, response } = await run({ staticData, ...signed(event, secret) });
		assert.equal(response.status, undefined);
		const out = workflowJson(result);
		assert.equal(out.eventId, event.id);
		assert.equal(out.event, 'message.received');
		assert.equal(out.chatId, '393331234567@c.us');
		assert.equal(out.text, 'Ciao');
		assert.equal(out.senderName, 'Mario');
		assert.equal(out.fromMe, false);
		assert.equal(out.isGroup, false);
		assert.equal(out.payload.chatId, '393331234567@c.us');
	} finally {
		await connect.close();
	}
});

test('wrong signature, altered body, old or future timestamp, missing headers: 401, nothing starts', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const event = envelope();
		const good = signed(event, secret);
		const now = Math.floor(Date.now() / 1000);
		const bad = [
			signed(event, 'another-secret'),
			{ ...good, rawBody: Buffer.from(good.rawBody.toString().replace('Ciao', 'Addio')) },
			signed(event, secret, { timestamp: now - 301 }),
			signed(event, secret, { timestamp: now + 301 }),
			{ ...good, headers: { ...good.headers, 'x-eulab-signature': undefined } },
			{ ...good, headers: { ...good.headers, 'x-eulab-timestamp': undefined } },
			{ ...good, headers: { ...good.headers, 'x-eulab-signature': 'abc' } },
			// L'header dell'id non è firmato: deve coincidere con l'id nel corpo.
			{ ...good, headers: { ...good.headers, 'x-eulab-event-id': randomUUID() } },
			{ ...good, rawBody: undefined },
		];
		for (const delivery of bad) {
			const { result, response } = await run({ staticData, ...delivery });
			assert.equal(response.status, 401);
			assert.equal(result.noWebhookResponse, true);
			assert.equal(result.workflowData, undefined);
		}
		assert.equal(staticData.seen, undefined);
		// Una consegna rifiutata non «consuma» l'id: quella buona passa.
		const { result } = await run({ staticData, ...good });
		assert.ok(workflowJson(result));
	} finally {
		await connect.close();
	}
});

test('a delivery without any subscription is refused', async () => {
	const { result, response } = await run({ staticData: {}, ...signed(envelope(), 'x') });
	assert.equal(response.status, 401);
	assert.equal(result.workflowData, undefined);
});

test('raw bytes are what gets verified, also when n8n has not read them yet', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const event = envelope('message.received', chatMessage({ body: { text: 'perché ☕' } }));
		const raw = Buffer.from(JSON.stringify(event, null, 3));
		const timestamp = String(Math.floor(Date.now() / 1000));
		const signature = createHmac('sha256', secret)
			.update(`${timestamp}.`)
			.update(raw)
			.digest('hex');
		const headers = {
			'x-eulab-event-id': event.id,
			'x-eulab-timestamp': timestamp,
			'x-eulab-signature': signature,
		};
		const { result } = await run({ staticData, headers, rawBody: raw, lazy: true });
		assert.equal(workflowJson(result).text, 'perché ☕');
	} finally {
		await connect.close();
	}
});

test('redelivery and replay of a seen event: 2xx and no second run', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const event = envelope();
		const first = await run({ staticData, ...signed(event, secret) });
		assert.ok(workflowJson(first.result));
		const replay = await run({ staticData, ...signed(event, secret) });
		const retry = await run({
			staticData,
			...signed(event, secret, { timestamp: Math.floor(Date.now() / 1000) - 60 }),
		});
		for (const { result, response } of [replay, retry]) {
			assert.equal(result.workflowData, undefined);
			assert.equal(result.noWebhookResponse, undefined);
			assert.equal(response.status, undefined);
			assert.deepEqual(result.webhookResponse, { received: true, duplicate: true });
		}
	} finally {
		await connect.close();
	}
});

test('remembered ids are bounded and expire', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const now = Math.floor(Date.now() / 1000);
		staticData.seen = { expired: now - 1 };
		for (let i = 0; i < 1000; i++) staticData.seen[`old-${i}`] = now + 100 + i;
		const event = envelope();
		await run({ staticData, ...signed(event, secret) });
		assert.equal(Object.keys(staticData.seen).length, 1000);
		assert.ok(staticData.seen[event.id] > now + 3600);
		assert.equal('expired' in staticData.seen, false);
		assert.equal('old-0' in staticData.seen, false);
	} finally {
		await connect.close();
	}
});

test('filters: own messages, groups, event types, archive', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const starts = async (kind: string, payload: unknown, params: Record<string, unknown> = {}) => {
			const { result, response } = await run({
				staticData,
				params,
				...signed(envelope(kind, payload), secret),
			});
			assert.equal(response.status, undefined);
			return result.workflowData !== undefined;
		};
		const own = chatMessage({ direction: 'out', fromMe: true });
		const unknown = chatMessage({ direction: 'unknown', fromMe: null });
		const group = chatMessage({ chatId: '39333-1600000000@g.us' });
		const status = chatMessage({ chatId: 'status@broadcast' });
		const lid = chatMessage({ chatId: '123456789@lid' });

		assert.equal(await starts('message.received', own), false);
		assert.equal(await starts('message.received', unknown), false);
		assert.equal(
			await starts('message.received', own, { options: { includeOwnMessages: true } }),
			true,
		);
		assert.equal(await starts('message.received', group), false);
		assert.equal(await starts('message.received', status), false);
		assert.equal(await starts('message.received', lid), true);
		assert.equal(
			await starts('message.received', group, { options: { privateChatsOnly: false } }),
			true,
		);
		assert.equal(await starts('message.sent', chatMessage()), false);
		assert.equal(
			await starts('message.received', chatMessage(), { options: { archiveId: 'a-2' } }),
			false,
		);
		assert.equal(
			await starts('message.received', chatMessage(), { options: { archiveId: 'a-1' } }),
			true,
		);

		// «Inviato» e «consegna» riguardano per natura i propri messaggi: l'opzione non li esclude.
		const sent = {
			outboxId: 'o-1',
			chatId: undefined,
			recipientId: '393331234567@c.us',
			fromMe: true,
		};
		assert.equal(await starts('message.sent', sent, { events: ['message.sent'] }), true);
		const groupSent = { ...sent, recipientId: '39333-1600000000@g.us' };
		assert.equal(await starts('message.sent', groupSent, { events: ['message.sent'] }), false);
		const groupAck = { id: 'true_39333-1600000000@g.us_3EB0', ack: 3 };
		assert.equal(await starts('message.ack', groupAck, { events: ['message.ack'] }), false);
		assert.equal(
			await starts(
				'session.state',
				{ state: 'qr', archiveId: null },
				{ events: ['session.state'] },
			),
			true,
		);
	} finally {
		await connect.close();
	}
});

test('a button reply starts once when both received and interactive response are selected', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const reply = chatMessage({
			kind: 'interactive_response',
			body: { text: 'Sì', selectedButtonId: 'yes' },
		});
		const starts = async (kind: string, events: string[]) =>
			(await run({ staticData, params: { events }, ...signed(envelope(kind, reply), secret) }))
				.result.workflowData !== undefined;
		const both = ['message.received', 'message.interactive_response'];
		assert.equal(await starts('message.received', both), false);
		assert.equal(await starts('message.interactive_response', both), true);
		assert.equal(await starts('message.received', ['message.received']), true);
	} finally {
		await connect.close();
	}
});

test('delivery, bot and session events expose their fields', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const out = async (kind: string, payload: unknown) =>
			workflowJson(
				(
					await run({
						staticData,
						params: { events: [kind] },
						...signed(envelope(kind, payload), secret),
					})
				).result,
			);
		const ack = await out('message.ack', {
			id: 'true_393331234567@c.us_3EB0',
			to: '393331234567@c.us',
			ack: 3,
		});
		assert.equal(ack.providerId, 'true_393331234567@c.us_3EB0');
		assert.equal(ack.deliveryStatus, 'read');
		assert.equal(ack.chatId, '393331234567@c.us');
		assert.equal(ack.payload.chatId, '393331234567@c.us');
		const bot = await out('bot.completed', {
			chatId: '393331234567@c.us',
			messageId: 'm-9',
			outboxId: 'o-9',
			nodeId: null,
			revision: 2,
			answers: { nome: 'Mario' },
			outcome: 'lead',
		});
		assert.deepEqual(bot.answers, { nome: 'Mario' });
		assert.equal(bot.outcome, 'lead');
		assert.equal(bot.botRevision, 2);
		const session = await out('session.state', {
			sessionId: 's-1',
			archiveId: null,
			state: 'disconnected',
		});
		assert.equal(session.sessionState, 'disconnected');
		assert.equal('chatId' in session, false);
	} finally {
		await connect.close();
	}
});

test('the example output in OUTPUT.md is what the node really produces', async () => {
	const { connect, staticData, secret } = await activated();
	try {
		const doc = readFileSync('nodes/EulabConnectTrigger/OUTPUT.md', 'utf8');
		const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(doc)![1]);
		const event = {
			id: example.eventId,
			kind: example.event,
			createdAt: example.createdAt,
			installationId: example.installationId,
			sessionId: example.sessionId,
			payload: example.payload,
		};
		const { result } = await run({ staticData, ...signed(event, secret) });
		assert.deepEqual(workflowJson(result), example);
	} finally {
		await connect.close();
	}
});

test('the node declares a POST webhook that answers on receipt, and no event is preselected beyond messages', () => {
	assert.deepEqual(node.description.webhooks, [
		{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' },
	]);
	const byName = Object.fromEntries(node.description.properties.map((p) => [p.name, p]));
	assert.deepEqual(byName.events.default, ['message.received']);
});
