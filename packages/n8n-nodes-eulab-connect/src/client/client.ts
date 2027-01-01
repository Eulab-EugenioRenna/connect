import { parseConnectionString } from './connection-string';
import { connectError, errorFromResponse, isKind } from './errors';
import type { HttpRequest, Transport } from './transport';
import type {
	ConnectionCredentials,
	N8nChatMessagePage,
	N8nConversationPage,
	N8nEventPage,
	N8nMe,
	N8nMessageStatus,
	N8nMessageWithdrawal,
	N8nPageOptions,
	N8nRecipientList,
	N8nSendMessageInput,
	N8nSessionList,
	N8nSubscription,
	N8nSubscriptionCreated,
	N8nSubscriptionInput,
	N8nVerifyResult,
} from './types';

export const API_PREFIX = '/v1/n8n';
const DEFAULT_TIMEOUT_MS = 30_000;

export interface ClientOptions {
	credentials: ConnectionCredentials;
	transport: Transport;
	timeoutMs?: number;
}

export interface EulabConnectClient {
	/** `GET /v1/n8n/me`: verifica credenziale (pulsante «Test»). */
	me(): Promise<N8nMe>;
	/** `GET /v1/n8n/sessions` */
	listSessions(): Promise<N8nSessionList>;
	/** `GET /v1/n8n/archives/:id/conversations` (ambito `n8n.read`). */
	listConversations(archiveId: string, page?: N8nPageOptions): Promise<N8nConversationPage>;
	/** `GET /v1/n8n/archives/:id/messages?chat=` (ambito `n8n.read`). */
	listMessages(
		archiveId: string,
		chatId: string,
		page?: N8nPageOptions,
	): Promise<N8nChatMessagePage>;
	/** `GET /v1/n8n/recipients?q=` */
	listRecipients(search?: string): Promise<N8nRecipientList>;
	/** `POST /v1/n8n/subscriptions` */
	createSubscription(input: N8nSubscriptionInput): Promise<N8nSubscriptionCreated>;
	/** `GET /v1/n8n/subscriptions/:id`; `null` se non esiste più (per `checkExists`). */
	getSubscription(id: string): Promise<N8nSubscription | null>;
	/** `DELETE /v1/n8n/subscriptions/:id`; idempotente: una sottoscrizione già assente non è un errore. */
	deleteSubscription(id: string): Promise<void>;
	/** `GET /v1/n8n/events` (polling opzionale). */
	pollEvents(options?: { after?: string; limit?: number }): Promise<N8nEventPage>;
	/** `POST /v1/n8n/messages`. La chiave di idempotenza è obbligatoria. */
	sendMessage(input: N8nSendMessageInput, idempotencyKey: string): Promise<N8nMessageStatus>;
	/** `GET /v1/n8n/messages/by-key/:key` */
	getMessageByKey(idempotencyKey: string): Promise<N8nMessageStatus>;
	/** `POST /v1/n8n/messages/by-key/:key/withdraw` */
	withdrawMessage(idempotencyKey: string): Promise<N8nMessageWithdrawal>;
	/** `POST /v1/n8n/verify` */
	verify(permission: string): Promise<N8nVerifyResult>;
}

/** Costruisce il client dalla stringa di connessione grezza (come salvata nella credenziale). */
export function createClientFromConnectionString(
	connectionString: unknown,
	transport: Transport,
	options: { timeoutMs?: number } = {},
): EulabConnectClient {
	return createClient({
		credentials: parseConnectionString(connectionString),
		transport,
		...options,
	});
}

