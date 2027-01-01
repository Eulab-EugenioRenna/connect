import {HttpException} from '@nestjs/common';

/**
 * Posti del piano (`limits.users`, docs/PAGAMENTI.md § 3.1). Una persona occupa un posto per azienda e app, titolare
 * compreso, se ha almeno un ruolo, è un membro abilitato, ha l'identità attiva e non è revocata dall'app. Il ruolo
 * «Ospite» di chi si è registrato con il telefono non conta.
 *
 * Ogni modifica che può aggiungere un posto passa da `guardSeats` nella propria transazione, prima di toccare altre righe:
 * il lucchetto per azienda e app mette in fila le richieste, così due non prendono lo stesso ultimo posto.
 */
type Tx={query:(sql:string,params?:unknown[])=>Promise<{rows:any[]}>};

export async function lockSeats(tx:Tx,customerId:string,appId:string){
 await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',['seats:'+customerId+':'+appId]);
}

export async function seatHolders(tx:Tx,customerId:string,appId:string){
 return new Set<string>((await tx.query(`SELECT DISTINCT a.subject FROM assignments a
  JOIN roles r ON r.id=a.role_id JOIN memberships m ON m.subject=a.subject AND m.customer_id=a.customer_id AND m.enabled
  JOIN identities u ON u.subject=a.subject AND u.enabled
  WHERE a.customer_id=$1 AND a.app_id=$2
   AND NOT (r.open_guest AND EXISTS(SELECT 1 FROM open_identities oi WHERE oi.subject=a.subject))
   AND NOT EXISTS(SELECT 1 FROM app_access_revocations v WHERE v.customer_id=a.customer_id AND v.app_id=a.app_id AND v.subject=a.subject)`,[customerId,appId])).rows.map(r=>r.subject as string));
}

/** `limits.users` di un piano nel catalogo pubblicato; null = senza limite. */
export async function planUsers(tx:Tx,appId:string,plan:string):Promise<number|null>{
 const value=(await tx.query('SELECT published_user_limits->$2 AS users FROM billing_catalogs WHERE app_id=$1',[appId,plan])).rows[0]?.users;
 return typeof value==='number'?value:null;
}

/**
 * Limite in vigore per l'azienda: il più stretto fra il piano dell'abbonamento, quello in attesa di pagamento e quelli
 * dei cambi in corso. Senza un abbonamento avviato contano anche le sessioni di pagamento ancora aperte.
 */
export async function seatLimit(tx:Tx,customerId:string,appId:string):Promise<number|null>{
 const subscriptions=(await tx.query("SELECT plan,pending_plan,status FROM billing_subscriptions WHERE customer_id=$1 AND app_id=$2 AND status NOT IN ('canceled','incomplete_expired')",[customerId,appId])).rows;
 const plans:(string|null)[]=subscriptions.flatMap(s=>[s.plan,s.pending_plan]);
 plans.push(...(await tx.query("SELECT hold_plan AS plan FROM billing_requests WHERE customer_id=$1 AND app_id=$2 AND hold_plan IS NOT NULL AND held_at>now()-interval '1 hour'",[customerId,appId])).rows.map(r=>r.plan));
 if(subscriptions.every(s=>s.status==='incomplete'))
  plans.push(...(await tx.query("SELECT plan FROM billing_checkouts WHERE customer_id=$1 AND app_id=$2 AND state='open' AND expires_at>now()",[customerId,appId])).rows.map(r=>r.plan));
 const limits:number[]=[];
 for(const plan of new Set(plans))if(plan){const users=await planUsers(tx,appId,plan);if(users!==null)limits.push(users);}
 return limits.length?Math.min(...limits):null;
}

export const seatLimitReached=(limit:number)=>new HttpException({statusCode:409,code:'seat_limit_reached',limit,
 message:`Il piano comprende ${limit} utenti, titolare compreso: revoca un accesso o passa a un piano più capiente`},409);

/**
 * Blocca le app indicate e restituisce il controllo da eseguire prima del commit: fallisce (e annulla tutto) solo se la
 * transazione ha aggiunto una persona oltre il limite. Replay, cambi di ruolo e squadre già oltre il limite passano.
 */
export async function guardSeats(tx:Tx,customerId:string,appIds:string|string[]){
 const apps=[...new Set(Array.isArray(appIds)?appIds:[appIds])].sort(),before=new Map<string,Set<string>>();
 for(const appId of apps){await lockSeats(tx,customerId,appId);before.set(appId,await seatHolders(tx,customerId,appId));}
 return async()=>{
  for(const appId of apps){
   const limit=await seatLimit(tx,customerId,appId);if(limit===null)continue;
   const after=await seatHolders(tx,customerId,appId);
   if(after.size>limit&&[...after].some(subject=>!before.get(appId)!.has(subject)))throw seatLimitReached(limit);
  }
 };
}

/** Come `guardSeats`, per le modifiche alla persona (identità riattivata) che valgono in tutte le sue aziende e app. */
export async function guardSubjectSeats(tx:Tx,subject:string){
 const pairs=(await tx.query('SELECT DISTINCT customer_id,app_id FROM assignments WHERE subject=$1 ORDER BY customer_id,app_id',[subject])).rows;
 const checks:(()=>Promise<void>)[]=[];for(const p of pairs)checks.push(await guardSeats(tx,p.customer_id,p.app_id));
 return async()=>{for(const check of checks)await check();};
}
