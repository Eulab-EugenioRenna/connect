/* eslint-disable -- test only: not shipped in the package (dist) */
import type { IExecuteFunctions, ILoadOptionsFunctions, INodeExecutionData } from 'n8n-workflow';
import { EulabConnectApi } from '../credentials/EulabConnectApi.credentials';
import { encodeConnectionString } from '../src/client';
import { fetchTransport } from './client.helpers';

export const SECRET = 'topsecret-value-123';
export const NODE_ID = '5f0c2a34-9d1b-4c7e-8a55-0b6f3d2e1a10';

export interface FakeOptions {
	url: string;
	/** Parametri del nodo: uguali per tutti gli elementi, o calcolati per indice. */
	params: Record<string, unknown> | ((itemIndex: number) => Record<string, unknown>);
	items?: number;
	executionId?: string;
	runIndex?: number;
	continueOnFail?: boolean;
	connectionString?: string;
}

/** Quello che n8n fa per `httpRequestWithAuthentication`: applica `authenticate` della credenziale e chiama. */
function helpers(connectionString: string) {
	return {
		async httpRequestWithAuthentication(this: unknown, type: string, options: any) {
			if (type !== 'eulabConnectApi') throw new Error('unexpected credential type ' + type);
			const authenticate = new EulabConnectApi().authenticate as (c: any, o: any) => Promise<any>;
			const signed = await authenticate({ connectionString }, options);
			const response = await fetchTransport({
				method: signed.method,
				url: signed.url,
				headers: signed.headers,
				body: signed.body,
			});
			return { statusCode: response.status, headers: response.headers, body: response.body };
		},
	};
}

function context(options: FakeOptions) {
	const connectionString =
		options.connectionString ??
		encodeConnectionString({ apiUrl: options.url, connectionId: 'c-1', secret: SECRET });
	return {
		helpers: helpers(connectionString),
		getCredentials: async () => ({ connectionString }),
		getNode: () => ({
			id: NODE_ID,
			name: 'EULAB Connect',
			type: 'n8n-nodes-eulab-connect.eulabConnect',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
	};
}

export function fakeExecute(options: FakeOptions): IExecuteFunctions {
	const items: INodeExecutionData[] = Array.from({ length: options.items ?? 1 }, (_, i) => ({
		json: { i },
	}));
	return {
		...context(options),
		getInputData: () => items,
		getExecutionId: () => options.executionId ?? '1042',
		getWorkflowDataProxy: () => ({ $runIndex: options.runIndex ?? 0 }),
		continueOnFail: () => options.continueOnFail ?? false,
		getNodeParameter: (name: string, itemIndex: number, fallback?: unknown, options_?: any) => {
			const params =
				typeof options.params === 'function' ? options.params(itemIndex) : options.params;
			const value = name in params ? params[name] : fallback;
			// Come n8n: con `extractValue` un campo con elenco dà il valore, un testo semplice resta com'è.
			const locator = value as { __rl?: boolean; value?: unknown } | undefined;
			return options_?.extractValue && locator?.__rl ? locator.value : value;
		},
	} as unknown as IExecuteFunctions;
}

export function fakeLoadOptions(options: Omit<FakeOptions, 'params'>): ILoadOptionsFunctions {
	return context({ ...options, params: {} }) as unknown as ILoadOptionsFunctions;
}
