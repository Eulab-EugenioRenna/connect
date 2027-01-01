import type {Database} from '../../api/src/database.js';

/**
 * History of a number on a licence: one archive per (installation, number), messages
 * unique per archive. The first link of a number reads every chat (full sync); any
 * later link of the same number (also after another number was used in between)
 * only adds what is newer than the archive already holds (update).
 */
export interface HistoryClient {
 getAllChats():Promise<Array<{id:string;t?:number|null;name?:string}>>;
 getAllMessagesInChat(id:string,includeMe:boolean,notifications:boolean):Promise<any[]>;
}
/** Overlap kept when updating, so messages arriving around the last sync are not missed. */
export const UPDATE_OVERLAP_SECONDS=3600;

/**
 * Names of groups and contacts, so people can pick a recipient by name. An existing profile keeps everything but the name.
 * On a number used for inbound verification (EUL-3066) a direct chat is named only if the archive holds one of its messages:
 * who only sent a code leaves neither number nor name. So this runs again after the messages are read.
 */
export async function saveChatNames(db:Database,archiveId:string,chats:Array<{id:string;name?:string}>){
 const named=chats.filter(chat=>chat.name).map(({id,name})=>({id,name}));if(!named.length)return;
 await db.query(`INSERT INTO wa_contacts(archive_id,chat_id,profile)
  SELECT $1,x.id,jsonb_build_object('name',x.name,'pushName',NULL,'description',NULL,'avatar',NULL,'isBusiness',false,'isGroup',x.id LIKE '%@g.us','updatedAt',now())
  FROM jsonb_to_recordset($2::jsonb) AS x(id text,name text)
  WHERE NOT EXISTS(SELECT 1 FROM wa_archives a WHERE a.id=$1 AND (EXISTS(SELECT 1 FROM inbound_verification_numbers n WHERE n.number=a.number)
    OR EXISTS(SELECT 1 FROM inbound_verification_settings s JOIN wa_sessions w ON w.id=s.session_id WHERE w.archive_id=a.id)))
   OR x.id LIKE '%@g.us'
   OR EXISTS(SELECT 1 FROM messages m WHERE m.archive_id=$1 AND m.chat_id=x.id)
  ON CONFLICT(archive_id,chat_id) DO UPDATE SET profile=wa_contacts.profile||jsonb_build_object('name',EXCLUDED.profile->'name'),updated_at=now()`,[archiveId,JSON.stringify(named)]);
}

export async function syncHistory(db:Database,session:{id:string;archive_id:string},client:HistoryClient,
 record:(m:any)=>Promise<void>,running:()=>boolean):Promise<{mode:'full'|'update';count:number;complete:boolean}>{
 const [archive]=await db.query('SELECT a.history_synced_at,(SELECT max(occurred_at) FROM messages m WHERE m.archive_id=a.id) AS last_at FROM wa_archives a WHERE a.id=$1',[session.archive_id]);
 const update=!!archive?.history_synced_at&&!!archive?.last_at;
 const cutoff=update?Math.floor(new Date(archive.last_at).getTime()/1000)-UPDATE_OVERLAP_SECONDS:0;
 const mode=update?'update':'full';
 await db.query("UPDATE wa_sessions SET sync_mode=$2,sync_status='running',sync_count=0 WHERE id=$1",[session.id,mode]);
 let count=0,chats:Awaited<ReturnType<HistoryClient['getAllChats']>>=[];
 const names=()=>saveChatNames(db,session.archive_id,chats).catch(()=>console.error('Nomi delle chat non salvati',session.id));
 try{
  chats=await client.getAllChats();
  await names();
  for(const chat of chats){
   if(!running()){await names();return {mode,count,complete:false};}
   // Update: a chat with nothing newer than the archive is skipped without reading it.
   if(update&&typeof chat.t==='number'&&chat.t>0&&chat.t<cutoff)continue;
   for(const m of await client.getAllMessagesInChat(String(chat.id),true,false)){
    if(update&&typeof m?.t==='number'&&m.t>0&&m.t<cutoff)continue;
    await record(m);count++;
   }
   await db.query('UPDATE wa_sessions SET sync_count=$2 WHERE id=$1',[session.id,count]);
  }
 }catch{
  await names();
  await db.query("UPDATE wa_sessions SET sync_status='partial',sync_count=$2 WHERE id=$1",[session.id,count]);
  return {mode,count,complete:false};
 }
 await names();
 await db.query("UPDATE wa_sessions SET sync_status='available_history_synced',sync_count=$2 WHERE id=$1",[session.id,count]);
 await db.query('UPDATE wa_archives SET history_synced_at=now() WHERE id=$1',[session.archive_id]);
 return {mode,count,complete:true};
}
