import type {
	IAuthenticate,
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	IHttpRequestOptions,
	INodeProperties,
} from 'n8n-workflow';
import { API_PREFIX, parseConnectionString } from '../src/client';

export class EulabConnectApi implements ICredentialType {
	name = 'eulabConnectApi';

	displayName = 'EULAB Connect API';

	icon = {
		light: 'file:eulab-connect.svg',
		dark: 'file:eulab-connect.dark.svg',
	} as const;

	documentationUrl =
		'https://github.com/Eulab-EugenioRenna/connect/tree/main/packages/n8n-nodes-eulab-connect#credentials';

	properties: INodeProperties[] = [
		// La stringa contiene il segreto della connessione: va cifrata e mascherata.
		// eslint-disable-next-line @n8n/community-nodes/credential-unnecessary-password
		{
			displayName: 'Connection String',
			name: 'connectionString',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Generated once in EULAB Connect: Admin → Integrations → n8n. It contains the server address, the connection ID and its secret.',
		},
	];

	// La stringa contiene indirizzo, id e segreto: la decodifica il client condiviso.
	// Qui riscriviamo la richiesta del test (e di ogni chiamata autenticata da n8n) con i valori decodificati.
	authenticate: IAuthenticate = async (
		credentials: ICredentialDataDecryptedObject,
		requestOptions: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> => {
		const { apiUrl, connectionId, secret } = parseConnectionString(credentials.connectionString);
		return {
			...requestOptions,
			baseURL: apiUrl + API_PREFIX,
			headers: {
				...requestOptions.headers,
				Authorization: `Bearer ${secret}`,
				'x-n8n-connection': connectionId,
			},
		};
	};

	// Pulsante «Test»: `GET /v1/n8n/me`. Il baseURL qui è solo un segnaposto: lo sostituisce `authenticate`.
	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://connect.invalid/v1/n8n',
			url: '/me',
			method: 'GET',
		},
	};
}
