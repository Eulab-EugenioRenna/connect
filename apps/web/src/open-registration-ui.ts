/** Logica pura della schermata «Registrazione aperta» (testata in tests/open-registration-ui.test.ts). */
export type OpenConfig={appId:string;enabled:boolean;functions:string[];dailyCap:number;retentionMonths?:number;available:{key:string;name:string}[]};
export type OpenDraft={enabled:boolean;functions:string[];dailyCap:string;retentionMonths?:string};

export const toDraft=(c:OpenConfig):OpenDraft=>({enabled:c.enabled,functions:[...c.functions],dailyCap:String(c.dailyCap),...(c.retentionMonths===undefined?{}:{retentionMonths:String(c.retentionMonths)})});

/** Valida la bozza come il server (almeno una funzione per accendere, tetto intero 0–100000) e restituisce il corpo del PUT. */
export function draftBody(d:OpenDraft):{enabled:boolean;functions:string[];dailyCap:number;retentionMonths?:number}|{error:string}{
 const cap=d.dailyCap.trim();
 if(!/^\d+$/.test(cap)||Number(cap)>100000)return {error:'Il tetto giornaliero è un numero intero da 0 a 100000'};
 const months=d.retentionMonths?.trim();
 if(months!==undefined&&(!/^\d+$/.test(months)||Number(months)<1||Number(months)>120))return {error:'I mesi di conservazione sono un numero intero da 1 a 120'};
 const functions=[...new Set(d.functions)];
 if(d.enabled&&!functions.length)return {error:'Scegli almeno una funzione apribile prima di accendere la registrazione'};
 return {enabled:d.enabled,functions,dailyCap:Number(cap),...(months===undefined?{}:{retentionMonths:Number(months)})};
}

export const sameDraft=(a:OpenDraft,b:OpenDraft)=>a.enabled===b.enabled&&a.dailyCap.trim()===b.dailyCap.trim()&&(a.retentionMonths??'').trim()===(b.retentionMonths??'').trim()&&[...a.functions].sort().join('\n')===[...b.functions].sort().join('\n');

export const toggleFunction=(functions:string[],key:string,on:boolean)=>on?(functions.includes(key)?functions:[...functions,key]):functions.filter(f=>f!==key);
