import type {ModuleRef} from '@nestjs/core';
import {Database} from '../database.js';
import {N8nConnectionService,type N8nContext} from './connection.service.js';

// The actions controller lives in N8nModule; share AppModule's database pool.
export class N8nActionsService {
 constructor(private readonly ref:ModuleRef){}

 async sessions(context:N8nContext){
  const db=this.ref.get(Database,{strict:false});
  const rows=await db.query<{id:string;number:string|null;state:string}>(`SELECT s.id,s.number,s.state
   FROM wa_sessions s
   WHERE s.archive_id=$1 AND wa_serves(s.id,$2::uuid) AND s.closed_at IS NULL AND NOT s.delete_requested
   ORDER BY s.created_at DESC,s.id`,[context.archiveId,context.installationId]);
  return {sessions:rows.map(row=>({id:row.id,label:null,number:row.number,state:row.state}))};
 }

 verify(connection:unknown,permission:string){
  // Reuse the delegation policy via the connection service. No caller-supplied identity.
  return this.ref.get(N8nConnectionService,{strict:false}).evaluate(connection,[permission]);
 }
}
