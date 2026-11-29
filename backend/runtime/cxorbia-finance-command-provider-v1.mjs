#!/usr/bin/env node
/* CXOrbia Recovery — durable finance command provider v1.
   This owner records an internal payment event in Firestore only. It never initiates,
   confirms or reconciles a bank/payment-provider transfer. External payment truth stays
   pending until a future authorized source supplies a paymentSourceRef.
*/
import crypto from 'node:crypto';

export const VERSION='cxorbia-finance-command-provider-v1';
export const COMMAND_TYPES=Object.freeze(['finance.reconcile.visit','finance.historical.reconcile','finance.payment.batch','finance.movement.create','finance.movement.metadata.update','finance.account.create','finance.account.apply','finance.budget.save','finance.budget.delete']);
export const OPERATOR_ROLES=Object.freeze(['super','admin']);
// Global is an administrative fact of the tenant, never a synthetic project or
// an aggregate of project ledgers. Reuse only the existing manual ledger commands.
const TENANT_LEDGER_COMMANDS=new Set(['finance.movement.create','finance.account.create','finance.account.apply']);
const tenantLedgerScope=command=>command?.requireProject===false&&command.projectId===null&&command.payload?.global===true;
const financeMonth=value=>/^\d{4}-(?:0[1-9]|1[0-2])$/.test(String(value||''));
const ledgerScopeFields=command=>tenantLedgerScope(command)?{global:true}:{};

const str=v=>String(v==null?'':v).trim();
const arr=v=>Array.isArray(v)?v:[];
const uniq=v=>[...new Set(arr(v).map(str).filter(Boolean))];
const now=()=>new Date().toISOString();
const today=()=>new Date().toISOString().slice(0,10);
const stable=value=>Array.isArray(value)?value.map(stable):(value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value);
const sha=value=>crypto.createHash('sha256').update(typeof value==='string'?value:JSON.stringify(stable(value)),'utf8').digest('hex');
const clean=value=>Array.isArray(value)?value.map(clean):(value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined&&typeof v!=='function').map(([k,v])=>[k,clean(v)])):value);
const versionOf=data=>data?.version??data?.updatedAt??data?.lastSyncedAt??data?.hrRevision??data?.sourceRevision??'source-current';
const receiptId=command=>sha(`${command.tenantId}\0${command.projectId}\0${command.periodId}\0${command.idempotencyKey}`).slice(0,40);
const auditId=command=>sha(`${command.idempotencyKey}\0${command.commandType}`).slice(0,40);
const clientHash=value=>{
  const s=typeof value==='string'?value:JSON.stringify(value||{});
  let h=2166136261;
  for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}
  return (h>>>0).toString(36);
};

function blocked(command,code,extra={}){
  return {ok:false,status:'blocked',committed:false,providerAck:false,successUiAllowed:false,localMutation:false,localStorageWrite:false,providerWrites:0,tenantId:command?.tenantId||null,projectId:command?.projectId||null,periodId:command?.periodId||null,commandType:command?.commandType||null,entityId:command?.entityId||null,code,...extra};
}
function ack(command,extra={}){
  return {ok:true,status:'committed',committed:true,providerAck:true,successUiAllowed:true,localMutation:false,localStorageWrite:false,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,commandType:command.commandType,entityType:'paymentBatch',entityId:command.entityId||null,idempotencyKey:command.idempotencyKey,externalPaymentConfirmed:false,externalPaymentWrites:0,bankWrites:0,...extra};
}

export function validateProviderPolicy(policy={}){
  const errors=[];
  if(policy.schemaVersion!=='cxorbia.finance-command-provider-policy.v1')errors.push('FINANCE_POLICY_SCHEMA_INVALID');
  if(policy.enabled!==true)errors.push('FINANCE_POLICY_DISABLED');
  if(!uniq(policy.allowedTenantIds).length)errors.push('FINANCE_POLICY_TENANTS_REQUIRED');
  if(policy.externalPaymentWrites!==false||policy.bankWrites!==false||policy.hrWrites!==false)errors.push('FINANCE_EXTERNAL_SIDE_EFFECTS_MUST_BE_FALSE');
  if(policy.conflictPolicy!=='review_no_silent_overwrite')errors.push('FINANCE_CONFLICT_POLICY_INVALID');
  return {ok:errors.length===0,errors};
}
function scopeAllowed(policy,command){
  const tenants=new Set(uniq(policy.allowedTenantIds)),projects=new Set(uniq(policy.allowedProjectIds));
  return tenants.has(str(command.tenantId))&&(tenantLedgerScope(command)||!projects.size||projects.has(str(command.projectId)));
}
function validateCommand(command={}){
  const errors=[],type=str(command.commandType);
  const entityByType={
    'finance.reconcile.visit':'financeReconciliation',
    'finance.historical.reconcile':'historicalPaymentReconciliation',
    'finance.payment.batch':'paymentBatch',
    'finance.movement.create':'financialMovement',
    'finance.movement.metadata.update':'financialMovement',
    'finance.account.create':'financeAccount',
    'finance.account.apply':'financeAccount',
    'finance.budget.save':'financeBudget',
    'finance.budget.delete':'financeBudget'
  };
  const permissionByType={
    'finance.reconcile.visit':'finance.reconcile',
    'finance.historical.reconcile':'finance.reconcile',
    'finance.payment.batch':'finance.markPaid',
    'finance.movement.create':'finance.movement.write',
    'finance.movement.metadata.update':'finance.movement.write',
    'finance.account.create':'finance.account.write',
    'finance.account.apply':'finance.account.apply',
    'finance.budget.save':'finance.budget.write',
    'finance.budget.delete':'finance.budget.delete'
  };
  if(command.version!=='cxorbia-command-adapter-v1')errors.push('FINANCE_COMMAND_VERSION_INVALID');
  if(!COMMAND_TYPES.includes(type))errors.push('FINANCE_COMMAND_TYPE_INVALID');
  if(str(command.entityType)!==entityByType[type])errors.push('FINANCE_ENTITY_TYPE_INVALID');
  const global=tenantLedgerScope(command);
  const asksGlobal=command.requireProject===false||command.payload?.global===true||command.projectId===null;
  if(!str(command.tenantId)||!str(command.periodId)||(!global&&!str(command.projectId)))errors.push('FINANCE_SCOPE_REQUIRED');
  if(asksGlobal&&(!global||!TENANT_LEDGER_COMMANDS.has(type)))errors.push('FINANCE_GLOBAL_SCOPE_INVALID');
  if(global){
    if(command.requirePeriod===false||!financeMonth(command.periodId)||str(command.payload?.periodId)!==str(command.periodId))errors.push('FINANCE_GLOBAL_PERIOD_REQUIRED');
    if(str(command.payload?.projectId)||str(command.payload?.proyectoId))errors.push('FINANCE_GLOBAL_PROJECT_FORBIDDEN');
    if(str(command.payload?.visitId)||str(command.payload?.visitaId)||uniq(command.payload?.visitIds).length)errors.push('FINANCE_GLOBAL_VISIT_LINK_FORBIDDEN');
    if(command.payload?.fecha&&String(command.payload.fecha).slice(0,7)!==command.periodId)errors.push('FINANCE_GLOBAL_DATE_PERIOD_CONFLICT');
    if(type!=='finance.account.create'){
      const date=str(command.payload?.fecha),epoch=Date.parse(date+'T00:00:00Z');
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(epoch)||new Date(epoch).toISOString().slice(0,10)!==date)errors.push('FINANCE_GLOBAL_DATE_REQUIRED');
    }
    if(type==='finance.account.apply'&&str(command.expectedVersion)==='source-current')errors.push('FINANCE_GLOBAL_EXPECTED_VERSION_REQUIRED');
  }
  if(!str(command.idempotencyKey))errors.push('FINANCE_IDEMPOTENCY_REQUIRED');
  if(command.expectedVersion===undefined||command.expectedVersion===null||command.expectedVersion==='')errors.push('FINANCE_EXPECTED_VERSION_REQUIRED');
  if(command.authorization?.providerEnforcementRequired!==true||str(command.authorization?.permission)!==permissionByType[type])errors.push('FINANCE_PROVIDER_PERMISSION_REQUIRED');
  if(type==='finance.reconcile.visit'&&!str(command.payload?.visitId||command.entityId))errors.push('FINANCE_VISIT_ID_REQUIRED');
  if(type==='finance.historical.reconcile'&&!uniq(command.payload?.visitIds).length)errors.push('FINANCE_HISTORICAL_VISIT_IDS_REQUIRED');
  if(type==='finance.historical.reconcile'&&!['paid','pending'].includes(str(command.payload?.paymentStatus).toLowerCase()))errors.push('FINANCE_HISTORICAL_STATUS_INVALID');
  if(type==='finance.payment.batch'&&!uniq(command.payload?.visitIds).length)errors.push('FINANCE_VISIT_IDS_REQUIRED');
  if(type==='finance.account.apply'&&!str(command.entityId||command.payload?.accountId))errors.push('FINANCE_ACCOUNT_ID_REQUIRED');
  if(type==='finance.budget.delete'&&!str(command.entityId))errors.push('FINANCE_BUDGET_ID_REQUIRED');
  if(type==='finance.movement.metadata.update'){
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(str(command.entityId)))errors.push('FINANCE_MOVEMENT_ID_REQUIRED');
    if(['source-current','absent'].includes(str(command.expectedVersion)))errors.push('FINANCE_METADATA_EXACT_VERSION_REQUIRED');
    const payload=command.payload,patch=payload?.patch;
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some(k=>!['patch','reason','authorityRef','periodId'].includes(k))||(payload.periodId!==undefined&&str(payload.periodId)!==str(command.periodId)))errors.push('FINANCE_METADATA_PAYLOAD_INVALID');
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length||Object.keys(patch).some(k=>!['cat','fecha','desc'].includes(k)))errors.push('FINANCE_METADATA_FIELDS_FORBIDDEN');
    if(!str(payload?.reason)||str(payload?.reason).length>500||!str(payload?.authorityRef)||str(payload?.authorityRef).length>500)errors.push('FINANCE_METADATA_AUTHORITY_REQUIRED');
    if(patch&&Object.hasOwn(patch,'cat')&&(typeof patch.cat!=='string'||!str(patch.cat)||patch.cat.length>200||/[<>\x00-\x1f]/.test(patch.cat)))errors.push('FINANCE_METADATA_CONCEPT_INVALID');
    if(patch&&Object.hasOwn(patch,'desc')&&(typeof patch.desc!=='string'||patch.desc.length>2000||/[<>\x00-\x08\x0b\x0c\x0e-\x1f]/.test(patch.desc)))errors.push('FINANCE_METADATA_DESCRIPTION_INVALID');
    if(patch&&Object.hasOwn(patch,'fecha')){
      const date=str(patch.fecha),epoch=Date.parse(date+'T00:00:00Z');
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(epoch)||new Date(epoch).toISOString().slice(0,10)!==date)errors.push('FINANCE_METADATA_DATE_INVALID');
    }
  }
  return {ok:errors.length===0,errors};
}

