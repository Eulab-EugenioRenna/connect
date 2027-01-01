import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
} from 'n8n-workflow';

import {
	EulabConnectError,
	connectError,
	createClientFromConnectionString,
	createN8nTransport,
	deriveIdempotencyKey,
	describeReason,
} from '../../src/client';
import type { EulabConnectClient, N8nRecipient, N8nSession } from '../../src/client';

const CREDENTIAL = 'eulabConnectApi';

/** Formato accettato da Connect per le chiavi di idempotenza: niente punti né spazi. */
const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/;

export async function connectClient(
	context: IExecuteFunctions | ILoadOptionsFunctions,
	itemIndex?: number,
): Promise<EulabConnectClient> {
	const credentials = await context.getCredentials(CREDENTIAL, itemIndex);
	const transport = createN8nTransport((options) =>
		context.helpers.httpRequestWithAuthentication.call(
			context,
			CREDENTIAL,
			options as IHttpRequestOptions,
		),
	);
	return createClientFromConnectionString(credentials.connectionString, transport);
}

/**
 * Chiave stabile ai retry di n8n e nuova a ogni esecuzione. Nei cicli («Loop Over Items») l'indice
 * dell'elemento riparte da zero a ogni giro: senza il numero del giro i messaggi successivi
 * verrebbero scartati come doppioni.
 */
function defaultKey(context: IExecuteFunctions, itemIndex: number): string {
	const node = context.getNode();
	const key = deriveIdempotencyKey({
		executionId: context.getExecutionId(),
		nodeName: node.id || node.name,
		itemIndex,
	}).replace(/\./g, '_');
	const runIndex = Number(context.getWorkflowDataProxy(itemIndex).$runIndex) || 0;
	return runIndex > 0 ? `${key}_r${runIndex}` : key;
}

function invalid(message: string): EulabConnectError {
	return connectError({ kind: 'validation', message });
}

function text(context: IExecuteFunctions, name: string, itemIndex: number): string {
	// `extractValue` legge anche il campo con elenco; un testo semplice (flussi della 0.1.0) passa com'è.
	return String(context.getNodeParameter(name, itemIndex, '', { extractValue: true }) ?? '').trim();
}

function checkKey(key: string): string {
	if (!KEY_FORMAT.test(key)) {
		throw invalid('The idempotency key must be 8 to 128 letters, digits, "_" or "-".');
	}
	return key;
}

/** Il client non controlla il corpo delle risposte 2xx: un proxy può rispondere con una pagina HTML. */
function answer<T>(body: T): T & IDataObject {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		throw connectError({
			kind: 'unexpected_response',
			message: 'Unexpected answer from EULAB Connect. Check the server address in the credential.',
		});
	}
	return body as T & IDataObject;
}

export async function sessionList(client: EulabConnectClient): Promise<N8nSession[]> {
	const { sessions } = answer(await client.listSessions());
	return Array.isArray(sessions) ? sessions : [];
}

export async function recipientList(
	client: EulabConnectClient,
	search?: string,
): Promise<N8nRecipient[]> {
	const { recipients } = answer(await client.listRecipients(search));
	return Array.isArray(recipients) ? recipients : [];
}

/** Legge pagina dopo pagina (al massimo 100 per volta) finché non ne ha `wanted` o sono finite. */
async function pages(
	wanted: number,
	page: (limit: number, after?: string) => Promise<{ rows: unknown; cursor: unknown }>,
): Promise<IDataObject[]> {
	const found: IDataObject[] = [];
	let after: string | undefined;
	do {
		const { rows, cursor } = await page(Math.min(100, wanted - found.length), after);
		if (!Array.isArray(rows)) {
			throw connectError({
				kind: 'unexpected_response',
				message: 'Unexpected answer from EULAB Connect. Check the server address in the credential.',
			});
		}
		found.push(...(rows as IDataObject[]));
		// Un cursore che non avanza, o una pagina vuota, non deve far girare il nodo all'infinito.
		after = rows.length && typeof cursor === 'string' && cursor !== after ? cursor : undefined;
	} while (after && found.length < wanted);
	return found;
}

/** Il numero letto è quello della connessione: lo dice Connect, non lo sceglie il workflow. */
async function ownArchive(client: EulabConnectClient): Promise<string> {
	const { archiveId } = answer(await client.me());
	if (!archiveId) {
		throw connectError({
			kind: 'unexpected_response',
			message: 'EULAB Connect did not say which number this connection reads.',
		});
	}
	return archiveId;
}

function howMany(context: IExecuteFunctions, itemIndex: number): number {
	if (context.getNodeParameter('returnAll', itemIndex, false) === true) return Infinity;
	return Math.max(1, Math.floor(Number(context.getNodeParameter('limit', itemIndex, 50)) || 50));
}

export interface Operation {
	/** Chiave del messaggio a cui si riferisce l'operazione: va riportata anche quando fallisce. */
	idempotencyKey?: string;
	/** Vero se un guasto può lasciare il dubbio che il messaggio sia partito. */
	sends: boolean;
	run(client: EulabConnectClient): Promise<IDataObject[]>;
}

