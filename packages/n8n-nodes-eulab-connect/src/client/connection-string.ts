import { connectError } from './errors';
import type { EulabConnectError } from './errors';
import type { ConnectionCredentials } from './types';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function base64ToUtf8(value: string): string {
	const normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
	if (!/^[A-Za-z0-9+/]*$/.test(normalized) || normalized.length % 4 === 1) {
		throw new Error('not base64');
	}
	const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function invalid(detail: string): EulabConnectError {
	return connectError({
		kind: 'connection_string',
		message: `The connection string is not valid: ${detail}. Generate a new one in EULAB Connect (Admin → Integrations → n8n) and paste it again.`,
	});
}

/** Normalizza e valida l'URL di Connect: solo HTTPS, tranne il loopback per le prove locali. */
export function normalizeApiUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw invalid('the server address is not a URL');
	}
	const secure = url.protocol === 'https:';
	const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
	if (!secure && !local) throw invalid('the server address must use https');
	if (url.username || url.password)
		throw invalid('the server address must not contain credentials');
	if (url.search || url.hash)
		throw invalid('the server address must not contain a query or fragment');
	return url.origin + url.pathname.replace(/\/+$/, '');
}

/**
 * Decodifica la «stringa di connessione»: base64 (o base64url) di `{apiUrl, connectionId, secret}`.
 * Accetta anche il JSON in chiaro e ignora spazi e a capo introdotti dal copia/incolla.
 */
export function parseConnectionString(input: unknown): ConnectionCredentials {
	if (typeof input !== 'string' || !input.trim()) {
		throw invalid('it is empty');
	}
	const compact = input.replace(/\s+/g, '');
	let json: string;
	if (compact.startsWith('{')) {
		json = input.trim();
	} else {
		try {
			json = base64ToUtf8(compact);
		} catch {
			throw invalid('it is not base64');
		}
	}
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		throw invalid('its content is not JSON');
	}
	if (typeof data !== 'object' || data === null) throw invalid('its content is not an object');
	const { apiUrl, connectionId, secret } = data as Record<string, unknown>;
	for (const [name, value] of [
		['apiUrl', apiUrl],
		['connectionId', connectionId],
		['secret', secret],
	] as const) {
		if (typeof value !== 'string' || !value.trim()) throw invalid(`the field "${name}" is missing`);
	}
	return {
		apiUrl: normalizeApiUrl((apiUrl as string).trim()),
		connectionId: (connectionId as string).trim(),
		secret: (secret as string).trim(),
	};
}

/** Costruisce una stringa di connessione (uso: prove e strumenti; la genera il backend di Connect). */
export function encodeConnectionString(credentials: ConnectionCredentials): string {
	const bytes = new TextEncoder().encode(JSON.stringify(credentials));
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}
