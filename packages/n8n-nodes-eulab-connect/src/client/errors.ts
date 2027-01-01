import type { N8nErrorBody } from './types';

export type EulabConnectErrorKind =
	| 'connection_string'
	| 'network'
	| 'unauthorized'
	| 'connection_revoked'
	| 'connection_expired'
	| 'license_expired'
	| 'permission_denied'
	| 'scope_missing'
	| 'rate_limited'
	| 'daily_limit'
	| 'not_found'
	| 'conflict'
	| 'validation'
	| 'origin_rejected'
	| 'server'
	| 'unexpected_response';

export interface EulabConnectErrorInit {
	kind: EulabConnectErrorKind;
	message: string;
	status?: number;
	/** Codice del server, se presente. */
	code?: string;
	/** Secondi da attendere (header `Retry-After`), se presenti. */
	retryAfterSeconds?: number;
	cause?: unknown;
}

/** Errore del client: `message` è già leggibile da una persona e non contiene mai il segreto. */
export class EulabConnectError extends Error {
	readonly kind: EulabConnectErrorKind;
	readonly status?: number;
	readonly code?: string;
	readonly retryAfterSeconds?: number;

	constructor(init: EulabConnectErrorInit) {
		super(init.message);
		this.name = 'EulabConnectError';
		this.kind = init.kind;
		this.status = init.status;
		this.code = init.code;
		this.retryAfterSeconds = init.retryAfterSeconds;
		if (init.cause !== undefined) (this as { cause?: unknown }).cause = init.cause;
	}

	/** Vero se ripetere la stessa richiesta ha senso (rete, 5xx, limite di frequenza). */
	get retryable(): boolean {
		return this.kind === 'network' || this.kind === 'server' || this.kind === 'rate_limited';
	}
}

type Entry = { kind: EulabConnectErrorKind; text: string };

const ASK_ADMIN = 'Ask the administrator of the EULAB Connect installation.';
const AUTHOR_LOST = 'The person who created this connection can no longer perform this action';

/**
 * Motivi che Connect restituisce (nel campo `message` degli errori NestJS, in `reason` di `/verify`
 * e in `current.reason` di `/me`) e testo leggibile da mostrare in n8n.
 */