/** Legge i parametri di un elemento e prepara l'operazione, senza ancora chiamare Connect. */
export function prepareOperation(context: IExecuteFunctions, itemIndex: number): Operation {
	const resource = context.getNodeParameter('resource', itemIndex) as string;
	const operation = context.getNodeParameter('operation', itemIndex) as string;

	// La lettura non è uno strumento per agenti AI: la variante «tool» del nodo la rifiuta prima di ogni richiesta.
	if (resource === 'conversation' && context.getNode().type.endsWith('Tool')) {
		throw invalid('Reading conversations is not available to AI agents: nothing was read.');
	}

	switch (`${resource}.${operation}`) {
		case 'conversation.getAll': {
			const wanted = howMany(context, itemIndex);
			return {
				sends: false,
				async run(client) {
					const archiveId = await ownArchive(client);
					return pages(wanted, async (limit, after) => {
						const page = answer(await client.listConversations(archiveId, { limit, after }));
						return { rows: page.conversations, cursor: page.cursor };
					});
				},
			};
		}
		case 'conversation.getMessages': {
			const chatId = text(context, 'conversationId', itemIndex);
			const wanted = howMany(context, itemIndex);
			return {
				sends: false,
				async run(client) {
					if (!chatId) throw invalid('The chat ID of the conversation is empty.');
					const archiveId = await ownArchive(client);
					return pages(wanted, async (limit, after) => {
						const page = answer(await client.listMessages(archiveId, chatId, { limit, after }));
						return { rows: page.messages, cursor: page.cursor };
					});
				},
			};
		}
		case 'message.send': {
			const extra = context.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject;
			const idempotencyKey = String(extra.idempotencyKey ?? '').trim();
			const replyOnly = context.getNodeParameter('replyOnly', itemIndex, false) === true;
			const chatId = text(context, replyOnly ? 'senderChatId' : 'chatId', itemIndex);
			const body = String(context.getNodeParameter('text', itemIndex, '') ?? '');
			const sessionId = text(context, 'sessionId', itemIndex);
			const key = idempotencyKey || defaultKey(context, itemIndex);
			return {
				idempotencyKey: key,
				sends: true,
				async run(client) {
					checkKey(key);
					if (!chatId) {
						throw invalid(
							replyOnly
								? 'Reply only to the sender is on, but there is no sender chat ID: nothing was sent.'
								: 'The recipient ("To") is empty.',
						);
					}
					if (!body.trim()) throw invalid('The text of the message is empty.');
					const message = answer(
						await client.sendMessage(
							{ ...(sessionId ? { sessionId } : {}), chatId, text: body },
							key,
						),
					);
					// `uncertain` e `failed` sono esiti: escono come dati e non si reinvia.
					return [{ ...message, chatId, idempotencyKey: key }];
				},
			};
		}
		case 'message.getStatus':
		case 'message.withdraw': {
			const key = text(context, 'idempotencyKey', itemIndex);
			return {
				idempotencyKey: key,
				sends: false,
				async run(client) {
					checkKey(key);
					const result = answer(
						operation === 'withdraw'
							? await client.withdrawMessage(key)
							: await client.getMessageByKey(key),
					);
					return [{ ...result, idempotencyKey: key }];
				},
			};
		}
		case 'permission.verify': {
			const permission = text(context, 'permission', itemIndex);
			return {
				sends: false,
				async run(client) {
					if (!permission) throw invalid('The name of the function to check is empty.');
					const result = answer(await client.verify(permission));
					const description = describeReason(result.reason);
					return [
						{
							permission,
							...result,
							...(description ? { reasonDescription: description } : {}),
						},
					];
				},
			};
		}
		case 'session.getAll':
			return {
				sends: false,
				async run(client) {
					return (await sessionList(client)).map((session) => ({ ...session }));
				},
			};
		default:
			throw invalid(`The operation "${resource}.${operation}" is not supported.`);
	}
}

export interface Failure {
	message: string;
	description?: string;
	/** Elemento in uscita quando «continue on fail» è attivo. */
	json: IDataObject;
}

export function describeFailure(error: unknown, operation?: Operation): Failure {
	const message = error instanceof Error ? error.message : String(error);
	const known = error instanceof EulabConnectError ? error : undefined;
	const key = operation?.idempotencyKey;
	// Richiesta partita ma senza una risposta valida: Connect può averla accettata.
	const deliveryUnknown =
		!!operation?.sends &&
		!!known &&
		known.status !== 501 &&
		['network', 'server', 'unexpected_response'].includes(known.kind);

	const hints: string[] = [];
	if (deliveryUnknown) {
		hints.push(
			`It is not known whether EULAB Connect accepted the message. Check it with Message → Get Delivery Status and the key ${key}. Sending again with the same key does not send it twice.`,
		);
	}
	if (known?.retryAfterSeconds !== undefined) {
		hints.push(`Try again in ${known.retryAfterSeconds} seconds.`);
	}

	const json: IDataObject = { error: message };
	const details: IDataObject = {
		errorKind: known?.kind,
		errorCode: known?.code,
		httpStatus: known?.status,
		retryAfterSeconds: known?.retryAfterSeconds,
		idempotencyKey: key || undefined,
		deliveryUnknown: deliveryUnknown || undefined,
	};
	for (const [name, value] of Object.entries(details)) {
		if (value !== undefined) json[name] = value;
	}
	return { message, description: hints.join(' ') || undefined, json };
}
