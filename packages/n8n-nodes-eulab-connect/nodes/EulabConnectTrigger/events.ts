import type { IDataObject } from 'n8n-workflow';

import type { N8nEvent } from '../../src/client';

export interface TriggerSettings {
	events: string[];
	archiveId?: string;
	includeOwnMessages: boolean;
	privateChatsOnly: boolean;
}

/** Legge i parametri del nodo (stessa forma nelle funzioni di registrazione e di ricezione). */
export function readSettings(context: {
	getNodeParameter(name: string, fallback?: unknown): unknown;
}): TriggerSettings {
	const events = context.getNodeParameter('events', []) as string[];
	const options = context.getNodeParameter('options', {}) as IDataObject;
	const archiveId = String(options.archiveId ?? '').trim();
	return {
		events: [...events].sort(),
		archiveId: archiveId || undefined,
		includeOwnMessages: options.includeOwnMessages === true,
		privateChatsOnly: options.privateChatsOnly !== false,
	};
}

const DELIVERY_STATUS: Record<number, string> = {
	[-1]: 'error',
	0: 'pending',
	1: 'sent',
	2: 'delivered',
	3: 'read',
	4: 'played',
};

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const object = (value: unknown) =>
	(typeof value === 'object' && value !== null ? value : {}) as IDataObject;

/** La chat dell'evento. Gli ack arrivano grezzi dal motore WhatsApp: in ultimo la si legge dall'id. */
function chatOf(kind: string, payload: IDataObject): string | undefined {
	const direct = text(payload.chatId);
	if (direct) return direct;
	if (kind === 'message.sent') return text(payload.recipientId);
	if (kind !== 'message.ack') return undefined;
	const fromId = /^(?:true|false)_([^_]+@[a-z.]+)_/.exec(String(payload.id ?? ''));
	return text(payload.to) ?? fromId?.[1];
}

const isGroup = (chatId: string) => /@(g\.us|broadcast|newsletter)$/.test(chatId);

/** Filtro nel nodo, oltre a quello di Connect. */
export function matches(event: N8nEvent, settings: TriggerSettings): boolean {
	const { kind } = event;
	const payload = object(event.payload);
	if (!settings.events.includes(kind)) return false;
	if (settings.archiveId && payload.archiveId && payload.archiveId !== settings.archiveId) {
		return false;
	}
	const chatId = chatOf(kind, payload);
	if (settings.privateChatsOnly && chatId && isGroup(chatId)) return false;

	if (kind === 'message.received' || kind === 'message.interactive_response') {
		const incoming = payload.direction === 'in' && payload.fromMe !== true;
		if (!settings.includeOwnMessages && !incoming) return false;
		// La risposta a un pulsante arriva come entrambi gli eventi: se sono scelti tutti e due, parte una volta.
		if (
			kind === 'message.received' &&
			payload.kind === 'interactive_response' &&
			payload.direction === 'in' &&
			object(payload.body).selectedButtonId &&
			settings.events.includes('message.interactive_response')
		) {
			return false;
		}
	}
	return true;
}

/** Uscita del nodo: campi pronti in alto, payload originale in `payload` (vedi OUTPUT.md). */
export function toOutput(event: N8nEvent): IDataObject {
	const { kind } = event;
	const payload = object(event.payload);
	const body = object(payload.body);
	const chatId = chatOf(kind, payload);
	const isMessage = kind === 'message.received' || kind === 'message.interactive_response';
	const isBot = kind === 'bot.step' || kind === 'bot.completed';
	const isAck = kind === 'message.ack';
	const isBilling = kind === 'billing.subscription.updated';
	const subscription = object(payload.subscription);

	const fields: Record<string, unknown> = {
		eventId: event.id,
		event: kind,
		createdAt: event.createdAt,
		installationId: event.installationId,
		sessionId: event.sessionId ?? undefined,
		archiveId: payload.archiveId ?? undefined,
		chatId,
		isGroup: chatId ? isGroup(chatId) : undefined,
		messageId: payload.messageId,
		providerId: payload.providerId ?? (isAck ? payload.id : undefined),
		outboxId: payload.outboxId,
		direction: payload.direction,
		fromMe: payload.fromMe,
		senderId: payload.senderId,
		senderName: body.senderName ?? undefined,
		recipientId: payload.recipientId,
		messageType: isMessage ? payload.kind : undefined,
		text: isMessage ? body.text : undefined,
		selectedButtonId: body.selectedButtonId ?? undefined,
		quotedText: body.quotedText ?? undefined,
		mimetype: body.mimetype ?? undefined,
		filename: body.filename ?? undefined,
		hasMedia: isMessage ? body.mediaAvailable === true : undefined,
		occurredAt: payload.occurredAt ?? payload.observedAt,
		ack: isAck ? payload.ack : undefined,
		deliveryStatus: isAck ? DELIVERY_STATUS[payload.ack as number] : undefined,
		botNodeId: isBot ? (payload.nodeId ?? undefined) : undefined,
		botRevision: isBot ? payload.revision : undefined,
		answers: isBot ? payload.answers : undefined,
		outcome: isBot ? (payload.outcome ?? undefined) : undefined,
		sessionState: kind === 'session.state' ? payload.state : undefined,
		// Abbonamenti: i campi per decidere; l'oggetto intero è in `payload.subscription`.
		reason: isBilling ? payload.reason : undefined,
		appId: isBilling ? subscription.appId : undefined,
		customerId: isBilling ? subscription.customerId : undefined,
		localTenantId: isBilling ? subscription.localTenantId : undefined,
		plan: isBilling ? subscription.plan : undefined,
		status: isBilling ? subscription.status : undefined,
		access: isBilling ? subscription.access : undefined,
		currentPeriodEnd: isBilling ? subscription.currentPeriodEnd : undefined,
		cancelAtPeriodEnd: isBilling ? subscription.cancelAtPeriodEnd : undefined,
		// Il nodo «EULAB Connect» risponde a `payload.chatId`: lo si garantisce anche per invii e consegne.
		payload: chatId ? { ...payload, chatId } : payload,
	};
	return Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined),
	) as IDataObject;
}
