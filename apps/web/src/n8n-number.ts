/** Scelta del WhatsApp per una Connessione n8n: regole senza React, così si provano da sole. */
export type WaApp={installationId:string;appName:string;customerName:string;icon:string|null;connectionId:string|null;using:boolean;otherConnection:boolean;otherInterrupted:boolean};
export type WaConn={id:string;number:string|null;state:'queued'|'pairing'|'connected'|'disconnecting'|'disconnected'|'failed';method:'qr'|'phone';qr:string|null;linkCode:string|null;apps:string[]};
export type WaState={connections:WaConn[];apps:WaApp[]};
const digits=(v:string|null|undefined)=>String(v||'').replace(/@.*$/,'').replace(/\D/g,'');

/** Le app che già usano il numero: n8n passa da una di queste, senza spostare niente. */
export const appsOf=(c:WaConn|undefined,apps:WaApp[])=>c?apps.filter(a=>c.apps.includes(a.installationId)):[];
/** Le app a cui si può dare un numero senza toglierne un altro a nessuno. */
export const freeApps=(apps:WaApp[])=>apps.filter(a=>!a.using&&!a.otherConnection);
/** App da proporre per un numero: le sue; se non ne ha, quelle libere. */
export const appChoices=(c:WaConn|undefined,apps:WaApp[])=>{const own=appsOf(c,apps);return own.length?own:freeApps(apps);};
/** L'archivio del numero scelto, nell'app scelta. Mai un ripiego su un altro numero. */
export const archiveFor=<T extends {number?:string|null}>(archives:T[],number:string|null):T|null=>{const n=digits(number);return n?archives.find(a=>digits(a.number)===n)||null:null;};
