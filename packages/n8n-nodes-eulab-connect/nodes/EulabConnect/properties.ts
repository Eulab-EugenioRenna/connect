import type { INodeProperties } from 'n8n-workflow';

/**
 * Chat di chi ha scritto, letta dall'evento del Trigger. Sta in un parametro a parte, che un agente AI
 * non compila: così il testo ricevuto non può far spedire un messaggio a un altro numero.
 */
const SENDER_CHAT_ID = '={{ $("EULAB Connect Trigger").item.json.payload.chatId }}';

const sendOnly = { resource: ['message'], operation: ['send'] };

export const properties: INodeProperties[] = [
	// Due elenchi di risorse: nella variante usata come strumento da un agente AI («@tool») la lettura
	// delle conversazioni non compare. `prepareOperation` la rifiuta comunque anche in esecuzione.
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'Conversation', value: 'conversation' },
			{ name: 'Message', value: 'message' },
			{ name: 'Permission', value: 'permission' },
			{ name: 'Session', value: 'session' },
		],
		default: 'message',
		displayOptions: { hide: { '@tool': [true] } },
	},
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'Message', value: 'message' },
			{ name: 'Permission', value: 'permission' },
			{ name: 'Session', value: 'session' },
		],
		default: 'message',
		displayOptions: { show: { '@tool': [true] } },
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['conversation'] }, hide: { '@tool': [true] } },
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many conversations',
				description: 'List the conversations of the WhatsApp number of the connection, newest first',
			},
			{
				name: 'Get Messages',
				value: 'getMessages',
				action: 'Get the messages of a conversation',
				description: 'Read the text of the messages of one conversation, newest first',
			},
		],
		default: 'getAll',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['message'] } },
		options: [
			{
				name: 'Get Delivery Status',
				value: 'getStatus',
				action: 'Get the delivery status of a message',
				description: 'Read what happened to a message, using its idempotency key',
			},
			{
				name: 'Send Text',
				value: 'send',
				action: 'Send a text message',
				description: 'Send a WhatsApp text message',
			},
			{
				name: 'Withdraw',
				value: 'withdraw',
				action: 'Withdraw a message',
				description: 'Cancel a message that is still waiting to be sent',
			},
		],
		default: 'send',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['permission'] } },
		options: [
			{
				name: 'Verify',
				value: 'verify',
				action: 'Verify a permission',
				description: 'Check whether the connection is allowed to use a function right now',
			},
		],
		default: 'verify',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['session'] } },
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many sessions',
				description: 'List the WhatsApp sessions of the connection',
			},
		],
		default: 'getAll',
	},

	// Conversation → Get Many, Get Messages (sola lettura, solo testo)
	{
		displayName: 'Chat ID',
		name: 'conversationId',
		type: 'string',
		required: true,
		default: '={{ $json.chatId }}',
		placeholder: '393331234567@c.us',
		description: 'Conversation to read, as returned by Conversation → Get Many or by the trigger',
		displayOptions: { show: { resource: ['conversation'], operation: ['getMessages'] } },
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { resource: ['conversation'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['conversation'], returnAll: [false] } },
	},

	// Message → Send Text
	{
		displayName: 'Session Name or ID',
		name: 'sessionId',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getSessions' },
		default: '',
		description:
			'WhatsApp session that sends the message. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
		displayOptions: { show: sendOnly },
	},
	{
		displayName: 'Reply Only to the Sender',
		name: 'replyOnly',
		type: 'boolean',
		default: false,
		description:
			'Whether the message can only go to the chat that wrote to you. Turn it on when an AI agent or the text of a message can influence this node.',
		displayOptions: { show: sendOnly },
	},
	{
		displayName: 'To',
		name: 'chatId',
		type: 'resourceLocator',
		required: true,
		default: { mode: 'list', value: '' },
		description: 'Group or contact that receives the message',
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				placeholder: 'Select a group or contact...',
				typeOptions: { searchListMethod: 'searchRecipients', searchable: true },
			},
			{
				displayName: 'By Phone Number or Chat ID',
				name: 'id',
				type: 'string',
				placeholder: 'e.g. +39 333 1234567',
			},
		],
		displayOptions: { show: { ...sendOnly, replyOnly: [false] } },
	},
	{
		displayName: 'Sender Chat ID',
		name: 'senderChatId',
		type: 'string',
		required: true,
		default: SENDER_CHAT_ID,
		description:
			'Chat ID of the event that started the workflow: the only recipient allowed. Change the node name in the expression if your trigger is called differently. Never let an AI model fill this field.',
		displayOptions: { show: { ...sendOnly, replyOnly: [true] } },
	},
	{
		displayName: 'Text',
		name: 'text',
		type: 'string',
		typeOptions: { rows: 4 },
		required: true,
		default: '',
		description: 'Text of the message',
		displayOptions: { show: sendOnly },
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: sendOnly },
		options: [
			{
				displayName: 'Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				// Non è un segreto: identifica il messaggio e serve a chi legge il risultato.
				typeOptions: { password: false },
				default: '',
				placeholder: 'order-1234-confirmation',
				description:
					'Sending twice with the same key sends only once. By default it is derived from the execution, the node and the item, so retries are safe. If you set it, it must be different for every message: 8 to 128 letters, digits, "_" or "-".',
			},
		],
	},

	// Message → Get Delivery Status, Withdraw
	{
		displayName: 'Idempotency Key',
		name: 'idempotencyKey',
		type: 'string',
		typeOptions: { password: false },
		required: true,
		default: '={{ $json.idempotencyKey }}',
		description: 'Key of the message, as returned by Send Text',
		displayOptions: { show: { resource: ['message'], operation: ['getStatus', 'withdraw'] } },
	},

	// Permission → Verify
	{
		displayName: 'Function',
		name: 'permission',
		type: 'string',
		required: true,
		default: 'whatsapp.send',
		placeholder: 'whatsapp.send',
		description: 'Name of the EULAB Connect function to check',
		displayOptions: { show: { resource: ['permission'], operation: ['verify'] } },
	},
];
