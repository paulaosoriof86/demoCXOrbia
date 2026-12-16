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
 const headers=Array.from({length:14},(_,i)=>'col'+i);
 const config={...scope,roundId:'round',purpose:'remote_capture',contractId:'plan',headers,worksheetId:'remote',
   workbookSha256:crypto.createHash('sha256').update('drive\0item').digest('hex')};
 const inventory=[{id:'remote',name:'Capturas Factor Corrección',visibility:'Visible'}];
 const rows=Array.from({length:40},()=>Array(14).fill(''));rows[4]=headers;
 let drift=false;
 const runScenario=async input=>{
   const ack={...input,status1:200,status2:200};
   if(input.operation==='inventory')return {...ack,inventory1:inventory,inventory2:inventory,inventoryComplete1:true,inventoryComplete2:true};
   assert.equal(input.worksheetId,'remote');assert.equal(input.rangeAddress,'A1:N40');
   return {...ack,values1:rows,values2:drift?rows.toReversed():rows,rowCount1:40,rowCount2:40,hash1:'a'.repeat(64),hash2:'a'.repeat(64)};
 };
 const read=patch=>captureSnapshot({db,scope,config:{...config,...patch},runScenario});
 assert.deepEqual((await read()).entries,[]);
 rows[5][0]='test';assert.equal((await read()).entries[0].row,6);
 for(const patch of [{countryCode:'XX'},{worksheetName:'Dic-26'},{headers:[]},{workbookSha256:'wrong'}])await assert.rejects(read(patch));
 drift=true;await assert.rejects(read(),/REVISION_CONFLICT/);
});
test('window',()=>assert.deepEqual([16,12,10,9].map(m=>captureTiming(0,-60000*m).state),['WAIT','VERIFY_NOW','VERIFY_NOW','EXPIRED']));
test('inventory',()=>{
 assert.deepEqual(salesFromCompleteMap([{id:'a',state:'unavailable'},{id:'b',state:'excluded',exhibitorProof:'blocked'}]),{sold:1,free:0,capacity:1});
 assert.throws(()=>salesFromCompleteMap([{id:'a',state:'excluded'}]));
});
