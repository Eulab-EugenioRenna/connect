import test from 'node:test';
import assert from 'node:assert/strict';
import {appChoices,archiveFor,freeApps,type WaApp,type WaConn} from '../apps/web/src/n8n-number.js';
const app=(installationId:string,o:Partial<WaApp>={}):WaApp=>({installationId,appName:installationId,customerName:'C',icon:null,connectionId:null,using:false,otherConnection:false,otherInterrupted:false,...o});
const conn=(apps:string[]):WaConn=>({id:'w',number:'393330000001',state:'connected',method:'qr',qr:null,linkCode:null,apps});
const apps=[app('a',{using:true,connectionId:'w'}),app('b'),app('c',{otherConnection:true})];
test('un numero già usato passa dalla sua app, senza spostarlo',()=>assert.deepEqual(appChoices(conn(['a']),apps).map(a=>a.installationId),['a']));
test('un numero senza app può andare solo su un’app libera',()=>{assert.deepEqual(appChoices(conn([]),apps).map(a=>a.installationId),['b']);assert.deepEqual(freeApps(apps).map(a=>a.installationId),['b']);});
test('l’archivio è solo quello del numero scelto',()=>{const list=[{id:'1',number:'393339999999@c.us'},{id:'2',number:'+39 333 0000001'}];assert.equal(archiveFor(list,'393330000001')?.id,'2');assert.equal(archiveFor(list,'393330000002'),null);assert.equal(archiveFor([{id:'1',number:null}],null),null);});