async function exactActor(auth,db,token,command){
  const decoded=await auth.verifyIdToken(token,true);
  const role=str(decoded.role),namespace=str(decoded.authNamespace||'staff');
  if(str(decoded.tenantId)!==str(command.tenantId)||!OPERATOR_ROLES.includes(role)||namespace!=='staff')throw new Error('FINANCE_ACTOR_SCOPE_DENIED');
  if(!tenantLedgerScope(command)&&role!=='super'&&!uniq(decoded.projectIds).includes(str(command.projectId)))throw new Error('FINANCE_ACTOR_PROJECT_DENIED');
  const member=await db.collection('tenants').doc(command.tenantId).collection('users').doc(decoded.uid).get();
  if(!member.exists)throw new Error('FINANCE_ACTOR_MEMBERSHIP_MISSING');
  const m=member.data()||{};
  if(m.active!==true||str(m.tenantId)!==str(command.tenantId)||str(m.role)!==role||str(m.authNamespace)!=='staff')throw new Error('FINANCE_ACTOR_MEMBERSHIP_INVALID');
  if(!tenantLedgerScope(command)&&role!=='super'&&!uniq(m.projectIds).includes(str(command.projectId)))throw new Error('FINANCE_ACTOR_MEMBERSHIP_PROJECT_DENIED');
  if(tenantLedgerScope(command)&&role!=='super'&&m.entitlementMode!=='TYA_COMPLETE')throw new Error('FINANCE_ACTOR_TENANT_ENTITLEMENT_REQUIRED');
  return {uid:decoded.uid,role,countries:uniq(m.countries)};
}

async function resolveVisitDocument(tx,visits,visitId,hrRowId){
  const keys=[...new Set([str(hrRowId),str(visitId)].filter(Boolean))];
  for(const key of keys){const ref=visits.doc(key),snap=await tx.get(ref);if(snap.exists)return {ref,snap,data:snap.data()||{},durableVisitId:key};}
  return {ref:null,snap:null,data:null,durableVisitId:null};
}
async function resolveHistoricalVisitDocument(tx,visits,visitId,hrRowId){
  const canonicalId=str(visitId);
  if(canonicalId){
    const ref=visits.doc(canonicalId),snap=await tx.get(ref);
    if(snap.exists)return {ref,snap,data:snap.data()||{},durableVisitId:canonicalId,authority:'live_hr_visit_id_equals_firestore_doc_id'};
  }
  const legacyId=str(hrRowId);
  if(legacyId&&legacyId!==canonicalId){
    const ref=visits.doc(legacyId),snap=await tx.get(ref);
    if(snap.exists)return {ref,snap,data:snap.data()||{},durableVisitId:legacyId,authority:'exact_legacy_fallback'};
  }
  return {ref:null,snap:null,data:null,durableVisitId:null,authority:null};
}
const finite=v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v));
function configuredAmount(project,country,key){
  const map=project?.[key]||project?.financial?.[key]||project?.finance?.[key]||{};
  const value=map&&typeof map==='object'?map[country]:null;
  return finite(value)?Number(value):null;
}
function exactFinanceAmount(v,project){
  const country=str(v?.pais||v?.country);
  const explicit=finite(v?.hrManaged?.honorario)?Number(v.hrManaged.honorario):(finite(v?.honorario)&&str(v?.honorarioSource)!=='project_country_config'?Number(v.honorario):null);
  const configured=configuredAmount(project,country,'honorario');
  const honorario=explicit!==null?explicit:configured;
  const honorarioSource=explicit!==null?'hr_explicit':(configured!==null?'project_country_config':'pending_source');
  const boleto=finite(v?.boleto)?Number(v.boleto):null,combo=finite(v?.comboAmt)?Number(v.comboAmt):null;
  if(!country)return {ok:false,reason:'País ausente'};
  const currency=str(v?.currency||v?.moneda||project?.currency?.[country]||project?.currencies?.[country]);
  if(!currency)return {ok:false,reason:'Moneda ausente'};
  if(honorario===null)return {ok:false,reason:'Honorario sin fuente autorizada'};
  if(boleto===null||combo===null||v?.reimbursementSourceComplete===false||v?.reimbursementPartial===true)return {ok:false,reason:'Reembolso incompleto'};
  const total=honorario+boleto+combo;if(!Number.isFinite(total)||total<0)return {ok:false,reason:'Monto total inválido'};
  return {ok:true,country,currency,honorario,honorarioSource,boleto,combo,reembolso:boleto+combo,total};
}
function amountOf(v){
  const m=v?.financialMatch;
  if(str(v?.financialSourceStatus).toLowerCase()!=='reconciled_exact'||!m||str(m.status).toLowerCase()!=='reconciled_exact')return {ok:false,reason:'Conciliación financiera exacta requerida'};
  const total=finite(m.total)?Number(m.total):null;
  if(total===null||total<0)return {ok:false,reason:'Monto financiero conciliado inválido'};
  return {ok:true,total};
}
function paymentDuplicateOf(v){
  const state=str(v?.estado||v?.status).toLowerCase();
  const internalRecorded=str(v?.paymentState).toLowerCase()==='platform_recorded_pending_external_reconciliation'||state==='liquidada'||Boolean(str(v?.loteId));
  const externalPaid=['confirmed','payment_confirmed'].includes(str(v?.paymentState).toLowerCase())||Boolean(v?.paymentConfirmed===true&&v?.externalPaymentConfirmed===true&&str(v?.paymentSourceRef||v?.paymentRef));
  if(externalPaid)return {ok:false,reason:'Pago externo confirmado; duplicado bloqueado'};
  if(internalRecorded)return {ok:false,reason:'Registro interno previo; duplicado bloqueado'};
  return {ok:true};
}
function paymentOperationalEligibilityOf(v){
  const state=str(v?.estado||v?.status).toLowerCase();
  const submitted=v?.submit===true||v?.submitted===true||v?.canonicalFacets?.submitted===true||Boolean(str(v?.submittedAt||v?.submitAt));
  const operationalReady=state==='validada'||(state==='cuestionario'&&submitted);
  if(!operationalReady)return {ok:false,reason:'Estado operativo validado requerido'};
  return {ok:true};
}
function historicalFinanceAmount(v,project){
  const country=str(v?.pais||v?.country);
  if(!country)return {ok:false,reason:'País ausente'};
  const currency=str(v?.currency||v?.moneda||project?.currency?.[country]||project?.currencies?.[country]);
  if(!currency)return {ok:false,reason:'Moneda ausente'};
  const explicit=finite(v?.hrManaged?.honorario)?Number(v.hrManaged.honorario):(finite(v?.honorario)&&str(v?.honorarioSource)!=='project_country_config'?Number(v.honorario):null);
  const configured=configuredAmount(project,country,'honorario');
  const honorario=explicit!==null?explicit:configured;
  const honorarioSource=explicit!==null?'hr_explicit':(configured!==null?'project_country_config':'pending_source');
  if(honorario===null)return {ok:false,reason:'Honorario sin fuente autorizada'};
  const boleto=finite(v?.boleto)?Number(v.boleto):null,combo=finite(v?.comboAmt)?Number(v.comboAmt):null;
  const reviewReasons=[];
  if(boleto===null)reviewReasons.push('BOLETO_MISSING');
  if(combo===null)reviewReasons.push('COMBO_MISSING');
  if(v?.reimbursementSourceComplete===false||v?.reimbursementPartial===true)reviewReasons.push('REIMBURSEMENT_INCOMPLETE');
  const amountReviewRequired=reviewReasons.length>0;
  const reembolso=amountReviewRequired?null:boleto+combo;
  const total=amountReviewRequired?null:honorario+reembolso;
  if(total!==null&&(!Number.isFinite(total)||total<0))return {ok:false,reason:'Monto total inválido'};
  return {ok:true,country,currency,honorario,honorarioSource,boleto,combo,reembolso,total,amountStatus:amountReviewRequired?'review_required':'exact',amountReviewRequired,reviewReasons};
}
function lotId(command,country,currency,reference,ids){
  const key=[command.tenantId,command.projectId,country,currency,reference||''].join('::');
  return `L-${sha(`${key}::${[...ids].sort().join(',')}`).slice(0,8).toUpperCase()}`;
}
function historicalHrAuthority(snapshot){
  const visits=arr(snapshot?.visits),byId=new Map(),byRow=new Map();
  for(const visit of visits){
    const id=str(visit?.id||visit?.visitId),row=str(visit?.hrRowId);
    if(id)byId.set(id,visit);
    if(row){if(!byRow.has(row))byRow.set(row,[]);byRow.get(row).push(visit);}
  }
  return {
    snapshot,
    resolve(visitId,hrRowId){
      const id=str(visitId),row=str(hrRowId);
      if(id&&byId.has(id))return byId.get(id);
      const rows=row?(byRow.get(row)||[]):[];
      return rows.length===1?rows[0]:null;
    }
  };
}

