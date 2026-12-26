/* eslint-disable -- test only: not shipped in the package (dist) */
import { createHmac, randomUUID } from 'node:crypto';
import type { IHookFunctions, IWebhookFunctions } from 'n8n-workflow';
import { EulabConnectApi } from '../credentials/EulabConnectApi.credentials';
import { encodeConnectionString } from '../src/client';
import { fetchTransport, json, startServer } from './client.helpers';

/** Connect simulato: solo le sottoscrizioni del Trigger (EUL-2365 non è ancora disponibile). */
export async function fakeConnect() {
	const subscriptions = new Map<string, any>();
	const state = { failDelete: false };
	const server = await startServer((request, reply) => {
		const id = request.path.split('/')[4];
		if (request.method === 'POST' && request.path === '/v1/n8n/subscriptions') {
			const created = { id: randomUUID(), secret: 'whsec_' + randomUUID() };
			subscriptions.set(created.id, { ...(request.body as object), ...created });
			return json(reply, 201, created);
		}
		const found = subscriptions.get(id);
		if (!found) return json(reply, 404, { message: 'Not Found', statusCode: 404 });
		if (request.method === 'DELETE') {
			if (state.failDelete) return json(reply, 500, { message: 'boom' });
			subscriptions.delete(id);
			return json(reply, 200, {});
		}
		const { secret, ...visible } = found;
		return json(reply, 200, { ...visible, enabled: true });
	});
	return Object.assign(state, server, { subscriptions });
}

export function fakeHook(options: {
	url: string;
	webhookUrl: string;
	staticData: object;
	params?: Record<string, unknown>;
	activationMode?: string;
}): IHookFunctions {
	const connectionString = encodeConnectionString({
		apiUrl: options.url,
		connectionId: 'c-1',
		secret: 'connection-secret',
	});
	const params: Record<string, unknown> = { events: ['message.received'], ...options.params };
	return {
		getNodeWebhookUrl: () => options.webhookUrl,
		getWorkflowStaticData: () => options.staticData,
		getActivationMode: () => options.activationMode ?? 'activate',
		getNodeParameter: (name: string, fallback?: unknown) => params[name] ?? fallback,
		getCredentials: async () => ({ connectionString }),
		getNode: () => ({ name: 'EULAB Connect Trigger', parameters: {} }),
		logger: { warn: () => {} },
		helpers: {
			async httpRequestWithAuthentication(this: unknown, _type: string, request: any) {
				const authenticate = new EulabConnectApi().authenticate as (c: any, o: any) => Promise<any>;
				const prepared = await authenticate({ connectionString }, request);
				const response = await fetchTransport(prepared);
				return { statusCode: response.status, headers: response.headers, body: response.body };
			},
		},
	} as unknown as IHookFunctions;
}

/** Come Connect firma una consegna: HMAC-SHA256 di `<timestamp>.<corpo>`. */
export function signed(
	event: { id: string },
	secret: string,
	options: { timestamp?: number } = {},
) {
	const rawBody = Buffer.from(JSON.stringify(event));
	const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
	return {
		rawBody,
		headers: {
			'x-eulab-event-id': event.id,
			'x-eulab-timestamp': timestamp,
			'x-eulab-signature': createHmac('sha256', secret)
				.update(`${timestamp}.${rawBody.toString()}`)
				.digest('hex'),
		} as Record<string, string | undefined>,
	};
}

export function fakeWebhook(options: {
	staticData: object;
	headers: Record<string, string | undefined>;
	rawBody?: Buffer;
	params?: Record<string, unknown>;
	/** Il corpo grezzo compare solo dopo `readRawBody()`. */
	lazy?: boolean;
}) {
	const response: { status?: number; body?: unknown } = {};
	const request: { rawBody?: Buffer; readRawBody?: () => Promise<void> } = {
		rawBody: options.lazy ? undefined : options.rawBody,
	};
	if (options.lazy) request.readRawBody = async () => void (request.rawBody = options.rawBody);
	const params: Record<string, unknown> = { events: ['message.received'], ...options.params };
	const reply = {
		status(code: number) {
			response.status = code;
			return reply;
		},
		json(body: unknown) {
			response.body = body;
			return reply;
		},
	};
	const context = {
		getRequestObject: () => request,
		getResponseObject: () => reply,
		getHeaderData: () => options.headers,
		getWorkflowStaticData: () => options.staticData,
		getNodeParameter: (name: string, fallback?: unknown) => params[name] ?? fallback,
		helpers: { returnJsonArray: (item: object) => [{ json: item }] },
	} as unknown as IWebhookFunctions;
	return { context, response };
}
