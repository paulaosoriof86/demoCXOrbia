// Runs only against a loopback emulator and a new synthetic tenant.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

const [root,mode]=process.argv.slice(2);
assert(root && ['baseline','corrected','postulation'].includes(mode));
assert.match(process.env.FIRESTORE_EMULATOR_HOST||'',/^127\.0\.0\.1:\d+$/);
const pkg=createRequire(new URL('../../backend/runtime/hr-live-service/package.json',import.meta.url));
const {initializeApp,deleteApp}=pkg('firebase-admin/app');
const {getFirestore}=pkg('firebase-admin/firestore');
const {createOperationalCommandProvider}=await import(pathToFileURL(path.resolve(root,'backend/runtime/cxorbia-operational-command-provider-v1.mjs')));
const local=initializeApp({projectId:'demo-cxorbia-reservation-proof'});
const db=getFirestore(local),tenantId='synthetic-'+randomUUID(),projectId='cinema-qa',periodId='cinema-qa-2026-12';
const tenant=db.collection('tenants').doc(tenantId),project=tenant.collection('projects').doc(projectId);
const policy={schemaVersion:'cxorbia.operational.provider-policy.v1',enabled:true,allowedTenantIds:[tenantId],allowedProjectIds:[projectId],
  conflictPolicy:'review_no_silent_overwrite',hrWrites:false,makeCalls:false,geminiCalls:false,storageWrites:false,paymentWrites:false};
const shopper={uid:'qa-shopper',role:'shopper',authNamespace:'shopper',shopperId:'qa-shopper',tenantId,projectIds:[projectId],active:true};
const admin={uid:'qa-admin',role:'admin',authNamespace:'staff',tenantId,projectIds:[projectId],active:true};
let actor=shopper;
const provider=createOperationalCommandProvider({db,auth:{verifyIdToken:async()=>({...actor})},policy});
const visits=['GT','HN'].flatMap(country=>['Q1','Q2'].map(cut=>{
  const id=country+'-visit-'+cut;
  return {id,visitId:id,hrRowId:country+'-row-'+cut,tenantId,projectId,rootProjectId:projectId,periodId,periodKey:'2026-12',pais:country,country,
    sucursal:'Sucursal QA',ciudad:'Ciudad QA',executionCut:cut,status:'disponible',estado:'disponible',shopperId:null,
    canonicalFacets:{available:true,assigned:false},version:1};
}));
const results=[];
const scopeData={period:()=>({id:periodId,periodKey:'2026-12',reservationWindowMode:'all_available'}),currentProjectId:projectId,currentPeriodId:periodId,
  ctx:()=>({projectId,periodId,tenantId}),recordPeriodId:v=>v.periodId,__liveHrVisits:visits,__liveHrSourceRevision:'qa-source-revision',
  _visitas:visits,visitFacets:v=>v.canonicalFacets,__protectedReservations:[]};
const calls=[];
const CX={data:scopeData,session:{user:{...actor,id:actor.uid},role:actor.role},BACKEND:{enabled:true,tenantId,defaultProjectId:projectId},module(){},commandAdapter:{
  async execute(input){
    const command={version:'cxorbia-command-adapter-v1',...JSON.parse(JSON.stringify(input))};
    const result=await provider.execute('synthetic-emulator',command);
    calls.push({command,result});return result;
  }
}};
const window={CX,addEventListener(){},CX_RECONCILE_PROTECTED_AUTH_WITH_HR_AUTHORITY:async()=>{
  scopeData.__protectedReservations=(await project.collection('reservations').get()).docs.map(d=>d.data());
  return {ok:true};
}};
const context=vm.createContext({CX,window,location:{search:'?cxHumanFullVisual=YES_PAULA_20260731_FULL_PROFILE_DEV'},
  document:{readyState:'loading',addEventListener(){}},URLSearchParams,Intl,Date,Promise});
