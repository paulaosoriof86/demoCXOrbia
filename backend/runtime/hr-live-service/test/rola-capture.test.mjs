import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {captureSnapshot,captureTiming,salesFromCompleteMap} from '../../cxorbia-excel-operational-snapshot-v1.mjs';
for(const countryCode of ['HN','NI','GT','SV']) test(countryCode,async()=>{
 const scope={tenantId:'tenant',projectId:'project',periodId:'project:2026-12',countryCode};
 const policy={providerType:'excel_online',readPolicy:'external_live',writePolicy:'external_read_only'};
 const country={countryCode,providerBindingId:'original',mappingRef:'visits'};
 const project={...scope,name:'Test',countries:[countryCode],operationalSource:{...policy,mode:'external',periodDiscovery:'provider_auto',countryBindings:[country]}};
 const setting={...scope,...policy,...country,enabled:true,hrWritesEnabled:false,driveId:'drive',itemId:'item',
   periodSheets:[{periodId:scope.periodId,worksheetId:'monthly',worksheetName:'Dic-26'}]};
 const db={doc:path=>({get:async()=>({exists:true,updateTime:{seconds:1,nanoseconds:0},data:()=>path.includes('/projects/')?project:setting})})};
 const verified=['HN','NI'].includes(countryCode);
 const headerRow=5;
 const headers=verified?['Fecha','País','Ciudad','Complejo','Película','Sala','Tanda N°','Hora de la función','Hora de la captura','Butacas vendidas','Butacas libres','Archivo de la captura','Responsable de la captura','Observaciones','Formato','Cartelera','Función','Fecha real','Hora programada de captura','Capacidad de sala','Butacas excluidas','Ocupación','Estado del monitoreo']:Array.from({length:23},(_,i)=>'col'+i);
 const config={...scope,headerRow,firstDataRow:headerRow+1,lastRow:40,roundId:'round',purpose:'remote_capture',contractId:'plan',headers,worksheetId:'remote',
   workbookSha256:crypto.createHash('sha256').update('drive\0item').digest('hex')};
 const inventory=[{id:'remote',name:'Capturas Factor Corrección',visibility:'Visible'}];
 const rows=Array.from({length:41},()=>Array(23).fill(''));rows[headerRow-1]=headers;
 let drift=false;
 const runScenario=async input=>{
   const ack={...input,status1:200,status2:200};
   if(input.operation==='inventory')return {...ack,inventory1:inventory,inventory2:inventory,inventoryComplete1:true,inventoryComplete2:true};
   assert.equal(input.worksheetId,'remote');assert.equal(input.rangeAddress,'A1:W41');
   return {...ack,values1:rows,values2:drift?rows.toReversed():rows,rowCount1:41,rowCount2:41,hash1:'a'.repeat(64),hash2:'a'.repeat(64)};
 };
 const read=patch=>captureSnapshot({db,scope,config:{...config,...patch},runScenario});
 assert.deepEqual((await read()).entries,[]);
 rows[headerRow][0]='test';assert.equal((await read()).entries[0].row,headerRow+1);
 rows[5][18]='11:38';rows[5][22]='Programada';
 const first=(await read()).entries[0];
 assert.equal(first.results.length,6);assert.equal(first.target,'11:38');assert.equal(first.monitoringStatus,'Programada');
 await assert.rejects(read({headers:headers.slice(0,14)}),/HEADER/);
 rows[40][22]='spill';await assert.rejects(read(),/SPILL/);rows[40][22]='';
 await assert.rejects(read({headerRow:headerRow-1}),/HEADER/);
 for(const patch of [{countryCode:'XX'},{worksheetName:'Dic-26'},{headers:[]},{workbookSha256:'wrong'}])await assert.rejects(read(patch));
 drift=true;await assert.rejects(read(),/REVISION_CONFLICT/);
});
test('window',()=>assert.deepEqual([16,12,10,9].map(m=>captureTiming(0,-60000*m).state),['WAIT','VERIFY_NOW','VERIFY_NOW','EXPIRED']));
test('inventory',()=>{
 assert.deepEqual(salesFromCompleteMap([{id:'a',state:'unavailable'},{id:'b',state:'excluded',exhibitorProof:'blocked'}]),{sold:1,free:0,capacity:1});
 assert.throws(()=>salesFromCompleteMap([{id:'a',state:'excluded'}]));
});
import {stageCaptureWork} from '../../cxorbia-excel-operational-snapshot-v1.mjs';
test('isolated Firestore outbox, no transport; replay, scope and storage guards',async()=>{
 const records=new Map(),original={sha256:'b'.repeat(64)};
 const current={sessionId:'s',roundId:'r',revision:'v',countryCode:'HN',originalSha256:original.sha256,storage:'VERIFIED',validation:'VALID'};
 const db={doc:path=>path,runTransaction:fn=>fn({get:async path=>({exists:records.has(path),data:()=>current}),create:(p,v)=>records.set(p,v)})};
 const data={db,scope:{tenantId:'tenant',projectId:'project',countryCode:'HN'},sessionId:'s',roundId:'r',revision:'v',original};
 for(const kind of ['captured','schedule','failure','risk','sync_error','recovered','closed']){
   assert.equal((await stageCaptureWork({...data,kind})).duplicate,false);
   assert.equal((await stageCaptureWork({...data,kind})).duplicate,true);
 }
 assert.equal(records.size,7);
 for(const value of records.values())assert.equal(value.sendEnabled,false);
 await assert.rejects(stageCaptureWork({...data,kind:'risk',revision:'old'}),/STALE/);
 current.storage='ERROR';await assert.rejects(stageCaptureWork({...data,kind:'captured'}),/UNVERIFIED/);
});
import {captureRadar,captureAlert} from '../../cxorbia-excel-operational-snapshot-v1.mjs';
test('parallel windows, stale heartbeat and late control',()=>{
 const pair=['a','b'].map(key=>({key,start:3600000}));
 const r=captureRadar(pair,0,-300000,1);
 assert.equal(r.length,2);assert.equal(r[0].target,r[1].target);
 assert.ok(r.every(x=>x.escalation&&x.reasons.includes('CAPACITY')&&x.reasons.includes('WATCHDOG')));
 assert.throws(()=>captureRadar([pair[0],pair[0]],0,0,2));
});
test('isolated group verification, dedup and uncertain result',()=>{
 const e={key:'lab',kind:'risk',revision:'1',attempt:0};
 const b={verified:true,subject:'Proyecto Cines – Operaciones',groupId:'123@g.us',requestedId:'123@g.us',sender:'456@c.us',expectedSender:'456@c.us'};
 assert.equal(captureAlert(e,{}).status,'HOLD_BINDING');
 assert.equal(captureAlert(e,b).id,captureAlert({...e,attempt:1},b).id);
 assert.equal(captureAlert({...e,uncertain:true},b).status,'RECONCILE');
 assert.equal(captureAlert(e,b).sendEnabled,false);
});
import {preserveCapture} from '../../cxorbia-excel-operational-snapshot-v1.mjs';
test('write once, read exact generation, reject collision',async()=>{
 let saved,meta;
 const bucket={file:(key,opts)=>({save:async(data,options)=>{
   assert.equal(options.preconditionOpts.ifGenerationMatch,0);
   if(saved)throw {code:412};
   saved=data;meta=options.metadata;
 },getMetadata:async()=>[{...meta,generation:'42'}],download:async()=>{assert.equal(opts.generation,'42');return [saved];}})};
 const png=Buffer.from('89504e470d0a1a0a00','hex');
 const scope={tenantId:'t',projectId:'p',roundId:'r',countryCode:'HN',sessionId:'s',revision:'1',moment:'t12'};
 const run=()=>preserveCapture(bucket,scope,png,123);
 assert.deepEqual(await run(),await run());
 await assert.rejects(preserveCapture(bucket,scope,png,124),/CONFLICT/);
 saved=Buffer.from('corrupt');await assert.rejects(run(),/READBACK/);
});
