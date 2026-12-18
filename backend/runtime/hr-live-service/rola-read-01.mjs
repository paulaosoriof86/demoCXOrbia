// I3 ROLA. One E02 admission, one Cloud Run task, no retry. No writer.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const sha=x=>createHash('sha256').update(x).digest('hex');
const hash=x=>sha(JSON.stringify(x));
export const manifest={
 operation:'CX-ROLA-READ-01',owner:'CXOrbia',project:'cxorbia-backend-dev',region:'us-central1',
 job:'cxorbia-rola-read-01',identity:'cx-rola-read@cxorbia-backend-dev.iam.gserviceaccount.com',
 entry:['node','rola-read-01.mjs'],timeoutSeconds:180,taskCount:1,maxRetries:0,cpu:1,memoryMiB:512,
 scenarioId:10200465,connection:9089470,scope:'Files.Read delegated, existing access only',
 worksheet:'Capturas Factor Corrección',header:5,first:6,range:'A5:W200',maxMakeCalls:4,
 driveId:'B2D2B478DAC4DD05',items:{GT:'3bfa98bcab2e4234a463d64bbca2cbb6',HN:'10a59bd4344b4d4980ce84171fde920b',NI:'61d6b314c96a498a8383ebd685c1cdc2',SV:'00be988992d745469b57dff996d8f3e7'},
 // E02 must independently resolve these sharing-link GUIDs and pin each worksheet, header and provider revision before admission.
 maxUSD:5
};
const check=(ok,code)=>{if(!ok)throw Error(code)};
const stamp=()=>new Date().toISOString();
function request(countryCode,g){
 const p=g.books[countryCode],m=manifest;
 check(p.itemId===m.driveId+'!s'+m.items[countryCode]&&p.driveId===m.driveId&&p.name===m.worksheet&&
 /^\{[a-f0-9-]{36}\}$/i.test(p.worksheetId)&&p.readGranted===true&&p.headers?.length===23&&new Set(p.headers).size===23,'BINDING');
 const data={tenantId:g.tenantId,projectId:g.projectId,periodId:g.periodId,countryCode,driveId:m.driveId,itemId:p.itemId,
 worksheetId:p.worksheetId,rangeAddress:m.range,operation:'read'};
 return {...data,bindingFingerprint:hash(data)};
}
async function read(data,g,token){
 const start=stamp(),cc=data.countryCode,p=g.books[cc],receipt={cc,start};
 try{
 const res=await fetch('https://eu2.make.com/api/v2/scenarios/10200465/run',{method:'POST',redirect:'error',
 headers:{Authorization:'Token '+token,'Content-Type':'application/json'},body:JSON.stringify({data,responsive:true}),signal:AbortSignal.timeout(38000)});
 check(res.ok,'MAKE_HTTP_'+res.status);
 const b=await res.json(),o=b.outputs??b.response?.outputs??b.data?.outputs;
 check(/^[a-f0-9]{32}$/i.test(b.executionId)&&[1,'1','success'].includes(b.status),'UNCERTAIN');
 receipt.execution=b.executionId;
 check(o&&Object.keys(data).every(k=>o[k]===data[k])&&o.worksheetName===manifest.worksheet&&o.providerRevision===g.providerRevision,'SCOPE');
 for(const k of ['item','worksheet','range','links']){
 check(o.http?.[k]===200,'GRAPH_'+k+'_'+Number(o.http?.[k]||0));
 }
 const a=o.before,z=o.after;
 check(['versionId','eTag','cTag','lastModifiedDateTime'].every(k=>a?.[k]&&a[k]===z?.[k]),'DRIFT');
 const rows=o.values1;
 check(rows?.length===196&&rows.every(r=>r.length===23)&&hash(rows)===hash(o.values2)&&hash(rows[0])===hash(p.headers)&&o.complete===true,'RANGE');
 const result=[],seen=new Set();
 for(const [i,r] of rows.entries()){
 if(!i||!r.some(v=>v!==null&&v!==''))continue;
 const n=5+i,links=o.hyperlinks?.[n];
 check(n<200&&r.slice(0,8).every(x=>x!==null&&x!=='')&&r[1]===p.country,'ROW');
 for(const k of ['P','Q']){
 check(/^https:\/\//.test(links?.[k])&&p.hosts.includes(new URL(links[k]).hostname),'LINK');
 }
 const id=hash([cc,data.itemId,links.Q]);
 check(!seen.has(id),'DUPLICATE');seen.add(id);
 result.push({id,row:n,digest:hash([r,links.P,links.Q]),state:hash(r[22])});
 }
 check(result.length>0,'EMPTY');
 const previous=p.previous??[],changed=result.filter(x=>!previous.some(y=>y.id===x.id&&y.digest===x.digest));
 return {...receipt,end:stamp(),status:'READ',version:a.versionId,eTag:a.eTag,cTag:a.cTag,modified:a.lastModifiedDateTime,
 digest:hash(result),entries:result,changed:changed.map(x=>x.id),missingReview:previous.filter(y=>!seen.has(y.id)).map(y=>y.id)};
 }catch(e){return {...receipt,end:stamp(),status:'HOLD',error:/^(MAKE_HTTP_\d+|GRAPH_\w+_\d+|SCOPE|DRIFT|RANGE|ROW|LINK|DUPLICATE|EMPTY)$/.test(e.message)?e.message:'UNCERTAIN'};}
}
export async function main(){
 const g=JSON.parse(readFileSync('/run/rola/admission.json','utf8')),e=process.env;
 check(e.CLOUD_RUN_JOB===manifest.job&&e.CLOUD_RUN_TASK_ATTEMPT==='0'&&e.CLOUD_RUN_TASK_COUNT==='1'&&g.admission==='ADMITTED'&&g.operation===manifest.operation&&g.sha256===sha(readFileSync(new URL(import.meta.url)))&&e.CLOUD_RUN_EXECUTION&&g.claimId&&g.nonce&&Date.parse(g.expires)>Date.now()+80000&&g.providerRevision&&g.connection===manifest.connection&&g.identity===manifest.identity&&g.reservedUSD>0&&g.reservedUSD<=5&&g.tenantId&&g.projectId&&g.periodId&&/rola/i.test(g.projectId),'GATE');
 const inputs=Object.keys(manifest.items).map(c=>request(c,g));
 const token=readFileSync('/run/rola-token/value','utf8').trim();check(token,'TOKEN');
 const results=await Promise.all(inputs.map(d=>read(d,g,token)));
 for(const result of results)console.log(JSON.stringify({operation:manifest.operation,execution:e.CLOUD_RUN_EXECUTION,claim:g.claimId,...result}));
 if(results.some(x=>x.status!=='READ'))process.exitCode=1;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(()=>{console.error('READ_GATE_HOLD');process.exitCode=1});
