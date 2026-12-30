import {z} from 'zod';
import {key,name} from './validation.js';

// Sezione `billing` della matrice delle funzioni (docs/PAGAMENTI.md § 3).
export const billingCode=z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/,'Codice: minuscole, cifre e trattini');
export const billingCycles=['month','year'] as const;
const amount=z.number().int().min(0).max(100_000_00);
const prices=z.object({month:amount.optional(),year:amount.optional()}).strict().refine(p=>p.month!==undefined||p.year!==undefined,'Serve almeno un prezzo');
const item=z.object({key:billingCode,name,functions:z.array(key).max(200),prices,archived:z.boolean().optional(),limits:z.record(z.string(),z.number().int().min(0)).optional()}).strict();
export const billingDeclarationSchema=z.object({
 currency:z.literal('eur'),
 taxBehavior:z.enum(['inclusive','exclusive']),
 plans:z.array(item).min(1).max(20),
 addons:z.array(item).max(20).default([])
}).strict();
export type BillingDeclaration=z.infer<typeof billingDeclarationSchema>;
export type BillingItem=z.infer<typeof item>&{kind:'plan'|'addon'};

/** Problemi che rendono la dichiarazione non accettabile; vuoto = valida. */
export function billingProblems(b:BillingDeclaration,functions:string[]){
 const known=new Set(functions),seen=new Set<string>(),problems:string[]=[];
 for(const i of [...b.plans,...b.addons]){
  if(seen.has(i.key))problems.push(`Codice ripetuto: ${i.key}`);seen.add(i.key);
  for(const f of i.functions)if(!known.has(f))problems.push(`${i.key}: la funzione ${f} non è dichiarata`);
 }
 if(!b.plans.some(p=>!p.archived))problems.push('Serve almeno un piano in vendita');
 return problems;
}

export const billingItems=(b:BillingDeclaration):BillingItem[]=>[...b.plans.map(p=>({...p,kind:'plan' as const})),...b.addons.map(a=>({...a,kind:'addon' as const}))];
export const lookupKey=(appId:string,code:string,cycle:string)=>`${appId}.${code}.${cycle}`;
// Stripe accetta solo lettere, cifre, trattini e underscore nell'ID prodotto.
// Escape iniettivo anche per gli appId con punti, due punti o underscore; i codici non contengono underscore.
export const productId=(appId:string,code:string)=>`${appId.replace(/[_.:]/g,c=>c==='_'?'_u':c==='.'?'_d':'_c')}__${code}`;
