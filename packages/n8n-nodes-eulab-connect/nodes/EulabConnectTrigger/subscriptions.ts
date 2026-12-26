import type { IDataObject, IHookFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { createClientFromConnectionString, createN8nTransport } from '../../src/client';
import type { EulabConnectClient, N8nEventKind, N8nSubscriptionInput } from '../../src/client';
import { readSettings } from './events';
import type { TriggerSettings } from './events';

const CREDENTIAL = 'eulabConnectApi';

/**
 * Una sottoscrizione per indirizzo, nei dati statici del workflow. La chiave è l'URL così la prova
 * manuale (URL di test) non tocca mai quella del workflow attivo.
 */
export interface Subscription {
	id: string;
	secret: string;
	/** Impronta dei parametri registrati: se cambiano si registra di nuovo. */
	config: string;
}

/** Il campo in più viaggia solo se chiesto: di norma Connect non manda i messaggi propri. */
type SubscriptionInput = N8nSubscriptionInput & { includeOwnMessages?: true };

export function subscriptionsOf(staticData: IDataObject): Record<string, Subscription> {
	return (staticData.subscriptions ?? {}) as unknown as Record<string, Subscription>;
}

/** Riassegna sempre la mappa: n8n salva i dati statici solo se cambia una proprietà di primo livello. */
function store(context: IHookFunctions, url: string, subscription?: Subscription): void {
	const staticData = context.getWorkflowStaticData('node');
	const next = { ...subscriptionsOf(staticData) };
	if (subscription) next[url] = subscription;
	else delete next[url];
	staticData.subscriptions = next as unknown as IDataObject;
}

const configOf = ({ events, archiveId, includeOwnMessages }: TriggerSettings) =>
	JSON.stringify([events, archiveId ?? '', includeOwnMessages]);

function webhookUrl(context: IHookFunctions): string {
	const url = context.getNodeWebhookUrl('default');
	if (!url) throw new NodeOperationError(context.getNode(), 'n8n did not provide a webhook URL');
	return url;
}

async function connect(context: IHookFunctions): Promise<EulabConnectClient> {
	const credentials = await context.getCredentials(CREDENTIAL);
	const transport = createN8nTransport((options) =>
		context.helpers.httpRequestWithAuthentication.call(
			context,
			CREDENTIAL,
			options as IHttpRequestOptions,
		),
	);
	return createClientFromConnectionString(credentials.connectionString, transport);
}

/** Gli errori del client sono già leggibili e senza segreti: li mostra n8n così come sono. */
async function readable<T>(context: IHookFunctions, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw new NodeOperationError(context.getNode(), (error as Error).message);
	}
}

export async function checkExists(this: IHookFunctions): Promise<boolean> {
	const url = webhookUrl(this);
	const known = subscriptionsOf(this.getWorkflowStaticData('node'))[url];
	if (!known) return false;
	return await readable(this, async () => {
		const client = await connect(this);
		const remote = await client.getSubscription(known.id);
		if (remote && remote.enabled !== false && known.config === configOf(readSettings(this))) {
			return true;
		}
		if (remote) await client.deleteSubscription(known.id);
		store(this, url);
		return false;
	});
}

export async function create(this: IHookFunctions): Promise<boolean> {
	const url = webhookUrl(this);
	const settings = readSettings(this);
	if (!settings.events.length) {
		throw new NodeOperationError(this.getNode(), 'Select at least one event to listen for');
	}
	return await readable(this, async () => {
		const client = await connect(this);
		const known = subscriptionsOf(this.getWorkflowStaticData('node'));
		if (known[url]) {
			await client.deleteSubscription(known[url].id);
			store(this, url);
		}
		// Il workflow attivo ha un solo indirizzo: se quello pubblico di n8n è cambiato, il vecchio va rimosso.
		// Nella prova manuale invece la sottoscrizione di produzione resta.
		if (this.getActivationMode() !== 'manual') {
			for (const [otherUrl, other] of Object.entries(known)) {
				if (otherUrl === url) continue;
				try {
					await client.deleteSubscription(other.id);
					store(this, otherUrl);
				} catch (error) {
					this.logger.warn(`EULAB Connect: old subscription not removed: ${error.message}`);
				}
			}
		}
		const input: SubscriptionInput = {
			url,
			events: settings.events as N8nEventKind[],
			...(settings.archiveId ? { archiveId: settings.archiveId } : {}),
			...(settings.includeOwnMessages ? { includeOwnMessages: true } : {}),
		};
		const created = await client.createSubscription(input);
		if (!created?.id || !created.secret) {
			throw new NodeOperationError(
				this.getNode(),
				'EULAB Connect did not return the subscription ID and signing secret',
			);
		}
		store(this, url, { id: created.id, secret: created.secret, config: configOf(settings) });
		return true;
	});
}

async function remove(this: IHookFunctions): Promise<boolean> {
	const url = webhookUrl(this);
	const known = subscriptionsOf(this.getWorkflowStaticData('node'))[url];
	if (!known) return true;
	try {
		await (await connect(this)).deleteSubscription(known.id);
	} catch (error) {
		// Id e segreto restano: alla prossima attivazione si controlla e si ripulisce.
		this.logger.warn(`EULAB Connect: subscription not removed: ${error.message}`);
		return false;
	}
	store(this, url);
	return true;
}

export { remove as delete };
