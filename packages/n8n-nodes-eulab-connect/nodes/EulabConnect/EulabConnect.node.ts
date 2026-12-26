// SEGNAPOSTO (EUL-2363): il nodo «EULAB Connect» (azioni) lo scrive il figlio 8 e sostituisce questo file.
import type { INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

export class EulabConnect implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'EULAB Connect',
		name: 'eulabConnect',
		icon: { light: 'file:eulab-connect.svg', dark: 'file:eulab-connect.dark.svg' },
		group: ['output'],
		version: [1],
		subtitle: '={{$parameter["operation"]}}',
		usableAsTool: true,
		description: 'Send WhatsApp messages and check delivery through EULAB Connect',
		defaults: { name: 'EULAB Connect' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'eulabConnectApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Placeholder',
						value: 'placeholder',
						action: 'Placeholder until the actions node is built',
					},
				],
				default: 'placeholder',
			},
		],
	};
}
