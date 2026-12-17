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
 const headerRow=verified?3:5;
 const headers=verified?['Fecha','País','Ciudad','Complejo','Película','Sala','Tanda N°','Hora de la función','Hora de la captura','Butacas vendidas','Butacas libres','Archivo de la captura','Responsable de la captura','Observaciones']:Array.from({length:14},(_,i)=>'col'+i);
 const config={...scope,headerRow,firstDataRow:headerRow+1,lastRow:40,roundId:'round',purpose:'remote_capture',contractId:'plan',headers,worksheetId:'remote',
   workbookSha256:crypto.createHash('sha256').update('drive\0item').digest('hex')};
 const inventory=[{id:'remote',name:'Capturas Factor Corrección',visibility:'Visible'}];
 const rows=Array.from({length:41},()=>Array(14).fill(''));rows[headerRow-1]=headers;
 let drift=false;
 const runScenario=async input=>{
   const ack={...input,status1:200,status2:200};
   if(input.operation==='inventory')return {...ack,inventory1:inventory,inventory2:inventory,inventoryComplete1:true,inventoryComplete2:true};
   assert.equal(input.worksheetId,'remote');assert.equal(input.rangeAddress,'A1:N41');
   return {...ack,values1:rows,values2:drift?rows.toReversed():rows,rowCount1:41,rowCount2:41,hash1:'a'.repeat(64),hash2:'a'.repeat(64)};
 };
 const read=patch=>captureSnapshot({db,scope,config:{...config,...patch},runScenario});
 assert.deepEqual((await read()).entries,[]);
 rows[headerRow][0]='test';assert.equal((await read()).entries[0].row,headerRow+1);
 rows[40][0]='spill';await assert.rejects(read(),/SPILL/);rows[40][0]='';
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
