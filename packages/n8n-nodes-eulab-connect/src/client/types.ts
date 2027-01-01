/**
 * Tipi del contratto `/v1/n8n` (specifica EUL-2358, §7).
 *
 * Il contratto è una bozza che i figli 1-3 rendono definitiva: i campi qui sotto sono quelli
 * che il pacchetto usa davvero; il client ignora i campi in più e non si rompe se ne arrivano di nuovi.
 * Nessuna dipendenza runtime: i tipi riflettono (senza importarli) quelli di `@eulab/connect`.
 */

/** Ambiti (scope) della credenziale dedicata alla connessione. */
export type N8nScope = 'n8n.events' | 'n8n.send' | 'n8n.verify' | 'n8n.read';

/** Contenuto della «stringa di connessione» generata una volta sola dall'admin di Connect. */
export interface ConnectionCredentials {
	/** Base URL di Connect, senza barra finale e senza `/v1/n8n`. */
	apiUrl: string;
	connectionId: string;
	secret: string;
}

/** `GET /v1/n8n/me` */
export interface N8nMe {
	/** Id della connessione (UUID). */
	id: string;
	installationId: string;
	archiveId: string;
	/** Numero WhatsApp legato alla connessione. */
	number: string;
	label?: string;
	scopes: N8nScope[];
	status: 'active' | 'expired' | 'revoked';
	/** ISO 8601. */
	expiresAt: string;
	lastUsedAt?: string | null;
	/** Diritti attuali di chi ha creato la connessione (licenza, ruolo…): `allowed:false` spiega perché gli invii si fermano. */
	current?: { allowed: boolean; reason: string };
}

/** `GET /v1/n8n/sessions` */
export interface N8nSession {
	id: string;
	label?: string | null;
	number?: string | null;
	state: string;
}
export interface N8nSessionList {
	sessions: N8nSession[];
}

/** Eventi che il Trigger può sottoscrivere. */
export type N8nEventKind =
	| 'message.received'
	| 'message.interactive_response'
	| 'message.sent'
	| 'billing.subscription.updated'
	| 'message.ack'
	| 'bot.step'
	| 'bot.completed'
	| 'session.state';

/** `POST /v1/n8n/subscriptions` */
export interface N8nSubscriptionInput {
	url: string;
	events: N8nEventKind[];
	archiveId?: string;
}
/** Risposta di creazione: il `secret` di firma si vede solo qui. */
export interface N8nSubscriptionCreated {
	id: string;
	secret: string;
}
/** `GET /v1/n8n/subscriptions/:id` */
export interface N8nSubscription {
	id: string;
	url: string;
	events: N8nEventKind[];
	archiveId?: string | null;
	enabled: boolean;
	createdAt?: string;
}

/** Busta firmata di un evento (stessa del webhook esistente di Connect). */
export interface N8nEvent<T = unknown> {
	id: string;
	installationId: string;
	/** `null` per gli eventi che non nascono da una sessione WhatsApp (abbonamenti). */
	sessionId: string | null;
	kind: string;
	createdAt: string;
	payload: T;
}
/** `GET /v1/n8n/events?after=&limit=` (polling opzionale). */
export interface N8nEventPage {
	events: N8nEvent[];
	/** Cursore da passare come `after` alla chiamata successiva. */
	cursor: string | null;
}

/** `GET /v1/n8n/recipients`: gruppi e contatti già noti al numero. */
export interface N8nRecipient {
	id: string;
	name: string | null;
	kind: 'group' | 'contact';
}
export interface N8nRecipientList {
	recipients: N8nRecipient[];
}

/** `GET /v1/n8n/archives/:id/conversations`: solo testo, la più recente per prima. */
export interface N8nConversation {
	chatId: string;
	name: string | null;
	kind: 'group' | 'contact';
	lastMessageAt: string;
	lastMessageKind: string;
	lastMessageDirection: string;
	/** Vuoto se l'ultimo messaggio è un allegato senza testo. */
	lastMessageText: string;
}
export interface N8nConversationPage {
	conversations: N8nConversation[];
	/** Da passare come `after` per la pagina successiva; `null` sull'ultima. */
	cursor: string | null;
}
/** `GET /v1/n8n/archives/:id/messages?chat=`: solo testo, il più recente per primo. */
export interface N8nChatMessage {
	id: string;
	chatId: string;
	direction: string;
	kind: string;
	text: string;
	senderName: string | null;
	occurredAt: string;
}
export interface N8nChatMessagePage {
	messages: N8nChatMessage[];
	cursor: string | null;
}
export interface N8nPageOptions {
	/** 1–100, predefinito 50. */
	limit?: number;
	after?: string;
}

/** `POST /v1/n8n/messages` */
export interface N8nSendMessageInput {
	sessionId?: string;
	/** Destinatario: id chat o numero. */
	chatId: string;
	text: string;
}
export type N8nMessageState = 'queued' | 'sending' | 'sent' | 'failed' | 'uncertain' | 'cancelled';
/** Stesso esito dell'outbox di Connect. */
export interface N8nMessageStatus {
	id: string;
	sessionId: string;
	state: N8nMessageState;
	providerId: string | null;
	error: string | null;
	createdAt: string;
}
/** `POST /v1/n8n/messages/by-key/:key/withdraw`: il ritiro non annulla un effetto già partito. */
export type N8nMessageWithdrawal =
	| { outcome: 'withdrawn'; message: N8nMessageStatus }
	| { outcome: 'already_terminal'; message: N8nMessageStatus }
	| { outcome: 'effect_started'; message: N8nMessageStatus };

/** `POST /v1/n8n/verify` */
export interface N8nVerifyResult {
	allowed: boolean;
	reason: string;
}

/** Corpo d'errore tollerato (formato definitivo a carico del backend). */
export interface N8nErrorBody {
	code?: string;
	reason?: string;
	message?: string;
	error?: string | { code?: string; message?: string; reason?: string };
	statusCode?: number;
}
