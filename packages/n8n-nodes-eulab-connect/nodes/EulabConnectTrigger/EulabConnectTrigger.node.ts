import type {
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { rememberEvent, verifyDelivery } from './delivery';
import { matches, readSettings, toOutput } from './events';
import { checkExists, create, delete as remove, subscriptionsOf } from './subscriptions';

/** n8n conserva il corpo grezzo sulla richiesta: la firma si verifica su quei byte, non sul JSON riscritto. */
interface RawRequest {
	rawBody?: Buffer;
	readRawBody?: () => Promise<void>;
}

export class EulabConnectTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'EULAB Connect Trigger',
		name: 'eulabConnectTrigger',
		icon: { light: 'file:eulab-connect.svg', dark: 'file:eulab-connect.dark.svg' },
		group: ['trigger'],
		version: [1],
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts a workflow on EULAB Connect events: WhatsApp and subscriptions',
		defaults: { name: 'EULAB Connect Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'eulabConnectApi', required: true }],
		webhooks: [
			{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' },
		],
		properties: [
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				options: [
					{
						name: 'Bot Completed',
						value: 'bot.completed',
						description: 'The IVR bot finished and collected the answers',
					},
					{ name: 'Bot Step', value: 'bot.step', description: 'The IVR bot moved to a new step' },
					{
						name: 'Interactive Response',
						value: 'message.interactive_response',
						description: 'Someone pressed a button or chose from a list',
					},
					{
						name: 'Message Delivery Status',
						value: 'message.ack',
						description: 'A sent message was delivered or read',
					},
					{ name: 'Message Received', value: 'message.received' },
					{ name: 'Message Sent', value: 'message.sent' },
					{
						name: 'Session State',
						value: 'session.state',
						description: 'WhatsApp connected, disconnected or waiting for the QR code',
					},
					{
						name: 'Subscription Updated',
						value: 'billing.subscription.updated',
						description:
							'A customer subscription changed: payments, plan, cancellation. All customers; the connection needs the billing scope.',
					},
				],
				default: ['message.received'],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Archive ID',
						name: 'archiveId',
						type: 'string',
						default: '',
						description:
							'Only events of this WhatsApp archive. Leave empty to use the number of the connection.',
					},
					{
						displayName: 'Include Own Messages',
						name: 'includeOwnMessages',
						type: 'boolean',
						default: false,
						description:
							'Whether messages sent by the connected number also count as received messages. Beware of loops if the workflow replies.',
					},
					{
						displayName: 'Private Chats Only',
						name: 'privateChatsOnly',
						type: 'boolean',
						default: true,
						description: 'Whether to ignore groups, status updates and channels',
					},
				],
			},
		],
	};

	webhookMethods = {
		default: { checkExists, create, delete: remove },
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const request = this.getRequestObject() as unknown as RawRequest;
		if (!request.rawBody) await request.readRawBody?.();
		const staticData = this.getWorkflowStaticData('node');
		const now = Math.floor(Date.now() / 1000);
		const secrets = Object.values(subscriptionsOf(staticData)).map(({ secret }) => secret);

		const event = verifyDelivery(request.rawBody, this.getHeaderData(), secrets, now);
		if (!event) {
			this.getResponseObject().status(401).json({ message: 'Invalid signature' });
			return { noWebhookResponse: true };
		}
		// Da qui in poi sempre 2xx, altrimenti Connect ritenta una consegna che abbiamo già trattato.
		if (!rememberEvent(staticData, event.id, now)) {
			return { webhookResponse: { received: true, duplicate: true } };
		}
		if (!matches(event, readSettings(this))) {
			return { webhookResponse: { received: true, ignored: true } };
		}
		return { workflowData: [this.helpers.returnJsonArray(toOutput(event))] };
	}
}
