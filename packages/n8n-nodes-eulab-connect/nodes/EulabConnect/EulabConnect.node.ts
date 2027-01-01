import type {
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchResult,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { connectClient, describeFailure, prepareOperation, recipientList, sessionList } from './actions';
import type { Operation } from './actions';
import { properties } from './properties';

export class EulabConnect implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'EULAB Connect',
		name: 'eulabConnect',
		icon: { light: 'file:eulab-connect.svg', dark: 'file:eulab-connect.dark.svg' },
		group: ['output'],
		version: [1],
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		usableAsTool: true,
		description: 'Send WhatsApp messages, check delivery and read conversations through EULAB Connect',
		defaults: { name: 'EULAB Connect' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'eulabConnectApi', required: true }],
		properties,
	};

	methods = {
		listSearch: {
			async searchRecipients(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				try {
					const recipients = await recipientList(await connectClient(this), filter);
					return {
						results: recipients.map(({ id, name, kind }) => ({
							name: `${name || id.split('@')[0]} (${kind === 'group' ? 'Group' : 'Contact'})`,
							value: id,
						})),
					};
				} catch (error) {
					throw new NodeOperationError(this.getNode(), describeFailure(error).message);
				}
			},
		},
		loadOptions: {
			async getSessions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				try {
					const sessions = await sessionList(await connectClient(this));
					return [
						{ name: 'Automatic (Chosen by EULAB Connect)', value: '' },
						...sessions.map(({ id, label, number, state }) => ({
							name: `${[label, number].filter(Boolean).join(' · ') || id} (${state})`,
							value: id,
						})),
					];
				} catch (error) {
					throw new NodeOperationError(this.getNode(), describeFailure(error).message);
				}
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		// Un elemento alla volta: niente raffiche verso WhatsApp e nessun reinvio automatico.
		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			let operation: Operation | undefined;
			try {
				operation = prepareOperation(this, itemIndex);
				const results = await operation.run(await connectClient(this, itemIndex));
				for (const json of results) {
					returnData.push({ json, pairedItem: { item: itemIndex } });
				}
			} catch (error) {
				const failure = describeFailure(error, operation);
				if (this.continueOnFail()) {
					const item: INodeExecutionData = { json: failure.json, pairedItem: { item: itemIndex } };
					// «Continue (Using Error Output)»: n8n manda sull'uscita di errore solo gli elementi con
					// `error` (e ne tiene il solo messaggio). Negli altri casi restano codice e stato HTTP.
					if (this.getNode().onError === 'continueErrorOutput') {
						item.error = new NodeOperationError(this.getNode(), failure.message, {
							itemIndex,
							description: failure.description,
						});
					}
					returnData.push(item);
					continue;
				}
				throw new NodeOperationError(this.getNode(), failure.message, {
					itemIndex,
					description: failure.description,
				});
			}
		}

		return [returnData];
	}
}
