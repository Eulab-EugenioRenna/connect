import test from 'node:test';
import assert from 'node:assert/strict';
import {draftBody,sameDraft,toDraft,toggleFunction} from '../apps/web/src/open-registration-ui.ts';

const config={appId:'book',enabled:false,functions:[] as string[],dailyCap:50,available:[{key:'book.create',name:'Prenota'},{key:'book.cancel',name:'Disdici'}]};

test('Registrazione aperta (web): la bozza parte dalla configurazione del server e non è «modificata» finché non cambia',()=>{
 const d=toDraft(config);
 assert.deepEqual(d,{enabled:false,functions:[],dailyCap:'50'});assert.equal(sameDraft(d,toDraft(config)),true);
 assert.equal(sameDraft({...d,enabled:true},toDraft(config)),false);
 assert.equal(sameDraft({...d,functions:['a','b']},{...d,functions:['b','a']}),true);
 d.functions.push('x');assert.deepEqual(config.functions,[]);
});

test('Registrazione aperta (web): non si accende senza funzioni e il tetto è un intero 0–100000, come sul server',()=>{
 assert.deepEqual(draftBody({enabled:false,functions:[],dailyCap:'0'}),{enabled:false,functions:[],dailyCap:0});
 assert.match((draftBody({enabled:true,functions:[],dailyCap:'50'}) as any).error,/almeno una funzione/);
 for(const bad of ['','-1','1.5','abc','100001'])assert.match((draftBody({enabled:false,functions:[],dailyCap:bad}) as any).error,/tetto/i);
 assert.deepEqual(draftBody({enabled:true,functions:['book.create','book.create','book.cancel'],dailyCap:' 20 '}),{enabled:true,functions:['book.create','book.cancel'],dailyCap:20});
});

test('Registrazione aperta (web): scelta delle funzioni senza doppioni',()=>{
 assert.deepEqual(toggleFunction([],'a',true),['a']);assert.deepEqual(toggleFunction(['a'],'a',true),['a']);
 assert.deepEqual(toggleFunction(['a','b'],'a',false),['b']);assert.deepEqual(toggleFunction(['a'],'z',false),['a']);
});

test('Registrazione aperta (web): mesi di conservazione da 1 a 120, inviati solo se la configurazione li porta',()=>{
 const c={...config,retentionMonths:12};const d=toDraft(c);
 assert.equal(d.retentionMonths,'12');assert.equal(sameDraft(d,toDraft(c)),true);assert.equal(sameDraft({...d,retentionMonths:'6'},d),false);
 assert.equal((draftBody({...d,retentionMonths:'6'}) as any).retentionMonths,6);
 for(const bad of ['','0','121','1.5','x'])assert.match((draftBody({...d,retentionMonths:bad}) as any).error,/mesi/i);
 assert.equal('retentionMonths' in (draftBody(toDraft(config)) as any),false);
});
