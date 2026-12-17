import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const [input,digest]=process.argv.slice(1);
const bytes=Buffer.from(input,'base64');
assert.equal(createHash('sha256').update(bytes).digest('hex'),digest);
const {scenario:s,trigger:t,modules,connections,interface:io}=JSON.parse(bytes);
assert.equal(process.version,'v24.24.0');
assert.equal(process.platform,'linux');
assert.equal(process.arch,'x64');
assert.equal(process.env.CLOUD_RUN_JOB,'cxorbia-rola-b14-meta-01');
assert.equal(process.env.CLOUD_RUN_TASK_INDEX,'0');
assert.equal(process.env.CLOUD_RUN_TASK_COUNT,'1');
assert.equal(process.env.CLOUD_RUN_TASK_ATTEMPT,'0');
assert.ok(process.env.CLOUD_RUN_EXECUTION?.startsWith(process.env.CLOUD_RUN_JOB+'-'));
assert.deepEqual([s.id,s.teamId,s.status,s.isActive,s.lastEdit,s.incompleteExecutions,t.kind,t.scheduling.type],
 [10200465,1975919,'inactive',false,'2026-11-24T21:31:30.662Z',0,'on-demand','on-demand']);
assert.deepEqual(connections,[{id:9089470,status:'ok',usedByModules:[5,2,3],app:'azure'}]);
assert.deepEqual(modules.map(m=>[m.id,m.module,m.version]),[[1,'scenario-service:StartSubscenario',2],
 ...[5,2,3].map(id=>[id,'onedrive:makeApiCall',2]),[4,'scenario-service:ReturnData',2]]);
const fields='tenantId projectId countryCode periodId bindingFingerprint worksheetId rangeAddress'.split(' ');
assert.deepEqual(io.input.filter(x=>x.required).map(x=>x.name).sort(),[...fields,'driveId','itemId'].sort());
assert.ok(io.input.every(x=>x.type==='text'));
assert.equal(io.input.length,10);
assert.equal(io.input.find(x=>x.name==='operation').default,'read');
const outputs=io.output.map(x=>x.name);
assert.deepEqual(outputs,[...fields,...'status1 status2 rowCount1 rowCount2 hash1 hash2 values1 values2 inventory1 inventory2 operation inventoryComplete1 inventoryComplete2'.split(' ')]);
for(const prefix of ['status','rowCount','hash','values','inventory','inventoryComplete']){
 const pair=io.output.filter(x=>[prefix+'1',prefix+'2'].includes(x.name));
 assert.equal(pair[0].type,pair[1].type);
}
console.log(JSON.stringify({operation:'CX-ROLA-B14-META-01',execution:process.env.CLOUD_RUN_EXECUTION,
 result:'METADATA_CONTRACT_PASS',scenario:s.id,revision:s.lastEdit,sha256:digest,
 limitations:['snapshot only','no Graph grant test','eTag/cTag/version absent'],remoteCalls:0}));
