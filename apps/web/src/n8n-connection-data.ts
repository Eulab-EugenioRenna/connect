/**
 * Dati che la pagina «Integrazioni · n8n» scambia con `/v1/admin/n8n-connections`.
 * Senza React, così i test li confrontano con lo schema e le risposte del backend.
 */
export type Connection={id:string;installationId:string;archiveId:string;number:string|null;actor:string|null;createdAt:string;expiresAt:string|null;lastUsedAt:string|null;revokedAt:string|null;scopes?:string[]};

/** La scelta «lettura delle conversazioni»: spenta finché l'amministratore non la accende e ne accetta il testo. */
export type ReadChoice={wanted:boolean;consent:boolean};
export const NO_READ:ReadChoice={wanted:false,consent:false};
const BASE_SCOPES=['n8n.events','n8n.send','n8n.verify'];
/** La scelta «abbonamenti di tutti i clienti» (EUL-2932): stessa forma della lettura, consenso suo. */
export type BillingChoice={wanted:boolean;consent:boolean};
export const NO_BILLING:BillingChoice={wanted:false,consent:false};

/**
 * Corpo di «Crea connessione». `consent` è la casella spuntata dall'amministratore: il backend la pretende e la registra.
 * Senza lettura né abbonamenti non si mandano ambiti (valgono i predefiniti); ciascuno vuole anche il suo consenso.
 */
export const createConnectionBody=(installationId:string,archiveId:string,days:string,consent:boolean,read:ReadChoice=NO_READ,billing:BillingChoice=NO_BILLING)=>({installationId,archiveId,expiresInDays:Number(days),consent,
 ...(read.wanted||billing.wanted?{scopes:[...BASE_SCOPES,...(read.wanted?['n8n.read']:[]),...(billing.wanted?['n8n.billing']:[])]}:{}),
 ...(read.wanted?{readConsent:read.consent}:{}),...(billing.wanted?{billingConsent:billing.consent}:{})});
export const canRead=(c:Connection)=>!!c.scopes?.includes('n8n.read');
export const canBill=(c:Connection)=>!!c.scopes?.includes('n8n.billing');

export const phone=(v:string|null|undefined)=>v?(v.startsWith('+')?v:'+'+v):'Numero non indicato';

/** `actor` è l'identificativo SSO: in tabella va il nome della persona, se `/v1/overview` la conosce. */
export const authorName=(actor:string|null,identities:Record<string,any>[])=>actor?String(identities.find(i=>i.subject===actor)?.display_name||actor):null;