function owner(name){vm.runInContext(fs.readFileSync(path.resolve(root,name),'utf8'),context,{filename:name});}
const check=(label)=>results.push(label);
try{
  await project.set({reservationWindowMode:'all_available'});
  for(const user of [shopper,admin])await tenant.collection('users').doc(user.uid).set(user);
  for(const row of visits)await project.collection('visits').doc(row.id).set(row);
  owner('app/modules/reservas.js');
  owner('app/adapters/cxorbia-cxdata-command-boundary-v1.js');
  CX.cxDataCommandBoundary.install('isolated');
  owner('app/adapters/tya-canonical-reservations-guard-v2.js');
  const slots=CX.reservas.sucursales(periodId);
  assert.equal(new Set(slots.map(s=>s.id)).size,4);
  const reserve=s=>CX.reservas.reservar(periodId,{periodo:'2026-12',sucursalId:s.id,sucursal:s.sucursal,ciudad:s.ciudad,pais:s.pais,
    visitId:s.visitId,hrRowId:s.hrRowId,executionCut:s.executionCut,shopperId:shopper.shopperId,sourceRevision:s.sourceRevision});
  if(mode==='postulation'){
    const id='qa-standby-december',post=project.collection('postulations').doc(id),v=visits[0];
    await post.set({id,applicationId:id,tenantId,projectId,periodId,shopperId:shopper.shopperId,visitId:v.id,hrRowId:v.hrRowId,
      source:'platform',status:'pendiente',estado:'pendiente',version:1});
    scopeData._posts=[(await post.get()).data()];actor=admin;
    CX.session.user={...admin,id:admin.uid};CX.session.role='admin';
    const held=await scopeData.setApplicationStatus(id,'standby',{ackAware:true,reason:'synthetic status transition'});
    assert.equal(held.providerAck,true);const standby=(await post.get()).data();
    assert.equal(standby.status,'standby');assert.equal(standby.active,true);assert.equal(standby.version,2);
    check('standby_ACK_and_independent_read');
    scopeData._posts=[standby];actor=shopper;CX.session.user={...shopper,id:shopper.uid};CX.session.role='shopper';
    const retired=await scopeData.deleteApplication(id,{ackAware:true});
    assert.equal(retired.providerAck,true);assert.equal((await post.get()).exists,false);check('withdrawal_ACK_and_absence');
    const newApp=initializeApp({projectId:'demo-cxorbia-reservation-proof'},'independent-'+randomUUID());
    const newDb=getFirestore(newApp);
    try{
      const second=createOperationalCommandProvider({db:newDb,auth:{verifyIdToken:async()=>({...shopper})},policy});
      const replay=await second.execute('synthetic-emulator',calls.at(-1).command);
      assert.equal(replay.idempotentReplay,true);assert.equal(replay.providerWrites,0);
      assert.equal((await newDb.doc(post.path).get()).exists,false);
      check('fresh_session_withdrawal_replay_no_resurrection');
    }finally{await newDb.terminate();await deleteApp(newApp);}
    assert.equal((await project.collection('visits').doc(v.id).get()).data().shopperId,null);check('standby_and_withdrawal_leave_visit_available');
  }else if(mode==='baseline'){
    for(const country of ['GT','HN']){
      const slot=slots.find(s=>s.pais===country&&s.executionCut==='Q2');
      await assert.rejects(reserve(slot),/OPS_RESERVATION_BRANCH_NOT_ELIGIBLE/);
      assert.equal(calls.at(-1).result.providerWrites,0);check(country+'_baseline_exact_slot_rejected');
    }
    assert.equal((await project.collection('reservations').get()).size,0);
  }else{
    for(const slot of slots){const result=await reserve(slot);assert.equal(result.ok,true);check(slot.pais+'_'+slot.executionCut+'_create');}
    const stored=await project.collection('reservations').get();
    assert.equal(stored.size,4);
    assert.equal(new Set(stored.docs.map(r=>r.data().visitId)).size,4);
    const retry=await reserve(slots[0]);assert.equal(retry.dup,true);check('new_view_duplicate_keeps_four');
    actor=admin;CX.session.user={...admin,id:admin.uid};CX.session.role='admin';
    for(const item of stored.docs){
      const ack=await scopeData.setReservationStatus(item.id,'asignada',{shopperId:shopper.shopperId},{ackAware:true});
      assert.equal(ack.providerAck,true);
    }
    assert.equal(CX.reservas.visitaReservada(periodId,{sucursalId:'sucursal-qa|ciudad-qa',projectId,periodId}),null);
    assert.equal(CX.reservas.visitaReservada(periodId,{visitId:visits[0].id,hrRowId:visits[1].hrRowId}),null);
    check('ambiguous_branch_and_conflicting_row_do_not_select_visit');
    await window.CX_RECONCILE_PROTECTED_AUTH_WITH_HR_AUTHORITY();
    const out=await CX.reservas.cruzar(periodId,'2026-12');assert.equal(out.cruzadas,4);
    for(const item of stored.docs){
      const storedRow=(await item.ref.get()).data(),visit=(await project.collection('visits').doc(item.data().visitId).get()).data();
      assert.equal(storedRow.visitId,item.data().visitId);assert.equal(storedRow.hrRowId,visit.hrRowId);
      assert.equal(storedRow.status,'cruzada');assert.equal(visit.shopperId,shopper.shopperId);
      assert.equal(visit.assignmentSyncStatus,'pending_hr');check(visit.pais+'_'+visit.executionCut+'_matched_assignment');
    }
    assert.equal((await CX.reservas.cruzar(periodId,'2026-12')).cruzadas,0);check('second_cross_no_extra_assignment');
    const last=calls.at(-1),replay=await provider.execute('synthetic-emulator',last.command);
    assert.equal(replay.idempotentReplay,true);assert.equal(replay.providerWrites,0);check('provider_replay_zero_writes');
  }
}finally{
  await db.recursiveDelete(tenant);
  assert.equal((await project.collection('postulations').get()).empty,true);
  assert.equal((await project.collection('visits').get()).empty,true);
  assert.equal((await project.collection('reservations').get()).empty,true);
  await db.terminate();await deleteApp(local);
}
console.log(JSON.stringify({mode,results,cleanup:true,makeCalls:0,externalHrAck:false}));
