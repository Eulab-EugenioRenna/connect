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

const MESSAGES: Record<string, { kind: EulabConnectErrorKind; text: string }> = {
	connection_revoked: {
		kind: 'connection_revoked',
		text: 'This connection was revoked in EULAB Connect. Create a new connection and update the credential.',
	},
	connection_expired: {
		kind: 'connection_expired',
		text: 'This connection has expired. Rotate it in EULAB Connect and paste the new connection string in the credential.',
	},
	license_expired: {
		kind: 'license_expired',
		text: 'The EULAB Connect license has expired, so nothing can be sent or received. Renew the license in EULAB Connect.',
	},
	license_inactive: {
		kind: 'license_expired',
		text: 'The EULAB Connect license is not active, or does not include this function.',
	},
	role_missing: {
		kind: 'permission_denied',
		text: 'The person who created this connection no longer has the role required for this action.',
	},
	permission_denied: {
		kind: 'permission_denied',
		text: 'The person who created this connection is not allowed to perform this action.',
	},
	scope_missing: {
		kind: 'scope_missing',
		text: 'This connection does not have the scope required for this action.',
	},
	daily_limit: {
		kind: 'daily_limit',
		text: 'The daily sending limit of this connection has been reached. It resets automatically; the limit can be changed in EULAB Connect.',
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

function readBody(body: unknown): { code?: string; text?: string } {
	if (typeof body === 'string') return { text: body.slice(0, 300) };
	if (typeof body !== 'object' || body === null) return {};
	const b = body as N8nErrorBody;
	const nested = typeof b.error === 'object' && b.error !== null ? b.error : undefined;
	const code = b.code ?? b.reason ?? nested?.code ?? nested?.reason;
	const text = b.message ?? nested?.message ?? (typeof b.error === 'string' ? b.error : undefined);
	return {
		code: typeof code === 'string' ? code : undefined,
		text: typeof text === 'string' ? text.slice(0, 300) : undefined,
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
