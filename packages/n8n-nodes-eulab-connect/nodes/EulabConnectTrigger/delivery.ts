import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IDataObject } from 'n8n-workflow';

import type { N8nEvent } from '../../src/client';

const TOLERANCE_SECONDS = 300;
// Connect ritenta per pochi minuti, ma se il runner resta fermo una consegna può ripartire molto dopo.
const REMEMBER_SECONDS = 24 * 3600;
const REMEMBER_MAX = 1000;

type Headers = Record<string, string | string[] | undefined>;

/**
 * Autentica una consegna: HMAC-SHA256 di `<timestamp>.<corpo grezzo>`, timestamp entro 5 minuti.
 * `secrets` sono quelli delle sottoscrizioni del nodo (produzione ed eventualmente prova).
 * Restituisce l'evento, o `undefined` se la consegna va rifiutata.
 */
export function verifyDelivery(
	rawBody: Buffer | undefined,
	headers: Headers,
	secrets: string[],
	nowSeconds: number,
): N8nEvent | undefined {
	const timestamp = headers['x-eulab-timestamp'];
	const received = headers['x-eulab-signature'];
	if (!rawBody || typeof timestamp !== 'string' || typeof received !== 'string') return undefined;
	if (!/^\d+$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(received)) return undefined;
	if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return undefined;

	const expected = Buffer.from(received, 'hex');
	const authentic = secrets.some((secret) =>
		timingSafeEqual(
			createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest(),
			expected,
		),
	);
	if (!authentic) return undefined;

	let event: N8nEvent;
	try {
		event = JSON.parse(rawBody.toString('utf8')) as N8nEvent;
	} catch {
		return undefined;
	}
	// L'header con l'id non è coperto dalla firma: conta l'id nel corpo, e i due devono coincidere.
	if (typeof event?.id !== 'string' || !event.id || typeof event.kind !== 'string')
		return undefined;
	return event.id === headers['x-eulab-event-id'] ? event : undefined;
}

/**
 * Segna l'evento come visto nei dati statici. `false` se era già arrivato.
 * La mappa viene sempre riassegnata: n8n salva i dati statici solo se cambia una proprietà di primo livello.
 */
export function rememberEvent(staticData: IDataObject, id: string, nowSeconds: number): boolean {
	const seen = (staticData.seen ?? {}) as Record<string, number>;
	if (seen[id] > nowSeconds) return false;
	const kept = Object.entries(seen)
		.filter(([, expires]) => expires > nowSeconds)
		.sort(([, a], [, b]) => b - a)
		.slice(0, REMEMBER_MAX - 1);
	staticData.seen = { ...Object.fromEntries(kept), [id]: nowSeconds + REMEMBER_SECONDS };
	return true;
}
