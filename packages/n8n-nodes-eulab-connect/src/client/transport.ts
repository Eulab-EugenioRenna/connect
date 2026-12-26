export interface HttpRequest {
	method: 'GET' | 'POST' | 'DELETE';
	url: string;
	headers: Record<string, string>;
	body?: unknown;
	timeoutMs?: number;
}

export interface HttpResponse {
	status: number;
	headers: Record<string, unknown>;
	/** Corpo già interpretato come JSON se possibile, altrimenti testo. */
	body: unknown;
}

/** Il client non sceglie come fare HTTP: lo fa chi lo usa (nodo n8n, prova, altro). */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

/** Forma minima di `this.helpers.httpRequest` di n8n: nessun import di n8n-workflow a runtime. */
export type N8nHttpRequestHelper = (options: {
	method: 'GET' | 'POST' | 'DELETE';
	url: string;
	headers?: Record<string, string>;
	body?: unknown;
	json?: boolean;
	timeout?: number;
	returnFullResponse: true;
	ignoreHttpStatusErrors: true;
}) => Promise<{ statusCode: number; headers?: Record<string, unknown>; body?: unknown }>;

/**
 * Adatta `this.helpers.httpRequest` (nodi) al client.
 * Le risposte non 2xx non lanciano: le traduce il client in errori leggibili.
 */
export function createN8nTransport(httpRequest: N8nHttpRequestHelper): Transport {
	return async (request) => {
		const response = await httpRequest({
			method: request.method,
			url: request.url,
			headers: request.headers,
			body: request.body,
			json: true,
			timeout: request.timeoutMs,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		});
		return {
			status: response.statusCode,
			headers: response.headers ?? {},
			body: response.body,
		};
	};
}