const MESSAGES: Record<string, Entry> = {
	// Stato della connessione
	connection_revoked: {
		kind: 'connection_revoked',
		text: 'This connection was revoked in EULAB Connect. Create a new connection and update the credential.',
	},
	connection_expired: {
		kind: 'connection_expired',
		text: 'This connection has expired. Rotate it in EULAB Connect and paste the new connection string in the credential.',
	},
	n8n_credential_invalid: {
		kind: 'unauthorized',
		text: 'EULAB Connect did not accept the connection: the connection ID or the secret is wrong, or it was rotated. Paste the current connection string in the credential.',
	},
	server_authorization_required: {
		kind: 'origin_rejected',
		text: 'EULAB Connect rejected the request because it looks like it comes from a browser. The connection can only be used from a server.',
	},
	scope_not_granted: {
		kind: 'scope_missing',
		text: 'This connection does not have the scope required for this action. Create a connection with the right scopes.',
	},
	n8n_billing_not_granted: {
		kind: 'scope_missing',
		text: 'This connection cannot receive subscription events. An EULAB Connect admin must create a connection with the billing scope.',
	},
	n8n_billing_admin_required: {
		kind: 'scope_missing',
		text: 'Subscription events stop because whoever created this connection is no longer an EULAB Connect admin.',
	},
	scope_missing: {
		kind: 'scope_missing',
		text: 'This connection does not have the scope required for this action.',
	},
	archive_scope_mismatch: {
		kind: 'permission_denied',
		text: 'The WhatsApp number of this connection is no longer served by the installation. Create a new connection.',
	},
	connection_author_required: {
		kind: 'permission_denied',
		text: 'Only the person who created this connection can do this.',
	},
	// Diritti della persona che ha creato la connessione (licenza, ruolo, identità)
	license_expired: {
		kind: 'license_expired',
		text: 'The EULAB Connect license has expired, so nothing can be sent or received. Renew the license in EULAB Connect.',
	},
	license_inactive: {
		kind: 'license_expired',
		text: 'The EULAB Connect license is not active. ' + ASK_ADMIN,
	},
	feature_not_purchased: {
		kind: 'license_expired',
		text: 'The license does not include this function. ' + ASK_ADMIN,
	},
	feature_disabled: {
		kind: 'license_expired',
		text: 'This function is switched off in the EULAB Connect license. ' + ASK_ADMIN,
	},
	catalog_inactive: {
		kind: 'license_expired',
		text: 'This function is not available in the EULAB Connect catalog. ' + ASK_ADMIN,
	},
	installation_disabled: {
		kind: 'permission_denied',
		text: 'The EULAB Connect installation is disabled. ' + ASK_ADMIN,
	},
	installation_missing: {
		kind: 'permission_denied',
		text: 'The EULAB Connect installation of this connection no longer exists.',
	},
	identity_disabled: {
		kind: 'permission_denied',
		text:
			AUTHOR_LOST + ': their account is disabled. Create a new connection with an active person.',
	},
	identity_provider_disabled: {
		kind: 'permission_denied',
		text:
			AUTHOR_LOST + ': their account is disabled. Create a new connection with an active person.',
	},
	identity_provider_missing: {
		kind: 'permission_denied',
		text:
			AUTHOR_LOST +
			': their account no longer exists. Create a new connection with an active person.',
	},
	identity_not_linked: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': their account is not linked to the installation.',
	},
	membership_disabled: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': they are no longer a member of the installation.',
	},
	access_revoked: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': their access was revoked.',
	},
	permission_denied: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': they no longer have the role required for it.',
	},
	role_missing: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': they no longer have the required role.',
	},
	delegation_revoked: {
		kind: 'connection_revoked',
		text: 'This connection was revoked in EULAB Connect. Create a new connection and update the credential.',
	},
	delegation_expired: {
		kind: 'connection_expired',
		text: 'This connection has expired. Rotate it in EULAB Connect and paste the new connection string in the credential.',
	},
	delegation_scope_mismatch: {
		kind: 'permission_denied',
		text: 'The connection no longer matches its installation. Create a new connection.',
	},
	connection_rotated: {
		kind: 'unauthorized',
		text: 'The secret of this connection was rotated while the request was running. Paste the current connection string in the credential.',
	},
	connection_scope_mismatch: {
		kind: 'permission_denied',
		text: 'The connection no longer matches its installation. Create a new connection.',
	},
	n8n_connection_inactive: {
		kind: 'permission_denied',
		text: 'This connection is no longer active: it was revoked or has expired, or its number left the installation. Check it in EULAB Connect.',
	},
	scope_inactive: {
		kind: 'scope_missing',
		text: 'Reading conversations is switched off on this EULAB Connect server. Ask its administrator to turn it on (N8N_READ_ENABLED).',
	},
	installation_or_identity_missing: {
		kind: 'permission_denied',
		text: 'EULAB Connect could not identify the person or the installation of this connection. Create a new connection.',
	},
	open_registration_scope: {
		kind: 'permission_denied',
		text: AUTHOR_LOST + ': their kind of account does not include this function.',
	},
	// Limiti, sessioni e conflitti
	n8n_daily_send_limit_reached: {
		kind: 'daily_limit',
		text: 'The daily sending limit of this connection has been reached: nothing was sent. The count starts again at midnight UTC.',
	},
	no_connected_session: {
		kind: 'conflict',
		text: 'No WhatsApp session of this number is connected: nothing was sent. Reconnect the number in EULAB Connect.',
	},
	session_scope_mismatch: {
		kind: 'conflict',
		text: 'The chosen WhatsApp session is not connected or does not belong to this connection: nothing was sent. Choose another one, or leave it automatic.',
	},
	n8n_message_not_found: {
		kind: 'not_found',
		text: 'EULAB Connect has no message with this idempotency key for this connection.',
	},
	n8n_cursor_invalid: {
		kind: 'validation',
		text: 'EULAB Connect did not accept the page cursor. Start again from the first page.',
	},
	// Webhook del Trigger
	n8n_subscription_limit: {
		kind: 'conflict',
		text: 'This connection already has 5 webhooks, the maximum. Deactivate a workflow that uses it, or create another connection.',
	},
	n8n_subscription_not_found: {
		kind: 'not_found',
		text: 'EULAB Connect no longer has this webhook. Deactivate and activate the workflow again.',
	},
	n8n_subscription_inactive: {
		kind: 'permission_denied',
		text: 'This webhook is no longer active in EULAB Connect. Deactivate and activate the workflow again.',
	},
	n8n_webhook_url_rejected: {
		kind: 'validation',
		text: 'EULAB Connect does not accept this webhook address: it must be HTTPS on port 443, without user name or "#". Set the public address of n8n (N8N_WEBHOOK_URL).',
	},
	n8n_webhook_dns_unavailable: {
		kind: 'validation',
		text: 'EULAB Connect cannot resolve the host of this webhook address to an IPv4 address. Check the public address of n8n (N8N_WEBHOOK_URL).',
	},
	n8n_webhook_private_address: {
		kind: 'validation',
		text: 'EULAB Connect does not send events to private or local addresses. Set the public address of n8n (N8N_WEBHOOK_URL).',
	},
	rate_limited: {
		kind: 'rate_limited',
		text: 'EULAB Connect is limiting the request rate. Try again shortly.',
	},
	origin_rejected: {
		kind: 'origin_rejected',
		text: 'EULAB Connect rejected the request because it looks like it comes from a browser. The connection can only be used from a server.',
	},
	idempotency_conflict: {
		kind: 'conflict',
		text: 'The same idempotency key was already used with different content.',
	},
};

