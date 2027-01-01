import type {Database} from '../../api/src/database.js';

export interface GroupMember {id:string;phone:string|null;admin:boolean}
export interface GroupClient {
 getAllChats():Promise<Array<{id:string;name?:string}>>;
 groupMembers?(id:string):Promise<Array<{id:string;admin:boolean}>>;
 lidPhone?(lid:string):Promise<string|null>;
}
/** Members change slowly: one reading every six hours is enough. */
export const GROUPS_EVERY_MS=6*3600_000;

/** Runs inside Chromium: only IDs and the admin flag cross the bridge, never native models. */
export async function readGroupMembers(id:string):Promise<Array<{id:string;admin:boolean}>> {
 const wapi=(globalThis as any).WAPI,ids=await wapi.getGroupParticipantIDs(id);
 if(!Array.isArray(ids))throw new Error('GROUP_MEMBERS_UNAVAILABLE');
 const admins=new Set(await Promise.resolve(wapi.getGroupAdmins(id)).catch(()=>[]));
 return ids.filter(v=>typeof v==='string'&&v).map(v=>({id:v,admin:admins.has(v)}));
}

/**
 * Who is in each group of this number. Reads WhatsApp Web, writes only in Connect.
 * A group that cannot be read keeps its previous members; groups the number left are removed
 * only after a complete list of chats.
 */
export async function syncGroups(db:Pick<Database,'query'>,archiveId:string,client:GroupClient,running:()=>boolean):Promise<{groups:number;failed:number;complete:boolean}>{
 if(!client.groupMembers)return {groups:0,failed:0,complete:false};
 const all=await client.getAllChats(),chats=all.filter(c=>c.id.endsWith('@g.us')),phones=new Map<string,string|null>();
 let groups=0,failed=0;
 for(const chat of chats){
  if(!running())return {groups,failed,complete:false};
  let members:GroupMember[]=[];
  try{
   for(const m of await client.groupMembers(chat.id)){
    if(m.id.endsWith('@lid')&&!phones.has(m.id))phones.set(m.id,await client.lidPhone?.(m.id).catch(()=>null)??null);
    const source=m.id.endsWith('@lid')?phones.get(m.id):m.id;
    members.push({id:m.id,phone:source?.match(/^(\d{5,20})(?::\d+)?@c\.us$/)?.[1]??null,admin:m.admin});
   }
   if(!members.length)throw new Error('GROUP_EMPTY');
  }catch{failed++;continue;}
  await db.query(`INSERT INTO wa_groups(archive_id,chat_id,name,members) VALUES($1,$2,$3,$4)
   ON CONFLICT(archive_id,chat_id) DO UPDATE SET name=COALESCE(EXCLUDED.name,wa_groups.name),members=EXCLUDED.members,updated_at=now()`,[archiveId,chat.id,chat.name||null,JSON.stringify(members)]);
  groups++;
 }
 if(all.length)await db.query('DELETE FROM wa_groups WHERE archive_id=$1 AND NOT chat_id=ANY($2::text[])',[archiveId,chats.map(c=>c.id)]);
 return {groups,failed,complete:true};
}
