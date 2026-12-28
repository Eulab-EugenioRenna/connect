// Runs inside Chromium. Rich chat models are not serializable by Puppeteer
// (the unprojected getAllChats() result becomes undefined across the bridge).
// History needs only stable IDs, so transfer those rather than native models.
export async function readChatIds():Promise<{id:string;t:number|null;name?:string}[]> {
 const chats=await (globalThis as any).WAPI.getAllChats();
 if(!Array.isArray(chats))throw new Error('HISTORY_CHATS_UNAVAILABLE');
 return chats.map(chat=>{
  const id=typeof chat?.id==='string'?chat.id:chat?.id?._serialized;
  if(typeof id!=='string'||!id)throw new Error('HISTORY_CHAT_ID_UNAVAILABLE');
  // Time of the last message: an update skips chats with nothing new.
  // Title shown on the phone: group subject or contact name. Missing titles are left out, not invented.
  const name=[chat?.formattedTitle,chat?.name,chat?.contact?.name,chat?.contact?.formattedName].find(v=>typeof v==='string'&&v.trim());
  return {id,t:typeof chat?.t==='number'&&Number.isFinite(chat.t)?chat.t:null,...(name?{name:name.trim().slice(0,200)}:{})};
 });
}
