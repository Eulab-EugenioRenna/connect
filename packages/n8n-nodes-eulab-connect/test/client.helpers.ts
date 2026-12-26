/* eslint-disable -- test only: not shipped in the package (dist), uses node:test and node:http */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HttpResponse, Transport } from '../src/client';

export interface SeenRequest {
	method: string;
	path: string;
	headers: IncomingMessage['headers'];
	body: unknown;
}

export type Handler = (request: SeenRequest, reply: ServerResponse) => void;

/** Server simulato di Connect: registra le richieste e risponde come decide il test. */
export async function startServer(handler: Handler): Promise<{
	url: string;
	seen: SeenRequest[];
	close: () => Promise<void>;
}> {
	const seen: SeenRequest[] = [];
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => chunks.push(c));
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			const request: SeenRequest = {
				method: req.method ?? '',
				path: req.url ?? '',
				headers: req.headers,
				body: raw ? JSON.parse(raw) : undefined,
			};
			seen.push(request);
			handler(request, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		seen,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

export function json(reply: ServerResponse, status: number, body: unknown, headers = {}): void {
	reply.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	reply.end(JSON.stringify(body));
}

/** Trasporto di prova basato su `fetch` di Node. */
export const fetchTransport: Transport = async (request) => {
	const response = await fetch(request.url, {
		method: request.method,
		headers: request.headers,
		body: request.body === undefined ? undefined : JSON.stringify(request.body),
	});
	const text = await response.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : undefined;
	} catch {
		/* corpo non JSON: resta testo */
	}
	const headers: HttpResponse['headers'] = {};
	response.headers.forEach((value, key) => {
		headers[key] = value;
	});
	return { status: response.status, headers, body };
};