export function createFinanceCommandProvider({auth,db,policy,hrSnapshot=null,hrRevision='',replayOnly=false}={}){
  const pv=validateProviderPolicy(policy);if(!pv.ok)throw new Error('FINANCE_PROVIDER_POLICY_INVALID:'+pv.errors.join(','));
  if(!auth?.verifyIdToken||!db?.collection||!db?.runTransaction)throw new Error('FINANCE_PROVIDER_DEPENDENCIES_MISSING');
  const historicalAuthority=historicalHrAuthority(hrSnapshot),authoritativeHrRevision=str(hrRevision);
  return Object.freeze({
    version:VERSION,
    async execute(token,command={}){
      const cv=validateCommand(command);if(!cv.ok)return blocked(command,'FINANCE_COMMAND_INVALID',{errors:cv.errors});
      if(!scopeAllowed(policy,command))return blocked(command,'FINANCE_COMMAND_SCOPE_DENIED');
      let actor;try{actor=await exactActor(auth,db,token,command);}catch(error){return blocked(command,str(error?.message||error));}
      const reconcile=command.commandType==='finance.reconcile.visit';
      const visitIds=uniq(command.payload?.visitIds),fechaPago=str(command.payload?.fechaPago)||today(),referencia=str(command.payload?.referencia);
      const global=tenantLedgerScope(command);
      const tenant=db.collection('tenants').doc(command.tenantId),project=global?null:tenant.collection('projects').doc(command.projectId),visits=project?project.collection('visits'):null;
      const receipt=tenant.collection('commandReceipts').doc(receiptId(command));
      const auditKey=command.commandType==='finance.payment.batch'?receiptId(command):auditId(command);
      const audit=tenant.collection('entityAuditTrail').doc('finance-'+auditKey);
      const digest=sha(clean(command));
      try{
        return await db.runTransaction(async tx=>{
          if(replayOnly){
            const prior=(await tx.get(receipt)).data();
            if(prior?.status!=='committed'||prior.actorUid!==actor.uid||prior.commandDigest!==digest)throw Error('FINANCE_REPLAY_RECEIPT_REQUIRED');
          }
          if(reconcile){
            const prior=await tx.get(receipt);
            if(prior.exists){const p=prior.data()||{};if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');if(p.status==='committed')return ack(command,{entityType:'financeReconciliation',entityId:p.entityId||command.entityId,financialMatch:p.financialMatch||null,idempotentReplay:true,providerWrites:0});}
            const resolved=await resolveVisitDocument(tx,visits,command.payload?.visitId||command.entityId,command.payload?.hrRowId);
            if(!resolved.snap?.exists)throw new Error('FINANCE_VISIT_MISSING');
            const v=resolved.data||{},projectSnap=await tx.get(project),projectData=projectSnap.exists?(projectSnap.data()||{}):{};
            if(str(v.periodId)!==str(command.periodId))throw new Error('FINANCE_PERIOD_SCOPE_CONFLICT');
            const expected=str(command.expectedVersion),actual=str(versionOf(v));
            if(expected&&expected!=='source-current'&&expected!==actual)throw new Error('FINANCE_EXPECTED_VERSION_CONFLICT');
            const submitted=v?.canonicalFacets?.submitted===true||!!v?.submittedAt||['submitida','liquidada','pagada'].includes(str(v?.estado||v?.status).toLowerCase());
            if(!submitted)throw new Error('FINANCE_VISIT_NOT_SUBMITTED');
            const amount=exactFinanceAmount(v,projectData);if(!amount.ok)throw new Error('FINANCE_RECONCILIATION_SOURCE_INCOMPLETE:'+amount.reason);
            const sourceRevision=str(command.payload?.sourceRevision||v.hrSourceRevision||v.sourceRevision);if(!sourceRevision)throw new Error('FINANCE_HR_REVISION_REQUIRED');
            const match={status:'reconciled_exact',authority:amount.honorarioSource,projectConfigVersion:projectData.version??null,sourceRevision,visitId:str(command.payload?.visitId||command.entityId),durableVisitId:resolved.durableVisitId,hrRowId:str(v.hrRowId)||null,country:amount.country,pais:amount.country,currency:amount.currency,moneda:amount.currency,honorario:amount.honorario,honorarioSource:amount.honorarioSource,boleto:amount.boleto,combo:amount.combo,reembolso:amount.reembolso,total:amount.total,estado:'validada',liquidationState:'validated_financial_source',paymentState:'not_scheduled',externalPaymentConfirmed:false,paymentSourceRef:null,reconciledAt:now(),reconciledBy:actor.uid};
            tx.set(resolved.ref,{financialMatch:match,financialSourceStatus:'reconciled_exact',financialReviewRequired:false,version:Number(v.version||0)+1,updatedAt:now()},{merge:true});
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,entityType:'financeReconciliation',entityId:resolved.durableVisitId,commandType:command.commandType,actorUid:actor.uid,actorRole:actor.role,idempotencyKey:command.idempotencyKey,financialMatch:match,externalPaymentConfirmed:false,createdAt:now()},{merge:false});
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:resolved.durableVisitId,commandType:command.commandType,providerAck:true,actorUid:actor.uid,financialMatch:match,updatedAt:now()},{merge:false});
            return ack(command,{entityType:'financeReconciliation',entityId:resolved.durableVisitId,financialMatch:match,providerWrites:3,idempotentReplay:false});
          }
          if(command.commandType==='finance.historical.reconcile'){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const p=prior.data()||{};
              if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(p.status==='committed')return ack(command,{entityType:'historicalPaymentReconciliation',entityId:p.entityId||command.entityId,reconciled:Number(p.reconciled||0),amountReviewRequired:Number(p.amountReviewRequired||0),idempotentReplay:true,providerWrites:0});
            }
            const refsInput=arr(command.payload?.visitRefs),status=str(command.payload?.paymentStatus).toLowerCase();
            const batchId=str(command.payload?.reconciliationBatchId)||('hist-'+receiptId(command));
            const sourceRef=str(command.payload?.sourceRef)||('historical-reconciliation:'+batchId);
            const sourceRevision=str(command.payload?.sourceRevision);
            if(!sourceRevision)throw new Error('FINANCE_HISTORICAL_HR_REVISION_REQUIRED');
            if(!authoritativeHrRevision||!historicalAuthority.snapshot)throw new Error('FINANCE_HISTORICAL_HR_AUTHORITY_MISSING');
            if(sourceRevision!==authoritativeHrRevision)throw new Error('FINANCE_HISTORICAL_HR_REVISION_MISMATCH');
            // Supersession is explicit historical record authority, not a bank/payment action.
            const supersession=command.payload?.supersession??null;
            if(supersession!==null){
              const day=str(supersession?.paymentDate),parsed=Date.parse(day+'T00:00:00.000Z');
              if(status!=='paid'||str(supersession?.priorPaymentStatus).toLowerCase()!=='pending')throw new Error('FINANCE_HISTORICAL_SUPERSESSION_TRANSITION_DENIED');
              if(!str(supersession?.priorBatchId)||str(supersession?.priorBatchId)===batchId||!str(supersession?.authorityRef))throw new Error('FINANCE_HISTORICAL_SUPERSESSION_PROOF_REQUIRED');
              if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==day||day>today())throw new Error('FINANCE_HISTORICAL_SUPERSESSION_DATE_INVALID');
            }
            const initialPaymentDate=str(command.payload?.historicalPaymentDate);
            if(initialPaymentDate){
              const parsed=Date.parse(initialPaymentDate+'T00:00:00.000Z');
              if(status!=='paid'||supersession||!str(command.payload?.historicalPaymentAuthorityRef))
                throw new Error('FINANCE_HISTORICAL_INITIAL_PAYMENT_DATE_PROOF_REQUIRED');
              if(!/^\d{4}-\d{2}-\d{2}$/.test(initialPaymentDate)||!Number.isFinite(parsed)
                  ||new Date(parsed).toISOString().slice(0,10)!==initialPaymentDate||initialPaymentDate>today())
                throw new Error('FINANCE_HISTORICAL_INITIAL_PAYMENT_DATE_INVALID');
            }
            const notes=str(command.payload?.notes),reconciledAt=now();
            const projectSnap=await tx.get(project),projectData=projectSnap.exists?(projectSnap.data()||{}):{};
            let providerWrites=0,reconciled=0,amountReviewRequired=0;const detail=[],prepared=[];
            // Firestore requires every transaction read to finish before the first write.
            // Resolve and validate the complete historical batch first; only then persist it.
            for(const id of uniq(command.payload?.visitIds)){
              const hinted=refsInput.find(x=>str(x?.visitId)===id)||{};
              const resolved=await resolveHistoricalVisitDocument(tx,visits,id,hinted.hrRowId);
              if(!resolved.snap?.exists)throw new Error('FINANCE_VISIT_MISSING:'+id);
              const v=resolved.data||{};
              const hrVisit=historicalAuthority.resolve(id,hinted.hrRowId||v.hrRowId);
              if(!hrVisit)throw new Error('FINANCE_HISTORICAL_HR_VISIT_MISSING:'+id);
              const authoritative={...v,...hrVisit,id,visitId:id,hrRowId:str(hrVisit.hrRowId||v.hrRowId)};
              if(str(authoritative.periodId||v.periodId)!==str(command.periodId))throw new Error('FINANCE_PERIOD_SCOPE_CONFLICT:'+id);
              const submitted=authoritative?.canonicalFacets?.submitted===true||!!authoritative?.submittedAt||['submitida','liquidada','pagada'].includes(str(authoritative?.estado||authoritative?.status).toLowerCase())||str(authoritative?.canonicalState).toLowerCase()==='submitted_complete';
              if(!submitted)throw new Error('FINANCE_HISTORICAL_VISIT_NOT_SUBMITTED:'+id);
              if(!str(authoritative.shopperId))throw new Error('FINANCE_HISTORICAL_SHOPPER_REQUIRED:'+id);
              const amount=historicalFinanceAmount(authoritative,projectData);
              if(!amount.ok)throw new Error('FINANCE_HISTORICAL_SOURCE_INCOMPLETE:'+id+':'+amount.reason);
              if(amount.amountReviewRequired)amountReviewRequired++;
              const paid=status==='paid';
              // The current visit AND previous exact reconciliation must both agree before any write.
              const priorBatchId=str(v.reconciliationBatchId),priorPaymentStatus=str(v.historicalPaymentStatus).toLowerCase();
              let priorRecRef=null,verifiedIdentityLinkId=null,priorReconciliationShopperId=null;
              if(priorBatchId&&priorBatchId!==batchId){
                if(!supersession||str(supersession.priorBatchId)!==priorBatchId)throw new Error('FINANCE_HISTORICAL_SUPERSESSION_REQUIRED:'+id);
                if(priorPaymentStatus!=='pending'||v.paymentConfirmed===true||v.historicalReconciliationConfirmed===true)throw new Error('FINANCE_HISTORICAL_PRIOR_PAYMENT_NOT_PENDING:'+id);
                priorRecRef=tenant.collection('paymentReconciliations').doc(sha(command.tenantId+'\0'+command.projectId+'\0'+id+'\0'+priorBatchId).slice(0,40));
                const previousSnap=await tx.get(priorRecRef),previous=previousSnap.exists?(previousSnap.data()||{}):null;
                if(!previous)throw new Error('FINANCE_HISTORICAL_SUPERSESSION_PRIOR_RECORD_MISSING:'+id);
                priorReconciliationShopperId=str(previous.shopperId);
                const currentShopperId=str(authoritative.shopperId);
                if(priorReconciliationShopperId!==currentShopperId){
                  // Cross-identity supersession is denied unless an exact provider/adjudicated
                  // same-human link is read and validated within this transaction.
                  const linkId=str(supersession?.identityLinkRefsByVisitId?.[id]);
                  if(!/^irl_[a-zA-Z0-9_-]{8,96}$/.test(linkId))throw new Error('FINANCE_HISTORICAL_EXACT_IDENTITY_LINK_REQUIRED:'+id);
                  const linkSnap=await tx.get(tenant.collection('shopperIdentityLinks').doc(linkId));
                  const link=linkSnap.exists?(linkSnap.data()||{}):null;
                  const state=str(link?.status||link?.state).toLowerCase(),authority=str(link?.authorityType||link?.authority?.type).toLowerCase();
                  const scope=str(link?.projectScope||link?.scope?.projectId||link?.projectId||'*');
                  const linkTenant=str(link?.tenantId||link?.scope?.tenantId);
                  const system=str(link?.sourceSystem||link?.sourceNamespace||link?.sourceType||link?.sourceIdentity?.sourceSystem).toLowerCase();
                  const reference=str(link?.authorityRef||link?.authority?.evidenceRef||link?.authority?.adjudicationId||link?.authority?.providerRef||link?.providerAckRef||link?.adjudicationId||link?.commandId||link?.idempotencyKey);
                  const tokens=new Set(uniq([
                    link?.canonicalShopperId,link?.canonicalId,link?.shopperId,link?.profileId,
                    link?.sourceIdentityKey,link?.sourceSubjectId,link?.sourceId,link?.sourceKey,
                    link?.legacyShopperId,link?.externalShopperId,
                    ...arr(link?.sourceAliases),...arr(link?.sourceIdentityAliases),
                    ...arr(link?.identityAliases),...arr(link?.exactAliases),...arr(link?.aliases)
                  ]));
                  if(!link||linkTenant!==str(command.tenantId)||!['*','tenant',str(command.projectId)].includes(scope)
                      ||!['active','confirmed','approved','materialized'].includes(state)
                      ||!['provider_exact','tenant_adjudication','migrated_exact'].includes(authority)
                      ||!reference||!system.includes('hr')||link?.sourceSafe===false
                      ||link?.periodIndependent!==true||link?.periodKey||link?.periodId||link?.periodScope
                      ||!str(link?.canonicalShopperId||link?.canonicalId||link?.shopperId||link?.profileId)
                      ||!tokens.has(priorReconciliationShopperId)||!tokens.has(currentShopperId))
                    throw new Error('FINANCE_HISTORICAL_EXACT_IDENTITY_AUTHORITY_CONFLICT:'+id);
                  verifiedIdentityLinkId=linkId;
                }
                if(str(previous.tenantId)!==str(command.tenantId)||str(previous.projectId)!==str(command.projectId)||str(previous.periodId)!==str(command.periodId)
                    ||str(previous.visitId)!==id||str(previous.durableVisitId)!==str(resolved.durableVisitId)
                    ||str(previous.country)!==str(amount.country)||str(previous.currency)!==str(amount.currency)
                    ||str(previous.reconciliationBatchId)!==priorBatchId||str(previous.paymentStatus)!=='pending'
                    ||str(previous.source)!=='historical_reconciliation'||previous.paymentConfirmed===true
                    ||previous.active===false||previous.superseded===true||str(previous.supersededByBatchId))
                  throw new Error('FINANCE_HISTORICAL_SUPERSESSION_PRIOR_CONFLICT:'+id);
              }else if(supersession){
                throw new Error('FINANCE_HISTORICAL_SUPERSESSION_ORPHAN:'+id);
              }else if(priorBatchId||priorPaymentStatus||v.paymentConfirmed===true||v.historicalReconciliationConfirmed===true){
                throw new Error('FINANCE_HISTORICAL_EXISTING_PAYMENT_REQUIRES_RECEIPT:'+id);
              }
              const reconciliation={tenantId:command.tenantId,projectId:command.projectId,shopperId:str(authoritative.shopperId),visitId:id,durableVisitId:resolved.durableVisitId,durableVisitAuthority:resolved.authority,hrRowId:str(authoritative.hrRowId)||null,periodId:command.periodId,country:amount.country,currency:amount.currency,honorario:amount.honorario,honorarioSource:amount.honorarioSource,boleto:amount.boleto,combo:amount.combo,reembolso:amount.reembolso,amount:amount.total,amountStatus:amount.amountStatus,amountReviewRequired:amount.amountReviewRequired,reviewReasons:amount.reviewReasons,sourceRevision,paymentStatus:status,paymentConfirmed:paid,paymentDate:priorRecRef?str(supersession.paymentDate):(paid?initialPaymentDate||null:null),...(!priorRecRef&&initialPaymentDate?{historicalPaymentAuthorityRef:str(command.payload.historicalPaymentAuthorityRef)}:{}),source:'historical_reconciliation',sourceRef,reconciliationBatchId:batchId,idempotencyKey:command.idempotencyKey,reconciledAt,reconciledBy:actor.uid,notes:notes||null};
              reconciliation.active=true;
              if(priorRecRef)Object.assign(reconciliation,{paymentDate:str(supersession.paymentDate),supersedesBatchId:priorBatchId,supersessionAuthorityRef:str(supersession.authorityRef),
                ...(verifiedIdentityLinkId?{supersessionIdentityLinkId:verifiedIdentityLinkId,priorReconciliationShopperId}:{} )});
              const recRef=tenant.collection('paymentReconciliations').doc(sha(command.tenantId+'\0'+command.projectId+'\0'+id+'\0'+batchId).slice(0,40));
              if((await tx.get(recRef)).exists)throw new Error('FINANCE_HISTORICAL_TARGET_EXISTS_WITHOUT_RECEIPT:'+id);
              prepared.push({id,resolved,v,authoritative,amount,paid,reconciliation,recRef,priorRecRef,verifiedIdentityLinkId,priorReconciliationShopperId});
            }
            for(const item of prepared){
              const {id,resolved,v,amount,paid,reconciliation,recRef,priorRecRef,verifiedIdentityLinkId}=item;
              if(priorRecRef){
                tx.set(priorRecRef,{active:false,superseded:true,supersededAt:reconciledAt,supersededByBatchId:batchId,supersededByReconciliationId:recRef.id,supersessionAuthorityRef:str(supersession.authorityRef),supersessionPaymentDate:str(supersession.paymentDate),...(verifiedIdentityLinkId?{supersessionIdentityLinkId:verifiedIdentityLinkId}:{}),supersededBy:actor.uid,updatedAt:reconciledAt},{merge:true});
                providerWrites++;
              }
              tx.create(recRef,reconciliation);providerWrites++;
              tx.set(resolved.ref,{paymentState:paid?'historically_reconciled_paid':'historically_reconciled_pending',paymentConfirmed:paid,historicalReconciliationConfirmed:paid,historicalPaymentStatus:status,historicalPaymentAmount:amount.total,historicalPaymentAmountStatus:amount.amountStatus,historicalPaymentAmountReviewRequired:amount.amountReviewRequired,historicalPaymentReviewReasons:amount.reviewReasons,reconciliationSourceRef:sourceRef,reconciliationSourceRevision:sourceRevision,reconciliationBatchId:batchId,...(priorRecRef?{historicalPaymentDate:str(supersession.paymentDate)}:(paid&&initialPaymentDate?{historicalPaymentDate:initialPaymentDate}:{})),reconciledAt,updatedAt:reconciledAt,version:Number(v.version||0)+1},{merge:true});providerWrites++;
              reconciled++;detail.push({visitId:id,status,amount:amount.total,amountStatus:amount.amountStatus,amountReviewRequired:amount.amountReviewRequired,reviewReasons:amount.reviewReasons,country:reconciliation.country,currency:reconciliation.currency});
            }
            const summary={status:'committed',commandDigest:digest,commandType:command.commandType,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,actorUid:actor.uid,reconciled,amountReviewRequired,supersededReconciliations:prepared.filter(x=>x.priorRecRef).length,reconciliationBatchId:batchId,sourceRef,sourceRevision,detail,externalPaymentConfirmed:false,externalPaymentWrites:0,bankWrites:0,hrWrites:0,updatedAt:reconciledAt};
            tx.set(audit,{...summary,auditType:'finance.historical.reconcile',idempotencyKey:command.idempotencyKey},{merge:false});providerWrites++;
            tx.set(receipt,{...summary,providerAck:true,providerWrites:providerWrites+1,entityId:batchId},{merge:false});providerWrites++;
            return ack(command,{entityType:'historicalPaymentReconciliation',entityId:batchId,reconciled,amountReviewRequired,reconciliationBatchId:batchId,sourceRef,sourceRevision,detail,idempotentReplay:false,providerWrites,hrWrites:0});
          }
          if(['finance.budget.save','finance.budget.delete'].includes(command.commandType)){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const previous=prior.data()||{};
              if(str(previous.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(previous.status==='committed')return ack(command,{entityType:'financeBudget',entityId:previous.entityId,budget:previous.entity||null,idempotentReplay:true,providerWrites:0});
            }
            const removing=command.commandType==='finance.budget.delete',payload=command.payload||{};
            const projectSnap=await tx.get(project),config=projectSnap.exists?(projectSnap.data()||{}):{};
            const country=str(payload.country||payload.pais),currency=str(payload.currency||payload.moneda),concept=str(payload.concept||payload.concepto);
            const configuredCurrencies=config.currency||config.currencies||{};
            const configuredCountries=uniq(config.countries||config.paises||Object.keys(configuredCurrencies));
            const expectedConfiguredCurrency=str(configuredCurrencies[country]);
            const budgetId=str(command.entityId)||(removing?'':('bud-'+sha([command.tenantId,command.projectId,command.periodId,country,currency,concept.toLowerCase(),command.idempotencyKey].join('\0')).slice(0,32)));
            if(!budgetId)throw new Error('FINANCE_BUDGET_ID_REQUIRED');
            const budgetRef=tenant.collection('financeBudgets').doc(budgetId),snap=await tx.get(budgetRef),existing=snap.exists?(snap.data()||{}):{};
            if(removing||snap.exists){
              if(!snap.exists)throw new Error('FINANCE_BUDGET_MISSING');
              if(str(existing.tenantId)!==str(command.tenantId)||str(existing.projectId)!==str(command.projectId)||str(existing.periodId)!==str(command.periodId))
                throw new Error('FINANCE_BUDGET_SCOPE_CONFLICT');
              if(str(existing.status)==='deleted')throw new Error('FINANCE_BUDGET_ALREADY_DELETED');
            }
            if(str(command.expectedVersion)!==(snap.exists?str(versionOf(existing)):'absent'))
              throw new Error('FINANCE_BUDGET_EXPECTED_VERSION_CONFLICT');
            let budget;
            const stamp=now();
            if(removing){
              budget={...existing,status:'deleted',deletedAt:stamp,deletedBy:actor.uid,version:Number(existing.version||0)+1,updatedAt:stamp};
            }else{
              if(!country||!currency||!configuredCountries.length||!configuredCountries.includes(country)||!expectedConfiguredCurrency)
                throw new Error('FINANCE_BUDGET_COUNTRY_CURRENCY_CONFIG_REQUIRED');
              if(expectedConfiguredCurrency!==currency)throw new Error('FINANCE_BUDGET_CURRENCY_SCOPE_CONFLICT');
              if(!concept||concept.length>120||/[<>\u0000-\u001f\u007f]/.test(concept))throw new Error('FINANCE_BUDGET_CONCEPT_INVALID');
              const amount=Number(payload.amount??payload.monto);
              if(payload.amount==null&&payload.monto==null||!Number.isFinite(amount)||amount<0)
                throw new Error('FINANCE_BUDGET_AMOUNT_INVALID');
              if(snap.exists&&(str(existing.country)!==country||str(existing.currency)!==currency))
                throw new Error('FINANCE_BUDGET_COUNTRY_CURRENCY_IMMUTABLE');
              budget={id:budgetId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,
                country,pais:country,currency,moneda:currency,concept,concepto:concept,amount,monto:amount,
                status:'active',sourceType:'admin_budget_plan',bankPaymentConfirmed:false,
                version:Number(existing.version||0)+1,createdBy:str(existing.createdBy||actor.uid),
                createdAt:str(existing.createdAt||stamp),updatedBy:actor.uid,updatedAt:stamp};
            }
            tx.set(budgetRef,budget,{merge:false});
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,
              entityType:'financeBudget',entityId:budgetId,commandType:command.commandType,actorUid:actor.uid,
              actorRole:actor.role,idempotencyKey:command.idempotencyKey,versionBefore:Number(existing.version||0),
              versionAfter:budget.version,country:budget.country,currency:budget.currency,amount:budget.amount,
              status:budget.status,createdAt:stamp},{merge:false});
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:budgetId,entity:budget,commandType:command.commandType,providerAck:true,actorUid:actor.uid,updatedAt:stamp},{merge:false});
            return ack(command,{entityType:'financeBudget',entityId:budgetId,budget,providerWrites:3,idempotentReplay:false,hrWrites:0,externalPaymentWrites:0,bankWrites:0});
          }
          if(command.commandType==='finance.movement.metadata.update'){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const p=prior.data()||{};
              if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(p.status==='committed')return ack(command,{entityType:'financialMovement',entityId:p.entityId,movement:p.entity,metadataOnly:true,amountsChanged:false,movementCreated:false,idempotentReplay:true,providerWrites:0,hrWrites:0,financialFactsSha256:p.financialFactsSha256});
            }
            const movementId=str(command.entityId),movementRef=tenant.collection('financialMovements').doc(movementId);
            const [movementSnap,projectSnap]=await Promise.all([tx.get(movementRef),tx.get(project)]);
            if(!movementSnap.exists)throw new Error('FINANCE_MOVEMENT_MISSING');
            const existing=movementSnap.data()||{};
            if(!projectSnap.exists||str(existing.id)!==movementId||str(existing.tenantId)!==str(command.tenantId)||str(existing.projectId)!==str(command.projectId)||str(existing.periodId)!==str(command.periodId)||existing.global===true)throw new Error('FINANCE_MOVEMENT_SCOPE_CONFLICT');
            if(str(command.expectedVersion)!==str(versionOf(existing)))throw new Error('FINANCE_METADATA_EXPECTED_VERSION_CONFLICT');
            if(existing.version!=null&&(!Number.isSafeInteger(Number(existing.version))||Number(existing.version)<0||Number(existing.version)>=Number.MAX_SAFE_INTEGER))throw new Error('FINANCE_METADATA_VERSION_INVALID');
            if(existing.tipo!=='ingreso'||!['anticipo','remesa'].includes(str(existing.tipoIngreso))||!/^admin-entry:[a-f0-9]{40}$/.test(str(existing.sourceRef))||existing.accountId||existing.visitaId||existing.visitId||existing.lote||existing.loteId)throw new Error('FINANCE_METADATA_MANUAL_ADVANCE_REQUIRED');
            if(actor.role!=='super'&&actor.countries.length&&!actor.countries.includes(str(existing.country||existing.pais)))throw new Error('FINANCE_ACTOR_COUNTRY_DENIED');
            const patch=Object.fromEntries(Object.entries(command.payload.patch).map(([k,v])=>[k,str(v)]));
            // Receipt date and canonical cash ledger period must stay consistent.
            // Program month remains descriptive; no period transfer is implied.
            if(patch.fecha&&str(existing.periodId).match(/20\d{2}-(?:0[1-9]|1[0-2])$/)?.[0]!==patch.fecha.slice(0,7))throw new Error('FINANCE_METADATA_CASH_PERIOD_CONFLICT');
            const excluded=new Set(['cat','fecha','desc','version','updatedAt','updatedBy','metadataCorrection']);
            const financialFacts=value=>Object.fromEntries(Object.entries(value).filter(([k])=>!excluded.has(k)));
            const beforeFacts=sha(financialFacts(existing)),stamp=now();
            const correction={authorityRef:str(command.payload.authorityRef),reason:str(command.payload.reason),authorityType:'USER_DECLARED_METADATA_CORRECTION',providerReceiptId:receiptId(command),bankEvidenceConfirmed:false};
            const next={...existing,...patch,version:Number(existing.version||0)+1,updatedAt:stamp,updatedBy:actor.uid,metadataCorrection:correction};
            if(sha(financialFacts(next))!==beforeFacts)throw new Error('FINANCE_METADATA_FINANCIAL_FACTS_CHANGED');
            tx.set(movementRef,{...patch,version:next.version,updatedAt:stamp,updatedBy:actor.uid,metadataCorrection:correction},{merge:true});
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,entityType:'financialMovement',entityId:movementId,commandType:command.commandType,actorUid:actor.uid,actorRole:actor.role,idempotencyKey:command.idempotencyKey,metadataOnly:true,amountsChanged:false,movementCreated:false,bankWrites:0,hrWrites:0,financialFactsSha256:beforeFacts,beforeMetadata:Object.fromEntries(Object.keys(patch).map(k=>[k,existing[k]??null])),afterMetadata:patch,...correction,createdAt:stamp},{merge:false});
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:movementId,commandType:command.commandType,providerAck:true,actorUid:actor.uid,entity:next,metadataOnly:true,financialFactsSha256:beforeFacts,updatedAt:stamp},{merge:false});
            return ack(command,{entityType:'financialMovement',entityId:movementId,movement:next,metadataOnly:true,amountsChanged:false,movementCreated:false,financialFactsSha256:beforeFacts,idempotentReplay:false,providerWrites:3,hrWrites:0});
          }
          if(command.commandType==='finance.movement.create'){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const p=prior.data()||{};
              if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(p.status==='committed')return ack(command,{entityType:'financialMovement',entityId:p.entityId,movement:p.entity||null,linkedAccount:p.linkedAccount||null,idempotentReplay:true,providerWrites:0});
            }
            const projectSnap=global?null:await tx.get(project),projectData=projectSnap?.exists?(projectSnap.data()||{}):{};
            const tipo=str(command.payload?.tipo).toLowerCase(),country=str(command.payload?.country||command.payload?.pais),currency=str(command.payload?.currency||command.payload?.moneda);
            const amount=Math.abs(Number(command.payload?.amount??command.payload?.monto));
            if(!['ingreso','egreso'].includes(tipo))throw new Error('FINANCE_MOVEMENT_TYPE_INVALID');
            if(!country)throw new Error('FINANCE_MOVEMENT_COUNTRY_REQUIRED');
            if(!currency)throw new Error('FINANCE_MOVEMENT_CURRENCY_REQUIRED');
            if(global&&(!/^[A-Z]{2}$/.test(country)||currency.length>12||/[<>&"'\s\\]/.test(currency)))throw new Error('FINANCE_GLOBAL_COUNTRY_CURRENCY_INVALID');
            if(global&&actor.role!=='super'&&actor.countries.length&&!actor.countries.includes(country))throw new Error('FINANCE_ACTOR_COUNTRY_DENIED');
            if(!Number.isFinite(amount)||amount<=0)throw new Error('FINANCE_MOVEMENT_AMOUNT_INVALID');
            const configuredCurrency=str(projectData?.currency?.[country]||projectData?.currencies?.[country]);
            if(configuredCurrency&&configuredCurrency!==currency)throw new Error('FINANCE_MOVEMENT_CURRENCY_SCOPE_CONFLICT');
            const tipoIngreso=str(command.payload?.tipoIngreso).toLowerCase(),tipoEgreso=str(command.payload?.tipoEgreso).toLowerCase();
            const incomeTypes=new Set(['comisiones','honorarios','anticipo','facturacion','financiamiento','remesa','cobro_cxc']);
            const expenseTypes=new Set(['honorarios_shopper','gasto','impuesto','abono_cxp','otro']);
            if(tipo==='ingreso'&&!incomeTypes.has(tipoIngreso))throw new Error('FINANCE_INCOME_CLASSIFICATION_REQUIRED');
            if(tipo==='egreso'&&!expenseTypes.has(tipoEgreso))throw new Error('FINANCE_EXPENSE_CLASSIFICATION_REQUIRED');
            const revenueRecognized=tipo==='ingreso'&&['comisiones','honorarios','facturacion'].includes(tipoIngreso);
            const nonOperating=tipo==='ingreso'&&tipoIngreso==='financiamiento';
            const movementId=str(command.entityId)||('mov-'+sha(`${command.tenantId}\0${command.projectId}\0${command.periodId}\0${command.idempotencyKey}`).slice(0,28));
            const movementRef=tenant.collection('financialMovements').doc(movementId),movementSnap=await tx.get(movementRef);
            if(movementSnap.exists)throw new Error('FINANCE_MOVEMENT_ALREADY_EXISTS');
            const ts=now(),movement={id:movementId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),tipo,tipoIngreso:tipo==='ingreso'?tipoIngreso:null,tipoEgreso:tipo==='egreso'?tipoEgreso:null,cat:str(command.payload?.cat||command.payload?.categoria||'Movimiento'),categoria:str(command.payload?.categoria),pais:country,country,currency,moneda:currency,monto:tipo==='ingreso'?amount:-amount,amount,revenueRecognized,operatingRevenue:revenueRecognized,nonOperating,sourceStatus:'confirmed',sourceRef:`admin-entry:${receiptId(command)}`,fecha:str(command.payload?.fecha)||today(),desc:str(command.payload?.desc||command.payload?.description),beneficiario:str(command.payload?.beneficiario)||null,estado:str(command.payload?.estado)||'Confirmado',createdBy:actor.uid,createdAt:ts,updatedAt:ts};
            tx.create(movementRef,movement);let providerWrites=1,linkedAccount=null;
            if(nonOperating){
              const accountId='fin-'+sha(`${movementId}\0cxp`).slice(0,28),accountRef=tenant.collection('financeAccounts').doc(accountId);
              linkedAccount={id:accountId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),kind:'cxp',concepto:str(command.payload?.concepto||command.payload?.cat||'Financiamiento'),origin:'financiamiento',sourceMovementId:movementId,pais:country,country,currency,moneda:currency,monto:amount,originalAmount:amount,saldo:amount,balance:amount,status:'open',createdBy:actor.uid,createdAt:ts,updatedAt:ts};
              tx.create(accountRef,linkedAccount);providerWrites++;
            }
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),entityType:'financialMovement',entityId:movementId,commandType:command.commandType,actorUid:actor.uid,actorRole:actor.role,idempotencyKey:command.idempotencyKey,revenueRecognized,nonOperating,createdAt:ts},{merge:false});providerWrites++;
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:movementId,commandType:command.commandType,providerAck:true,actorUid:actor.uid,entity:movement,linkedAccount,updatedAt:ts},{merge:false});providerWrites++;
            return ack(command,{entityType:'financialMovement',entityId:movementId,movement,linkedAccount,providerWrites,idempotentReplay:false});
          }
          if(command.commandType==='finance.account.create'){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const p=prior.data()||{};
              if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(p.status==='committed')return ack(command,{entityType:'financeAccount',entityId:p.entityId,account:p.entity||null,idempotentReplay:true,providerWrites:0});
            }
            const kind=str(command.payload?.kind).toLowerCase(),country=str(command.payload?.country||command.payload?.pais),currency=str(command.payload?.currency||command.payload?.moneda);
            const amount=Math.abs(Number(command.payload?.amount??command.payload?.monto));
            if(!['cxp','cxc'].includes(kind))throw new Error('FINANCE_ACCOUNT_KIND_INVALID');
            if(!country||!currency)throw new Error('FINANCE_ACCOUNT_SCOPE_REQUIRED');
            if(global&&(!/^[A-Z]{2}$/.test(country)||currency.length>12||/[<>&"'\s\\]/.test(currency)))throw new Error('FINANCE_GLOBAL_COUNTRY_CURRENCY_INVALID');
            if(global&&actor.role!=='super'&&actor.countries.length&&!actor.countries.includes(country))throw new Error('FINANCE_ACTOR_COUNTRY_DENIED');
            if(!Number.isFinite(amount)||amount<=0)throw new Error('FINANCE_ACCOUNT_AMOUNT_INVALID');
            const projectSnap=global?null:await tx.get(project),projectData=projectSnap?.exists?(projectSnap.data()||{}):{};
            const configuredCurrency=str(projectData?.currency?.[country]||projectData?.currencies?.[country]);
            if(configuredCurrency&&configuredCurrency!==currency)throw new Error('FINANCE_ACCOUNT_CURRENCY_SCOPE_CONFLICT');
            const accountId=str(command.entityId)||('acct-'+sha(`${command.tenantId}\0${command.projectId}\0${command.periodId}\0${kind}\0${command.idempotencyKey}`).slice(0,28));
            const accountRef=tenant.collection('financeAccounts').doc(accountId),accountSnap=await tx.get(accountRef);
            if(accountSnap.exists)throw new Error('FINANCE_ACCOUNT_ALREADY_EXISTS');
            const visitId=str(command.payload?.visitId||command.payload?.visitaId)||null,ts=now(),account={id:accountId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),kind,concepto:str(command.payload?.concepto||command.payload?.counterparty||'Cuenta'),counterparty:str(command.payload?.counterparty)||null,origin:str(command.payload?.origin||'manual'),visitId,visitaId:visitId,pais:country,country,currency,moneda:currency,monto:amount,originalAmount:amount,saldo:amount,balance:amount,vence:str(command.payload?.dueDate||command.payload?.vence)||null,status:'open',sourceRef:`admin-entry:${receiptId(command)}`,createdBy:actor.uid,createdAt:ts,updatedAt:ts};
            tx.create(accountRef,account);let providerWrites=1;
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),entityType:'financeAccount',entityId:accountId,commandType:command.commandType,actorUid:actor.uid,actorRole:actor.role,idempotencyKey:command.idempotencyKey,kind,createdAt:ts},{merge:false});providerWrites++;
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:accountId,commandType:command.commandType,providerAck:true,actorUid:actor.uid,entity:account,updatedAt:ts},{merge:false});providerWrites++;
            return ack(command,{entityType:'financeAccount',entityId:accountId,account,providerWrites,idempotentReplay:false});
          }
          if(command.commandType==='finance.account.apply'){
            const prior=await tx.get(receipt);
            if(prior.exists){
              const p=prior.data()||{};
              if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
              if(p.status==='committed')return ack(command,{entityType:'financeAccount',entityId:p.entityId,account:p.entity||null,movement:p.movement||null,idempotentReplay:true,providerWrites:0});
            }
            const accountId=str(command.entityId||command.payload?.accountId),accountRef=tenant.collection('financeAccounts').doc(accountId),accountSnap=await tx.get(accountRef);
            if(!accountSnap.exists)throw new Error('FINANCE_ACCOUNT_MISSING');
            const account=accountSnap.data()||{};
            if(str(account.tenantId||command.tenantId)!==str(command.tenantId)||str(account.projectId)!==str(command.projectId))throw new Error('FINANCE_ACCOUNT_SCOPE_CONFLICT');
            if(global&&(account.id!==accountId||account.global!==true||account.projectId!==null||account.tenantId!==command.tenantId||account.periodId!==command.periodId))throw new Error('FINANCE_ACCOUNT_SCOPE_CONFLICT');
            if(global&&actor.role!=='super'&&actor.countries.length&&!actor.countries.includes(str(account.country||account.pais)))throw new Error('FINANCE_ACTOR_COUNTRY_DENIED');
            if(!global&&account.global===true)throw new Error('FINANCE_ACCOUNT_SCOPE_CONFLICT');
            const expected=str(command.expectedVersion),actual=str(versionOf(account));if(expected&&expected!=='source-current'&&expected!==actual)throw new Error('FINANCE_EXPECTED_VERSION_CONFLICT');
            const amount=Math.abs(Number(command.payload?.amount??command.payload?.monto)),balance=Number(account.balance??account.saldo);
            if(!Number.isFinite(amount)||amount<=0||!Number.isFinite(balance)||amount>balance)throw new Error('FINANCE_ACCOUNT_APPLY_AMOUNT_INVALID');
            const kind=str(account.kind).toLowerCase();if(!['cxp','cxc'].includes(kind))throw new Error('FINANCE_ACCOUNT_KIND_INVALID');
            const next=Math.max(0,balance-amount),ts=now(),movementId='acct-'+sha(`${accountId}\0${command.idempotencyKey}`).slice(0,30);
            const movementRef=tenant.collection('financialMovements').doc(movementId),movementSnap=await tx.get(movementRef);if(movementSnap.exists)throw new Error('FINANCE_ACCOUNT_MOVEMENT_ALREADY_EXISTS');
            const isReceivable=kind==='cxc';
            const movement={id:movementId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),tipo:isReceivable?'ingreso':'egreso',tipoIngreso:isReceivable?'cobro_cxc':null,tipoEgreso:isReceivable?null:'abono_cxp',cat:(isReceivable?'Cobro CxC · ':'Abono CxP · ')+str(account.concepto),categoria:'Financiero',pais:str(account.pais||account.country),country:str(account.country||account.pais),currency:str(account.currency||account.moneda),moneda:str(account.moneda||account.currency),monto:isReceivable?amount:-amount,amount,revenueRecognized:false,operatingRevenue:false,cashCollection:isReceivable,sourceStatus:'confirmed',sourceRef:`finance-account:${accountId}`,accountId,fecha:str(command.payload?.fecha)||today(),desc:str(command.payload?.desc)||null,estado:'Confirmado',createdBy:actor.uid,createdAt:ts,updatedAt:ts};
            const updated={...account,saldo:next,balance:next,status:next===0?'closed':'open',updatedAt:ts,version:Number(account.version||0)+1,lastMovementId:movementId};
            tx.set(accountRef,{saldo:next,balance:next,status:updated.status,updatedAt:ts,version:updated.version,lastMovementId:movementId},{merge:true});
            tx.create(movementRef,movement);let providerWrites=2;
            tx.set(audit,{tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,...ledgerScopeFields(command),entityType:'financeAccount',entityId:accountId,commandType:command.commandType,actorUid:actor.uid,actorRole:actor.role,idempotencyKey:command.idempotencyKey,movementId,amount,balanceBefore:balance,balanceAfter:next,createdAt:ts},{merge:false});providerWrites++;
            tx.set(receipt,{status:'committed',commandDigest:digest,entityId:accountId,commandType:command.commandType,providerAck:true,actorUid:actor.uid,entity:updated,movement,updatedAt:ts},{merge:false});providerWrites++;
            return ack(command,{entityType:'financeAccount',entityId:accountId,account:updated,movement,providerWrites,idempotentReplay:false});
          }
          const prior=await tx.get(receipt);
          if(prior.exists){
            const p=prior.data()||{};
            if(str(p.commandDigest)!==digest)throw new Error('FINANCE_IDEMPOTENCY_REUSE_DIFFERENT_PAYLOAD');
            if(p.status==='committed')return ack(command,{pagadas:Number(p.pagadas||0),fechaPago:p.fechaPago||fechaPago,loteIds:arr(p.loteIds),porPais:p.porPais||{},detalle:arr(p.detalle),reviewRequired:arr(p.reviewRequired),idempotentReplay:true,providerWrites:0});
          }

          const refsInput=arr(command.payload?.visitRefs),resolvedRows=[];
          for(const id of visitIds){const hinted=refsInput.find(x=>str(x?.visitId)===id)||{};resolvedRows.push(await resolveVisitDocument(tx,visits,id,hinted.hrRowId));}
          const resolvedIds=resolvedRows.filter(row=>row.snap?.exists).map(row=>row.ref.path);
          if(new Set(resolvedIds).size!==resolvedIds.length)throw new Error('FINANCE_DUPLICATE_DURABLE_VISIT');
          const expectedPairs=[];
          const valid=[],reviewRequired=[];
          for(let i=0;i<visitIds.length;i++){
            const id=visitIds[i],resolved=resolvedRows[i],snap=resolved.snap;
            if(!snap?.exists){reviewRequired.push({id,motivo:'Visita no encontrada'});continue;}
            const v=snap.data()||{};expectedPairs.push([id,versionOf(v)]);
            if(str(v.tenantId||command.tenantId)!==str(command.tenantId)||str(v.projectId||command.projectId)!==str(command.projectId)){reviewRequired.push({id,motivo:'Proyecto/tenant no coincide con el alcance'});continue;}
            if(str(v.periodId)!==str(command.periodId)){reviewRequired.push({id,motivo:'Periodo no coincide con el alcance activo'});continue;}
            const duplicate=paymentDuplicateOf(v);if(!duplicate.ok){reviewRequired.push({id,motivo:duplicate.reason});continue;}
            const pais=str(v.pais||v.country),currency=str(v.currency||v.moneda);if(!pais){reviewRequired.push({id,motivo:'País ausente'});continue;}if(!currency){reviewRequired.push({id,motivo:'Moneda ausente'});continue;}
            const amount=amountOf(v);if(!amount.ok){reviewRequired.push({id,motivo:amount.reason});continue;}
            const eligibility=paymentOperationalEligibilityOf(v);if(!eligibility.ok){reviewRequired.push({id,motivo:eligibility.reason});continue;}
            valid.push({id,ref:resolved.ref,v,pais,currency,total:amount.total});
          }
          if(str(command.expectedVersion)!==clientHash(expectedPairs))throw new Error('FINANCE_EXPECTED_VERSION_CONFLICT');

          const groups=new Map();
          for(const item of valid){const key=[item.pais,item.currency,referencia].join('::');if(!groups.has(key))groups.set(key,[]);groups.get(key).push(item);}
          const totalsByCountry=new Map(),detalle=[],loteIds=[];let providerWrites=0;
          for(const group of groups.values()){
            const pais=group[0].pais,currency=group[0].currency,lote=lotId(command,pais,currency,referencia,group.map(x=>x.id));loteIds.push(lote);
            let lotTotal=0;
            for(const item of group){
              const ts=now();lotTotal+=item.total;
              tx.set(item.ref,{estado:'liquidada',fechaPago,realizada:item.v.realizada||fechaPago,loteId:lote,loteRef:referencia||null,paymentState:'platform_recorded_pending_external_reconciliation',externalPaymentConfirmed:false,paymentSourceRef:null,lastPaymentCommandId:receiptId(command),updatedAt:ts,version:Number(item.v.version||0)+1},{merge:true});providerWrites++;
              const movementId=`pay-${sha(`${command.tenantId}\0${command.projectId}\0${command.periodId}\0${item.id}\0${lote}`).slice(0,32)}`;
              const movementRef=tenant.collection('financialMovements').doc(movementId);
              tx.set(movementRef,{id:movementId,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,tipo:'egreso',cat:`Honorario · ${str(item.v.shopper||'Evaluador')}`,pais,monto:-item.total,currency,desc:`${str(item.v.sucursal)} · lote ${lote}`,estado:'Pagado',origen:'lote',lote,shopper:str(item.v.shopper),shopperId:str(item.v.shopperId)||null,visitaId:item.id,fecha:fechaPago,externalPaymentConfirmed:false,paymentState:'platform_recorded_pending_external_reconciliation',paymentSourceRef:null,updatedAt:ts,createdAt:ts},{merge:false});providerWrites++;
              detalle.push({shopper:str(item.v.shopper||'Evaluador'),shopperId:str(item.v.shopperId)||null,sucursal:str(item.v.sucursal),pais,monto:item.total,cur:currency,visitaId:item.id,loteId:lote});
            }
            if(!totalsByCountry.has(pais))totalsByCountry.set(pais,[]);
            totalsByCountry.get(pais).push({monto:lotTotal,n:group.length,cur:currency});
            const lotRef=tenant.collection('paymentLots').doc(lote);
            tx.set(lotRef,{id:lote,loteId:lote,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,pais,currency,referencia:referencia||null,visitIds:group.map(x=>x.id).sort(),monto:lotTotal,estado:'Pagado',fechaPago,externalPaymentConfirmed:false,paymentState:'platform_recorded_pending_external_reconciliation',paymentSourceRef:null,updatedAt:now(),createdAt:now()},{merge:false});providerWrites++;
          }
          const porPais=Object.fromEntries(Array.from(totalsByCountry,([country,totals])=>{
            if(totals.length===1)return [country,totals[0]];
            return [country,{monto:null,cur:null,n:totals.reduce((n,subtotal)=>n+subtotal.n,0),
              porMoneda:Object.fromEntries(totals.map(subtotal=>[subtotal.cur,subtotal]))}];
          }));
          const summary={status:'committed',commandDigest:digest,commandType:command.commandType,tenantId:command.tenantId,projectId:command.projectId,periodId:command.periodId,actorUid:actor.uid,pagadas:valid.length,fechaPago,loteIds,porPais,detalle,reviewRequired,externalPaymentConfirmed:false,externalPaymentWrites:0,bankWrites:0,updatedAt:now()};
          tx.set(audit,{...summary,auditType:'finance.payment.batch',idempotencyKey:command.idempotencyKey,automaticBankConfirmation:false},{merge:false});providerWrites++;
          tx.set(receipt,{...summary,providerAck:true,providerWrites:providerWrites+1},{merge:false});providerWrites++;
          return ack(command,{pagadas:valid.length,fechaPago,loteIds,porPais,detalle,reviewRequired,idempotentReplay:false,providerWrites});
        });
      }catch(error){return blocked(command,str(error?.message||error));}
    },
    status(){return {version:VERSION,enabled:true,allowedTenantIds:uniq(policy.allowedTenantIds),allowedProjectIds:uniq(policy.allowedProjectIds),durableFirestoreWrites:true,externalPaymentConfirmed:false,externalPaymentWrites:false,bankWrites:false,hrWrites:false,conflictPolicy:policy.conflictPolicy};}
  });
}

export default {VERSION,COMMAND_TYPES,OPERATOR_ROLES,validateProviderPolicy,createFinanceCommandProvider};