/** Testo leggibile per un motivo di Connect (`/verify`, `/me` → `current.reason`); `undefined` se sconosciuto o `granted`. */
export function describeReason(reason: string | null | undefined): string | undefined {
	return reason ? MESSAGES[reason.toLowerCase()]?.text : undefined;
}

/** Le funzioni dell'API non ancora disponibili su questa versione di Connect rispondono 501 `n8n_*_not_implemented`. */
const NOT_IMPLEMENTED = /^n8n_[a-z_]+_not_implemented$/;
const CODE_LIKE = /^[a-z][a-z0-9_]*$/;

function readBody(body: unknown): { code?: string; text?: string } {
	if (typeof body === 'string') return { text: body.slice(0, 300) };
	if (typeof body !== 'object' || body === null) return {};
	const b = body as N8nErrorBody;
	const nested = typeof b.error === 'object' && b.error !== null ? b.error : undefined;
	const message =
		b.message ?? nested?.message ?? (typeof b.error === 'string' ? b.error : undefined);
	// NestJS mette il codice macchina (`connection_revoked`…) nel campo `message`.
	const explicit = b.code ?? b.reason ?? nested?.code ?? nested?.reason;
	const code =
		typeof explicit === 'string'
			? explicit
			: typeof message === 'string' && CODE_LIKE.test(message)
				? message
				: undefined;
	return {
		code,
		text: typeof message === 'string' && message !== code ? message.slice(0, 300) : undefined,
	};
}

function header(headers: Record<string, unknown>, name: string): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === name) {
			const v = Array.isArray(value) ? value[0] : value;
			return typeof v === 'string' ? v : undefined;
		}
	}
	return undefined;
}

/** Traduce una risposta non 2xx in un errore con un motivo leggibile. */
export function errorFromResponse(
	status: number,
	body: unknown,
	headers: Record<string, unknown> = {},
): EulabConnectError {
	const { code, text } = readBody(body);
	const retryAfter = Number(header(headers, 'retry-after'));
	const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined;
	const known = code ? MESSAGES[code.toLowerCase()] : undefined;
	const detail = text ? ` (${text})` : '';
	const base = { status, code, retryAfterSeconds };

	if (known) {
		return new EulabConnectError({ ...base, kind: known.kind, message: known.text });
	}
	if (code && NOT_IMPLEMENTED.test(code)) {
		return new EulabConnectError({
			...base,
			kind: 'server',
			message:
				'This function is not available yet on this EULAB Connect server. Update EULAB Connect or use an earlier version of this node.',
		});
	}
	if (status === 401) {
		return new EulabConnectError({
			...base,
			kind: 'unauthorized',
			message: `EULAB Connect did not accept the connection (wrong, revoked or expired secret). Check the connection string in the credential${detail}.`,
		});
	}
	if (status === 402) {
		return new EulabConnectError({
			...base,
			kind: 'license_expired',
			message: `The EULAB Connect license does not cover this action${detail}.`,
		});
	}
	if (status === 403) {
		return new EulabConnectError({
			...base,
			kind: 'permission_denied',
			message: `The connection is not allowed to perform this action${detail}.`,
		});
	}
	if (status === 404) {
		return new EulabConnectError({
			...base,
			kind: 'not_found',
			message: `EULAB Connect could not find what was requested${detail}.`,
		});
	}
	if (status === 409) {
		return new EulabConnectError({ ...base, kind: 'conflict', message: `Conflict${detail}.` });
	}
	if (status === 400 || status === 422) {
		return new EulabConnectError({
			...base,
			kind: 'validation',
			message: `EULAB Connect rejected the request${detail || ': invalid data'}.`,
		});
	}
	if (status === 429) {
		return new EulabConnectError({
			...base,
			kind: 'rate_limited',
			message: `EULAB Connect is limiting the request rate. Try again shortly${detail}.`,
		});
	}
	if (status >= 500) {
		return new EulabConnectError({
			...base,
			kind: 'server',
			message: `EULAB Connect had a problem (HTTP ${status}). Try again later${detail}.`,
		});
	}
	return new EulabConnectError({
		...base,
		kind: 'unexpected_response',
		message: `Unexpected answer from EULAB Connect (HTTP ${status})${detail}.`,
	});
}

/** Crea un errore del client (le righe `throw connectError(...)` evitano `throw new` fuori dai nodi). */
export function connectError(init: EulabConnectErrorInit): EulabConnectError {
	return new EulabConnectError(init);
}

export function isKind(error: unknown, kind: EulabConnectErrorKind): boolean {
	return error instanceof EulabConnectError && error.kind === kind;
}
