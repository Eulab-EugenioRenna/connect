// SEGNAPOSTO (EUL-2363): il nodo «EULAB Connect Trigger» lo scrive il figlio 7 e sostituisce questo file.
import type { INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

export class EulabConnectTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'EULAB Connect Trigger',
		name: 'eulabConnectTrigger',
		icon: { light: 'file:eulab-connect.svg', dark: 'file:eulab-connect.dark.svg' },
		group: ['trigger'],
		version: [1],
		subtitle: '={{$parameter["events"]}}',
		description: 'Starts a workflow when EULAB Connect receives a WhatsApp event',
		defaults: { name: 'EULAB Connect Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'eulabConnectApi', required: true }],
		properties: [],
	};
}