export function createClient(options: ClientOptions): EulabConnectClient {
	const { credentials, transport } = options;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const base = credentials.apiUrl.replace(/\/+$/, '') + API_PREFIX;

	// Il segreto non deve mai finire in un messaggio d'errore o in un log.
	const redact = (text: string) =>
		credentials.secret ? text.split(credentials.secret).join('***') : text;

	async function call<T>(
		method: HttpRequest['method'],
		path: string,
		extra: {
			query?: Record<string, string | number | undefined>;
			body?: unknown;
			headers?: Record<string, string>;
		} = {},
	): Promise<T> {
		const query = Object.entries(extra.query ?? {})
			.filter((entry): entry is [string, string | number] => entry[1] !== undefined)
			.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
			.join('&');
		const request: HttpRequest = {
			method,
			url: base + path + (query ? `?${query}` : ''),
			headers: {
				Accept: 'application/json',
				Authorization: `Bearer ${credentials.secret}`,
				'x-n8n-connection': credentials.connectionId,
				...(extra.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
				...extra.headers,
			},
			body: extra.body,
			timeoutMs,
		};

		let response;
		try {
			response = await transport(request);
		} catch (error) {
			const raw = error instanceof Error ? error.message : String(error);
			throw connectError({
				kind: 'network',
				message: redact(`Could not reach EULAB Connect at ${credentials.apiUrl}: ${raw}`),
				cause: error,
			});
		}

		if (response.status < 200 || response.status >= 300) {
			const error = errorFromResponse(response.status, response.body, response.headers);
			error.message = redact(error.message);
			throw error;
		}
		return response.body as T;
	}

	const seg = (value: string) => encodeURIComponent(value);
	const requireKey = (key: string) => {
		if (typeof key !== 'string' || !key.trim()) {
			throw connectError({
				kind: 'validation',
				message: 'An idempotency key is required: without it a retry could send the message twice.',
			});
		}
		return key.trim();
	};

	return {
		me: () => call<N8nMe>('GET', '/me'),
		listSessions: () => call<N8nSessionList>('GET', '/sessions'),
		listConversations: (archiveId, page = {}) =>
			call<N8nConversationPage>('GET', `/archives/${seg(archiveId)}/conversations`, {
				query: { limit: page.limit, after: page.after },
			}),
		listMessages: (archiveId, chatId, page = {}) =>
			call<N8nChatMessagePage>('GET', `/archives/${seg(archiveId)}/messages`, {
				query: { chat: chatId, limit: page.limit, after: page.after },
			}),
		listRecipients: (search) =>
			call<N8nRecipientList>('GET', '/recipients', { query: { q: search?.trim() || undefined } }),
		createSubscription: (input) =>
			call<N8nSubscriptionCreated>('POST', '/subscriptions', { body: input }),
		getSubscription: (id) =>
			call<N8nSubscription | null>('GET', `/subscriptions/${seg(id)}`).catch((error: unknown) =>
				isKind(error, 'not_found') ? null : Promise.reject(error),
			),
		deleteSubscription: (id) =>
			call<unknown>('DELETE', `/subscriptions/${seg(id)}`).then(
				() => undefined,
				(error: unknown) => (isKind(error, 'not_found') ? undefined : Promise.reject(error)),
			),
		pollEvents: (opts = {}) =>
			call<N8nEventPage>('GET', '/events', { query: { after: opts.after, limit: opts.limit } }),
		sendMessage: async (input, key) =>
			call<N8nMessageStatus>('POST', '/messages', {
				body: input,
				headers: { 'Idempotency-Key': requireKey(key) },
			}),
		getMessageByKey: async (key) =>
			call<N8nMessageStatus>('GET', `/messages/by-key/${seg(requireKey(key))}`),
		withdrawMessage: async (key) =>
			call<N8nMessageWithdrawal>('POST', `/messages/by-key/${seg(requireKey(key))}/withdraw`, {
				body: {},
			}),
		verify: (permission) =>
			call<N8nVerifyResult>('POST', '/verify', { body: { function: permission } }),
	};
}

/**
 * Chiave di idempotenza stabile ai retry di n8n e nuova a una riesecuzione manuale:
 * deriva da esecuzione, nodo e indice dell'elemento (specifica §4).
 */
export function deriveIdempotencyKey(parts: {
	executionId: string;
	nodeName: string;
	itemIndex: number;
}): string {
	const clean = (value: string) => value.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 80);
	return `n8n.${clean(parts.executionId)}.${clean(parts.nodeName)}.${parts.itemIndex}`;
}
