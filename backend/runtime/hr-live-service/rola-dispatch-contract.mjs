// CX-2: pure resource compiler for MSP. No API dispatch, no Make timer.
// All callers must authenticate OIDC and enforce the journal lease in the worker.
import {createHash} from 'node:crypto';
const root='projects/cxorbia-backend-dev/locations/us-central1';
const audience='https://cxorbia-live-hr-dev-mzgge2pnia-uc.a.run.app';
const queue=root+'/queues/cx-rola-capture';
const key=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const requireGate=(condition,reason)=>{if(!condition)throw Error(reason)};
const stop=Date.parse('2026-12-23T00:00:00-06:00');
function target(route,body){
 const serviceAccountEmail='cx-rola-'+(route==='capture'?'tasks':'scheduler')+'@cxorbia-backend-dev.iam.gserviceaccount.com';
 return {httpMethod:'POST',url:audience+'/internal/rola/v1/'+route,oidcToken:{serviceAccountEmail,audience},
 headers:{'Content-Type':'application/json'},body:Buffer.from(JSON.stringify(body)).toString('base64')};
}
export function compile(g,sessions,now=Date.now()){
 requireGate(g.extensionApproved===true&&g.oidcVerified&&g.isolationVerified&&g.routesVerified&&g.watchdogVerified&&
 g.claim&&g.costUpperUSD>0&&g.costUpperUSD<=g.reservedUSD&&now<stop&&Date.parse(g.expires)>now,'HOLD_ADMISSION');
 const until=Math.min(stop,Date.parse(g.expires));
 const tasks=[],incidents=[],seen=new Set();
 for(const s of sessions){
 const {tenantId,projectId,roundId,provider,cinemaId,sessionId,revision}=s;
 const ids=[tenantId,projectId,roundId,provider,cinemaId,sessionId,revision];
 requireGate(ids.every(x=>typeof x==='string'&&x.length)&&tenantId===g.tenantId&&projectId===g.projectId&&roundId===g.roundId,'SCOPE');
 const id=key(ids),start=Date.parse(s.startsAt);
 requireGate(Number.isFinite(start)&&/-06:00$/.test(s.startsAt)&&!seen.has(id),'TIME_OR_DUPLICATE');seen.add(id);
 const open=start-900000,close=start-600000;
 if(!s.hrVerified||!s.listingVerified||!s.readOnlyProven||s.cancelled||now>=close||close>until||open<Date.parse('2026-12-18T00:00:00-06:00')){
 incidents.push({id,action:'HOLD_REVIEW',open,close});continue;
 }
 const timestamp=Math.max(start-720000,now);
 tasks.push({name:queue+'/tasks/c-'+id,scheduleTime:new Date(timestamp).toISOString(),dispatchDeadline:'30s',
 httpRequest:target('capture',{id,revision,open,close,claim:g.claim,until})});
 }
 const jobs=[['health','*/5 * * * *'],['listing','0 * * * *'],['watch','* * * * *']].map(([route,schedule])=>({
 name:root+'/jobs/cx-rola-'+route,schedule,timeZone:'America/Guatemala',attemptDeadline:'30s',
 retryConfig:{retryCount:0},httpTarget:target(route,{until,claim:g.claim,makePolling:false})}));
 return {until,jobs,tasks,incidents,queue:{name:queue,rateLimits:{maxConcurrentDispatches:4,maxDispatchesPerSecond:4},
 retryConfig:{maxAttempts:2,minBackoff:'5s',maxBackoff:'10s',maxDoublings:1,maxRetryDuration:'45s'}}};
}
export async function lease(db,task,live,now=Date.now()){
 const {id,revision,open,close,claim,until}=task;
 requireGate(/^[a-f0-9]{64}$/.test(id)&&live.id===id&&live.claim===claim&&live.revision===revision&&live.readOnlyProven&&live.active&&
 live.open===open&&live.close===close&&now>=open&&now+30000<Math.min(close,until,stop),'STALE_OR_UNSAFE');
 const ref=db.doc('rolaCaptureJournal/'+id);
 return db.runTransaction(async tx=>{
 const old=(await tx.get(ref)).data()??{};
 if(old.completed||old.leaseUntil>now||old.attempts>=2||old.uncertain)return false;
 tx.set(ref,{claim,revision,attempts:(old.attempts??0)+1,leaseUntil:now+35000,close},{merge:true});return true;
 });
}
export function makeAllowance({balance,otherReserved,perCall,previousCharges,cap}){
 if(![balance,otherReserved,perCall,previousCharges,cap].every(Number.isSafeInteger)||Math.min(balance,otherReserved,previousCharges,cap)<0||perCall<=0)return 0;
 return Math.max(0,Math.floor(Math.min(balance-otherReserved,cap-previousCharges)/perCall));
}
