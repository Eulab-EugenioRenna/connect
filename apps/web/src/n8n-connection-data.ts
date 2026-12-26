/**
 * Dati che la pagina «Integrazioni · n8n» scambia con `/v1/admin/n8n-connections`.
 * Senza React, così i test li confrontano con lo schema e le risposte del backend.
 */
export type Connection={id:string;installationId:string;archiveId:string;number:string|null;actor:string|null;createdAt:string;expiresAt:string|null;lastUsedAt:string|null;revokedAt:string|null};

/** Corpo di «Crea connessione». `consent` è la casella spuntata dall'amministratore: il backend la pretende e la registra. */
export const createConnectionBody=(installationId:string,archiveId:string,days:string,consent:boolean)=>({installationId,archiveId,expiresInDays:Number(days),consent});

export const phone=(v:string|null|undefined)=>v?(v.startsWith('+')?v:'+'+v):'Numero non indicato';

/** `actor` è l'identificativo SSO: in tabella va il nome della persona, se `/v1/overview` la conosce. */
export const authorName=(actor:string|null,identities:Record<string,any>[])=>actor?String(identities.find(i=>i.subject===actor)?.display_name||actor):null;
