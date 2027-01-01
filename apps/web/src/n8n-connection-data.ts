/**
 * Dati che la pagina «Integrazioni · n8n» scambia con `/v1/admin/n8n-connections`.
 * Senza React, così i test li confrontano con lo schema e le risposte del backend.
 */
export type Connection={id:string;installationId:string;archiveId:string;number:string|null;actor:string|null;createdAt:string;expiresAt:string|null;lastUsedAt:string|null;revokedAt:string|null;scopes?:string[]};

/** La scelta «lettura delle conversazioni»: spenta finché l'amministratore non la accende e ne accetta il testo. */
export type ReadChoice={wanted:boolean;consent:boolean};
export const NO_READ:ReadChoice={wanted:false,consent:false};
const SCOPES_WITH_READ=['n8n.events','n8n.send','n8n.verify','n8n.read'];

/**
 * Corpo di «Crea connessione». `consent` è la casella spuntata dall'amministratore: il backend la pretende e la registra.
 * Senza lettura non si mandano ambiti (valgono i predefiniti); con la lettura serve anche il suo consenso.
 */
export const createConnectionBody=(installationId:string,archiveId:string,days:string,consent:boolean,read:ReadChoice=NO_READ)=>({installationId,archiveId,expiresInDays:Number(days),consent,
 ...(read.wanted?{scopes:SCOPES_WITH_READ,readConsent:read.consent}:{})});
export const canRead=(c:Connection)=>!!c.scopes?.includes('n8n.read');

export const phone=(v:string|null|undefined)=>v?(v.startsWith('+')?v:'+'+v):'Numero non indicato';

/** `actor` è l'identificativo SSO: in tabella va il nome della persona, se `/v1/overview` la conosce. */
export const authorName=(actor:string|null,identities:Record<string,any>[])=>actor?String(identities.find(i=>i.subject===actor)?.display_name||actor):null;
