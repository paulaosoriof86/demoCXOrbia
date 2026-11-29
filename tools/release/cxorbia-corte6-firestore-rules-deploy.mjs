import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {selectHrPeriodWindow} from '../../backend/runtime/cxorbia-excel-operational-snapshot-v1.mjs';
import {reviewedRecipient} from '../qa/cxorbia-i3-reader-stop-google.mjs';
import {E10, exactPendingRules, validateMakeAdmission, coldReaderMinimum, monitoredSheetRegistry, recoveryBuildSpecDigest} from './cxorbia-i3-e10-rules-contract.mjs';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const git = (...args) => execFileSync('git', args, {encoding:'utf8',maxBuffer:8*1024*1024});
const demand = (ok, label) => { if (!ok) throw Error(label); };

async function request(token, method, url, body){
  const r = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : {'Content-Type':'application/json'})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch {}
  return {ok:r.ok,status:r.status,payload};
}
function fail(label, response){
  const code = response?.payload?.error?.status || response?.status || 'unknown';
  const message = String(response?.payload?.error?.message || label).replace(/[\r\n]+/g,' ').slice(0,220);
  throw new Error(`${label}:${code}:${message}`);
}


async function historicalDeploy(){
const expectedProject = process.env.CXORBIA_EXPECTED_PROJECT || 'cxorbia-backend-dev';
const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
const rulesPath = process.env.CXORBIA_RULES_SOURCE || 'firestore.rules';
const out = process.env.CXORBIA_RULES_DEPLOY_REPORT || 'app/docs/evidence/CORTE6-FIRESTORE-RULES-DEPLOY-LATEST.json';
const execute = process.env.CXORBIA_EXECUTE_FIRESTORE_RULES === 'true';
const releaseName = `projects/${expectedProject}/releases/cloud.firestore`;

if (!credentialPath || !fs.existsSync(credentialPath)) throw new Error('credential_missing');
if (!fs.existsSync(rulesPath)) throw new Error('rules_source_missing');
const sa = JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
if (sa.project_id !== expectedProject) throw new Error(`wrong_project:${sa.project_id || 'missing'}!=${expectedProject}`);

const {default:admin}=await import('firebase-admin');
const credential = admin.credential.cert(sa);
const token = await credential.getAccessToken();
if (!token?.access_token) throw new Error('oauth_token_unavailable');
const source = fs.readFileSync(rulesPath, 'utf8');
const sourceSha256 = sha(source);

const iamPermissions = [
  'firebaserules.rulesets.create',
  'firebaserules.rulesets.get',
  'firebaserules.rulesets.list',
  'firebaserules.rulesets.test',
  'firebaserules.releases.get',
  'firebaserules.releases.update',
  'serviceusage.services.use',
  'resourcemanager.projects.get'
];
const iam = await request(token.access_token,
  'POST',
  `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(expectedProject)}:testIamPermissions`,
  {permissions:iamPermissions}
);
if (!iam.ok) fail('iam_test_failed', iam);
const granted = new Set(Array.isArray(iam.payload?.permissions) ? iam.payload.permissions : []);
const directRequired = [
  'firebaserules.rulesets.create',
  'firebaserules.rulesets.get',
  'firebaserules.releases.get',
  'firebaserules.releases.update',
  'serviceusage.services.use',
  'resourcemanager.projects.get'
];
const missingDirect = directRequired.filter(p => !granted.has(p));
if (missingDirect.length) throw new Error(`direct_rules_api_permissions_missing:${missingDirect.join(',')}`);

const beforeRelease = await request(token.access_token, 'GET', `https://firebaserules.googleapis.com/v1/${releaseName}`);
if (!beforeRelease.ok || !beforeRelease.payload?.rulesetName) fail('current_release_unavailable', beforeRelease);
const beforeRulesetName = String(beforeRelease.payload.rulesetName);
const beforeRuleset = await request(token.access_token, 'GET', `https://firebaserules.googleapis.com/v1/${beforeRulesetName}`);
if (!beforeRuleset.ok) fail('current_ruleset_unavailable', beforeRuleset);
const beforeFile = (beforeRuleset.payload?.source?.files || []).find(f => f?.name === 'firestore.rules') || (beforeRuleset.payload?.source?.files || [])[0] || {};
const beforeSourceSha256 = sha(beforeFile.content || '');
if (execute && expectedProject === E10.project && ([E10.targetHash,'751b1074d76704a972926dcf6df8593c30ac19c5baf7a2d87d71f8b6bb52b22d'].some(hash => hash === sourceSha256 || hash === beforeSourceSha256))) {
  throw Error('RELEASE_COMPOSITION_FAILURE:E10_PAIRED_OWNER_REQUIRED');
}
const alreadyCurrent = beforeSourceSha256 === sourceSha256;

const report = {
  schemaVersion:'cxorbia.corte6-firestore-rules-deploy.v1',
  generatedAt:new Date().toISOString(),
  projectId:expectedProject,
  releaseName,
  execute,
  authorizedScope:'firestore_rules_only',
  sourceSha256,
  before:{rulesetName:beforeRulesetName,sourceSha256:beforeSourceSha256},
  iam:{directApiReady:true,rulesetsTestPermission:granted.has('firebaserules.rulesets.test')},
  diagnosis:{firebaseCliPretestBlocked:granted.has('firebaserules.rulesets.test')===false},
  alreadyCurrent,
  createdRuleset:false,
  releaseUpdated:false,
  verified:false,
  providerWrites:0,
  after:null,
  safety:{authWrites:0,firestoreDataWrites:0,storageWrites:0,hostingDeploys:0,production:false,merge:false,secretsExported:false}
};

if (!execute) {
  report.decision = alreadyCurrent ? 'DRY_RUN_ALREADY_CURRENT' : 'DRY_RUN_READY_DIRECT_RULES_API';
} else if (alreadyCurrent) {
  report.decision = 'PASS_ALREADY_CURRENT_NO_RULES_WRITE';
  report.verified = true;
  report.after = {rulesetName:beforeRulesetName,sourceSha256:beforeSourceSha256};
} else {
  const created = await request(token.access_token,
    'POST',
    `https://firebaserules.googleapis.com/v1/projects/${encodeURIComponent(expectedProject)}/rulesets`,
    {source:{files:[{name:'firestore.rules',content:source}]}}
  );
  if (!created.ok || !created.payload?.name) fail('ruleset_create_failed', created);
  const newRulesetName = String(created.payload.name);
  report.createdRuleset = true;
  report.providerWrites += 1;

  const patched = await request(token.access_token,
    'PATCH',
    `https://firebaserules.googleapis.com/v1/${releaseName}`,
    {release:{name:releaseName,rulesetName:newRulesetName},updateMask:'rulesetName'}
  );
  if (!patched.ok || patched.payload?.rulesetName !== newRulesetName) fail('release_patch_failed', patched);
  report.releaseUpdated = true;
  report.providerWrites += 1;

  const afterRelease = await request(token.access_token, 'GET', `https://firebaserules.googleapis.com/v1/${releaseName}`);
  if (!afterRelease.ok || afterRelease.payload?.rulesetName !== newRulesetName) fail('release_readback_mismatch', afterRelease);
  const afterRuleset = await request(token.access_token, 'GET', `https://firebaserules.googleapis.com/v1/${newRulesetName}`);
  if (!afterRuleset.ok) fail('new_ruleset_readback_failed', afterRuleset);
  const afterFile = (afterRuleset.payload?.source?.files || []).find(f => f?.name === 'firestore.rules') || (afterRuleset.payload?.source?.files || [])[0] || {};
  const afterSourceSha256 = sha(afterFile.content || '');
  if (afterSourceSha256 !== sourceSha256) throw new Error(`rules_source_hash_mismatch:${afterSourceSha256}`);
  report.verified = true;
  report.after = {rulesetName:newRulesetName,sourceSha256:afterSourceSha256};
  report.decision = 'PASS_DIRECT_FIRESTORE_RULES_DEPLOY_VERIFIED';
}

fs.mkdirSync(new URL('../../app/docs/evidence/', import.meta.url), {recursive:true});
fs.writeFileSync(out, JSON.stringify(report,null,2)+'\n','utf8');
console.log(JSON.stringify({projectId:expectedProject,decision:report.decision,execute,alreadyCurrent,createdRuleset:report.createdRuleset,releaseUpdated:report.releaseUpdated,verified:report.verified,providerWrites:report.providerWrites,rulesetsTestPermission:report.iam.rulesetsTestPermission,sourceSha256}));

}

const monitored = Object.freeze({
  mode: 'DIRECCION_SINGLE_MONITORED_DEV_WINDOW',
  grant: E10.authorityBlob,
  window: 'c22372cc658067912b11f58cf16a209fa2314f48',
  launchTag: E10.launchTag,
  image: E10.image,
  digest: E10.digest,
  operator: 'projects/cxorbia-backend-dev/serviceAccounts/cxorbia-c6-runner-dev@cxorbia-backend-dev.iam.gserviceaccount.com'
});
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const checksum = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const credits = value => Number.isSafeInteger(value) && value >= 0;

// The pre-armed recovery build is known before the publication build receives an ID.
// Read its immutable attestation and its *live* Google identity. The current control
// must pin those bytes following custody review. No self-asserted readiness in Make.
export function verifyRecoveryArm(control, observed, publicationId, cloud, now) {
  const fail = 'AUTH_FAILURE:INDEPENDENT_READER_RECOVERY_UNVERIFIED';
  const pin = control.recoveryArm;
  demand(uuid(publicationId) && uuid(pin?.buildId) && pin.buildId !== publicationId &&
    checksum(pin.sha256) && checksum(pin.buildSpecSha256) &&
    /^[1-9][0-9]*$/.test(pin.generation || '') && control.authorityBlob === monitored.grant, fail);
  const uri = 'gs://cxorbia-backend-dev_cloudbuild/cxorbia-i3-paired-dev/results/' + pin.buildId +
    '/make-reader-recovery-armed.json#' + pin.generation;
  const raw = cloud('storage','cat',uri);
  demand(sha(raw) === pin.sha256 || sha(raw+'\n') === pin.sha256, fail);
  const arm = JSON.parse(raw);
  const native = JSON.parse(cloud('builds','describe',pin.buildId,'--region=global','--format=json'));
  const recipient = reviewedRecipient(native,pin.controlHead,pin.custodyGeneration);
  const timeoutSeconds = Number(String(native.timeout).match(/^(\d+)s$/)?.[1]);
  const evidence = arm.evidence;
  const observedStop = evidence?.stop;
  const queues = evidence?.independentReadback;
  demand(native.id === pin.buildId && native.projectId === E10.project && native.status === 'WORKING' &&
    native.serviceAccount === monitored.operator && timeoutSeconds > 0 && timeoutSeconds <= 3600 &&
    (native.options?.machineType ?? 'E2_MEDIUM') === 'E2_MEDIUM' && recoveryBuildSpecDigest(native) === pin.buildSpecSha256 &&
    arm.recoveryBuildId === native.id && arm.recipientKeyId === recipient.keyId && arm.buildSpecSha256 === pin.buildSpecSha256 &&
    arm.authorityBlob === monitored.grant && arm.windowAuthorityBlob === monitored.window &&
    arm.launchTag === monitored.launchTag && arm.source === E10.source && arm.digest === monitored.digest &&
    arm.zone === 'eu2.make.com' && arm.readerId === 10200465 && arm.writerId === 10199316 &&
    arm.organizationId === 4090072 && arm.stopAcknowledged === true && arm.readerActive === false &&
    arm.running === 0 && arm.pending === 0 && arm.incomplete === 0 &&
    observedStop?.method === 'POST' && observedStop.path === '/api/v2/scenarios/10200465/stop' &&
    observedStop.status === 200 && observedStop.scenarioId === 10200465 && observedStop.isActive === false &&
    queues?.method === 'GET' && queues.readerId === 10200465 && queues.isActive === false &&
    queues.pending === 0 && queues.running === 0 && queues.incomplete === 0 &&
    Number.isSafeInteger(observedStop.observedAtMs) && Number.isSafeInteger(queues.observedAtMs) &&
    observedStop.observedAtMs >= arm.issuedAtMs && queues.observedAtMs >= observedStop.observedAtMs &&
    queues.observedAtMs <= now && ['custodyReadback','issuerRevocationBinding','compensationBinding'].every(k=>checksum(evidence[k])) &&
    Number.isSafeInteger(arm.issuedAtMs) && Number.isSafeInteger(arm.expiresAtMs) &&
    arm.issuedAtMs <= now && arm.expiresAtMs - arm.issuedAtMs <= 3600000 &&
    Number.isSafeInteger(arm.compensationDurationMs) && arm.compensationDurationMs > 0 &&
    observed.expiresAtMs + arm.compensationDurationMs <= arm.expiresAtMs &&
    arm.expiresAtMs <= Date.parse(native.startTime) + timeoutSeconds * 1000, fail);
}

// A provider allocation or a bounded shared window must cover both the grant and recovery.
export function verifiedAllocation(o, now, context = {}) {
  const exceptional = context.mode === monitored.mode;
  if (o.mode !== context.mode || (o.mode !== undefined && !exceptional)) return false;
  if (exceptional && (context.authorityBlob !== monitored.grant || o.windowAuthorityBlob !== monitored.window ||
      o.source !== E10.source || o.sourceTree !== E10.tree || o.digest !== monitored.digest ||
      o.imageBuildId !== monitored.image || o.launchTag !== monitored.launchTag ||
      o.providerEnforced !== false || o.sharedConsumersCanDebit !== true ||
      o.protectedCredits !== 190 || o.recoveryReserve !== 100 || o.preventiveMargin !== 202 ||
      !Number.isSafeInteger(o.expiresAtMs) || o.expiresAtMs <= now)) return false;
  if (o.providerEnforced === true && o.sharedConsumersCanDebit === false) return true;
  const w = o.controlledWindow;
  if (!w || w.automaticPurchasing !== false || w.organizationActive !== true ||
      w.startsAtMs > now || !Number.isSafeInteger(w.startsAtMs) ||
      o.expiresAtMs - w.startsAtMs > 900000 || w.readerActive !== false ||
      !Array.isArray(w.scenarios) || w.scenarios.length !== 8 ||
      !Number.isSafeInteger(w.availableCredits) || !Number.isSafeInteger(o.protectedCredits) ||
      !/^[0-9a-f]{64}$/.test(w.inventoryReadbackSha256 || '')) return false;
  if (exceptional && (!credits(w.availableCenticredits) || Math.floor(w.availableCenticredits/100)!==w.availableCredits)) return false;
  const expected = new Set([10199316,10196136,10221181,10198752,10198707,10196338,5843689,5837393]);
  let margin = exceptional ? 202 : 0;
  for (const s of w.scenarios) {
    if (!expected.delete(s.id) || s.running !== 0 || s.incomplete !== 0 ||
        !checksum(s.boundEvidenceSha256)) return false;
    if (exceptional && [10196136,10221181].includes(s.id)) {
      // Cover observed commitments. The authorizer explicitly accepts additional
      // shared consumption between observations; there is no certified maximum.
      if (s.active !== true || !credits(s.knownDebit) || s.maximumDebit !== undefined ||
          s.maximumDebitVerified === true) return false;
      margin += s.knownDebit;
      continue;
    }
    if (!credits(s.maximumDebit)) return false;
    if (s.id === 10199316) {
      if (s.active !== false || s.maximumDebit !== 0) return false;
    } else if ([10196136,10221181].includes(s.id) && s.active === false) {
      if (s.previousActive !== true || s.maximumDebit !== 0 || s.upstreamReplayVerified !== true ||
          !/^[0-9a-f]{64}$/.test(s.cursorReadbackSha256 || '') || s.restoreArmed !== true ||
          !/^[0-9a-f]{64}$/.test(s.restoreReadbackSha256 || '') ||
          !Number.isSafeInteger(s.pausedAtMs) || !Number.isSafeInteger(s.restoreByMs) ||
          s.pausedAtMs > now || s.restoreByMs < o.expiresAtMs || s.restoreByMs <= now ||
          s.restoreByMs - s.pausedAtMs > 900000) return false;
    } else if (s.active !== true || s.maximumDebitVerified !== true) return false;
    margin += s.maximumDebit;
  }
  return Number.isSafeInteger(margin) && w.availableCredits - margin >= o.protectedCredits;
}

export async function bindPaidReaderWindow({control,id,launchTag,serviceAccount,cloud,http,token,claimWindow,apply}){
  const fail='ENVIRONMENT_FAILURE:MAKE_SHARED_RESERVE_UNVERIFIED';
  demand(control?.state==='READY'&&control.source===E10.source&&control.readerScenarioId===10200465&&
    control.launchTag===launchTag&&typeof launchTag==='string'&&launchTag.length>0,fail);
  // The independent provider readback must be immutable and current. The
  // Firestore reservation below only controls this runtime's spending.
  const pin=control.providerAllocation;
  demand(/^gs:\/\/cxorbia-backend-dev_cloudbuild\/cxorbia-i3-paired-dev\/results\/[A-Za-z0-9_/-]+[.]json#[0-9]+$/.test(pin?.uri||'')&&
    /^[a-f0-9]{64}$/.test(pin?.sha256||''),fail);
  const raw=cloud('storage','cat',pin.uri);
  demand(sha(raw+'\n')===pin.sha256||sha(raw)===pin.sha256,fail);
  const observed=JSON.parse(raw),now=Date.now();
  demand(observed.organizationId===4090072&&observed.readerScenarioId===10200465&&observed.source===E10.source&&
    observed.launchTag===launchTag&&observed.readerActive===false&&observed.independentlyVerified===true&&verifiedAllocation(observed,now,control)&&
    observed.protectedCredits>=190&&observed.recoveryReserve>=100&&
    Number.isFinite(observed.observedAtMs)&&observed.observedAtMs<=now&&now-observed.observedAtMs<=600000&&
    Number.isFinite(observed.expiresAtMs)&&observed.expiresAtMs>now,fail);
  if (control.mode === monitored.mode) verifyRecoveryArm(control,observed,id,cloud,now);
  const url='https://firestore.googleapis.com/v1/projects/'+E10.project+'/databases/(default)/documents/cxorbiaProviderBudgets/dev_make_hr_reader';
  const get=async()=>{const r=await http(token,'GET',url);demand(r.ok&&r.payload?.updateTime&&r.payload.fields,fail);return r.payload;};
  const doc=await get(),f=doc.fields;
  const integer=v=>typeof v?.integerValue==='string'&&/^\d+$/.test(v.integerValue)?Number(v.integerValue):NaN;
  if(control.mode===monitored.mode)demand(!f.readerRecoveryClosed,'AUTH_FAILURE:READER_RECOVERY_ALREADY_CLOSED');
  const plans=f.grants?.arrayValue?.values||[];
  const actorId=cloud('iam','service-accounts','describe',serviceAccount.split('/').at(-1),'--format=value(uniqueId)');
  const purposes=['canonical-after','canonical-before','canonical-json','seal-json','seal-meta'];
  const bound=f.enabled?.booleanValue===true;
  demand(f.windowId?.stringValue===launchTag&&f.allocationReceiptSha256?.stringValue===pin.sha256&&
    f.source?.stringValue===E10.source&&f.tenantId?.stringValue===control.tenantId&&f.projectId?.stringValue===control.projectId&&
    /^[a-f0-9]{64}$/.test(f.bindingKey?.stringValue||'')&&f.purpose?.stringValue==='paired-dev-hr-probes'&&integer(f.spendingLimit)===90&&integer(f.recoveryReserve)===100&&
    integer(f.protectedAllocation)>=190&&integer(f.protectedAllocation)<=observed.protectedCredits&&integer(f.reserved)===0&&
    integer(f.expiresAt)>now&&integer(f.expiresAt)<=observed.expiresAtMs&&integer(f.maxCreditsPerCall)===3&&
    plans.length===5&&/^[0-9]+$/.test(actorId),fail);
  let maximum=0;
  const processes=plans.map(plan=>{
    const g=plan.mapValue?.fields||{},n=integer(g.maxCalls),tickets=g.tickets?.arrayValue?.values||[];
    demand(g.actor?.stringValue==='google:'+actorId&&g.runId?.stringValue===(bound?id:launchTag)&&
      n===6&&tickets.length===n&&new Set(tickets.map(t=>t.stringValue)).size===n&&tickets.every(t=>/^[a-f0-9]{64}$/.test(t.stringValue||'')),fail);
    maximum+=n*integer(f.maxCreditsPerCall);return g.process?.stringValue;
  }).sort();
  demand(JSON.stringify(processes)===JSON.stringify(purposes)&&maximum===90,fail);
  // Check the real registry before binding the grant or changing any release.
  // Only the relevant scope and period registry are requested from Firestore.
  const idSafe=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(v);
  demand(idSafe(control.tenantId)&&idSafe(control.projectId),fail);
  const tenant='https://firestore.googleapis.com/v1/projects/'+E10.project+'/databases/(default)/documents/tenants/'+control.tenantId;
  const readFields=async(path,mask)=>{
    const q=new URLSearchParams(mask.map(field=>['mask.fieldPaths',field]));
    const result=await http(token,'GET',tenant+'/'+path+'?'+q);
    demand(result.ok&&result.payload?.fields,fail);return result.payload.fields;
  };
  const sourceFields=['operationalSource','routeSource'].flatMap(name=>
    ['providerType','countryBindings','timeZone'].map(field=>name+'.'+field));
  const project=await readFields('projects/'+control.projectId,[...sourceFields,'hrReadWindow.timeZone','timeZone','timezone','countries','tenantId','projectId']);
  const source=(project.operationalSource||project.routeSource)?.mapValue?.fields;
  const bindings=source?.countryBindings?.arrayValue?.values||[];
  const countries=project.countries?.arrayValue?.values?.map(c=>c.stringValue);
  const codes=bindings.map(v=>v.mapValue?.fields?.countryCode?.stringValue);
  demand(project.tenantId?.stringValue===control.tenantId&&(!project.projectId||project.projectId.stringValue===control.projectId)&&
    source?.providerType?.stringValue==='excel_online'&&Array.isArray(countries)&&countries.length>0&&
    new Set(countries).size===countries.length&&countries.length===codes.length&&new Set(codes).size===codes.length&&codes.every(c=>countries.includes(c)),fail);
  const countryPeriods=[];
  for(const entry of bindings){
    const binding=entry.mapValue.fields,ref=binding.providerBindingId?.stringValue;
    demand(idSafe(ref),fail);
    const row=await readFields('integrationSettings/'+ref,['projectId','tenantId','countryCode','periodSheets','enabled']);
    demand(row.enabled?.booleanValue===true&&row.projectId?.stringValue===control.projectId&&
      row.tenantId?.stringValue===control.tenantId&&row.countryCode?.stringValue===binding.countryCode.stringValue,fail);
    countryPeriods.push(row.periodSheets?.arrayValue?.values?.map(v=>v.mapValue?.fields?.periodId?.stringValue));
  }
  const timeZone=project.hrReadWindow?.mapValue?.fields?.timeZone?.stringValue||source.timeZone?.stringValue||
    project.timeZone?.stringValue||project.timezone?.stringValue||'UTC';
  const min=coldReaderMinimum({projectId:control.projectId,timeZone,now:new Date(now),countryPeriods,probeCount:purposes.length});
  const window=selectHrPeriodWindow({projectId:control.projectId,timeZone,now:new Date(now),periodIds:[]});
  const registered=countryPeriods.every(periods=>
    (control.mode !== monitored.mode || monitoredSheetRegistry(control.projectId,timeZone,new Date(now),periods)) &&
    periods.filter(p=>p===window.previousPeriodId).length===1&&
    periods.filter(p=>p===window.currentPeriodId).length===1&&
    !periods.includes(window.nextPeriodId));
  demand(codes.length===2&&codes.includes('GT')&&codes.includes('HN')&&registered&&min.rangeCalls===4&&min.inventoryCalls===2&&min.firstProbeCalls*purposes.length*integer(f.maxCreditsPerCall)<=integer(f.spendingLimit)&&plans.every(plan=>{
    const g=plan.mapValue.fields;
    return integer(g.maxCalls)>=min.firstProbeCalls;
  }),'RELEASE_COMPOSITION_FAILURE:HR_STRICT_COLD_BUDGET');
  if(!apply)return;
  if(control.mode === monitored.mode){
    // No losing concurrent publisher may arm the budget. A consumed window
    // remains consumed even if its later compare-and-set or release fails.
    demand(!bound && typeof claimWindow === 'function','RELEASE_COMPOSITION_FAILURE:MONITORED_DEV_ALREADY_BOUND');
    claimWindow();
  }
  if(bound)return;
  for(const v of plans)v.mapValue.fields.runId={stringValue:id};
  const q=new URLSearchParams({'currentDocument.updateTime':doc.updateTime});
  for(const key of ['enabled','grants'])q.append('updateMask.fieldPaths',key);
  const claimed=await http(token,'PATCH',url+'?'+q,{fields:{enabled:{booleanValue:true},grants:{arrayValue:{values:plans}}}});
  demand(claimed.ok,fail);
  const readback=await get();
  demand(readback.fields.enabled?.booleanValue===true&&readback.fields.grants.arrayValue.values.length===5&&
    readback.fields.grants.arrayValue.values.every(v=>v.mapValue.fields.runId.stringValue===id),fail);
}

export async function pairedRules(mode, dependencies={}) {
  const e = dependencies.env || process.env;
  const readGit = dependencies.git || git;
  const http = dependencies.request || request;
  const id = e.CXORBIA_PAIRED_BUILD_ID;
  demand(['preflight','apply','verify','rollback'].includes(mode) &&
    e.PROJECT === E10.project && e.FOCAL_SOURCE === E10.source && e.FOCAL_TREE === E10.tree &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id || '') &&
    !e.GITHUB_ACTIONS && !e.GITHUB_RUN_ID, 'RELEASE_COMPOSITION_FAILURE:E10_NATIVE_SCOPE');
  const descriptor = JSON.parse(readGit('show','HEAD:CXORBIA_I3_CANONICAL_CANDIDATE_DESCRIPTOR_2026-09-24.json'));
  const pending = descriptor.pendingDevSuccessor;
  demand(pending?.sourceSha === E10.source && exactPendingRules(pending, p=>readGit('rev-parse','HEAD:'+p).trim(), args=>readGit(...args)),
    'RELEASE_COMPOSITION_FAILURE:E10_DESCRIPTOR');
  const cloud = dependencies.cloud || ((...args) => execFileSync('gcloud',[...args,'--project='+E10.project,'--quiet'],
    {encoding:'utf8',timeout:45000,maxBuffer:8*1024*1024}).trim());
  const build = JSON.parse(cloud('builds','describe',id,'--region=global','--format=json'));
  const sub = build.substitutions;
  demand(build.id === id && build.status==='WORKING' && build.projectId===E10.project &&
    sub?._CXORBIA_SCOPE==='I3_PAIRED_DEV' && sub._CXORBIA_SOURCE_SHA===E10.source &&
    sub._CXORBIA_SOURCE_TREE===E10.tree && sub._CXORBIA_CONTROL_SHA===readGit('rev-parse','HEAD').trim() &&
    sub._CXORBIA_PREDECESSOR_BLOB===descriptor.postDeployRunSeal.receiptBlob,
    'RELEASE_COMPOSITION_FAILURE:E10_NATIVE_IDENTITY');
  const token = cloud('auth','print-access-token');
  if(mode==='preflight' || mode==='apply'){
    const permissions=['firebaserules.rulesets.get','firebaserules.rulesets.create','firebaserules.releases.get',
      'firebaserules.releases.list','firebaserules.releases.update','run.services.get','run.services.update',
      'run.revisions.get','firebasehosting.releases.create','firebasehosting.versions.get'];
    const iam=await http(token,'POST','https://cloudresourcemanager.googleapis.com/v1/projects/'+E10.project+':testIamPermissions',{permissions});
    demand(iam.ok && permissions.every(p=>iam.payload.permissions?.includes(p)),'AUTH_FAILURE:E10_NATIVE_PUBLISH_OR_ROLLBACK_PERMISSION');
  }
  const api = async (method, name, body) => {
    const response = await http(token,method,'https://firebaserules.googleapis.com/v1/'+name,body);
    if (!response.ok) fail('E10_RULES_API',response);
    return response.payload;
  };
  const state = async () => {
    const release = await api('GET',E10.release);
    demand(/^projects\/cxorbia-backend-dev\/rulesets\/[a-f0-9-]{36}$/.test(release.rulesetName),'E10_FOREIGN_RULESET');
    const rules = await api('GET',release.rulesetName);
    demand(rules.source?.files?.length===1 && rules.source.files[0].name==='firestore.rules','E10_RULESET_FILE');
    const inventory = await api('GET','projects/'+E10.project+'/releases?pageSize=100');
    const storage = inventory.releases.filter(r=>r.name.startsWith('projects/'+E10.project+'/releases/firebase.storage'));
    demand(!inventory.nextPageToken && storage.length===1 && storage[0].rulesetName===E10.storage,'E10_STORAGE_DRIFT');
    return {rulesetName:release.rulesetName,sourceSha256:sha(rules.source.files[0].content)};
  };
  const before = {rulesetName:E10.prior,sourceSha256:E10.priorHash};
  const found = await state();
  const prefix='gs://cxorbia-backend-dev_cloudbuild/cxorbia-i3-paired-dev/results/';
  const record = (name,data,global=false) => {
    const path=e.FOCAL_OUT+'/'+name+'.json';
    const uri=prefix+(global?'e10-rules-ad1a88d898ba0374a3a177fc23f0c69ffce506e3':id)+'/'+name+'.json';
    fs.writeFileSync(path,JSON.stringify(data,null,2)+'\n',{mode:0o600});
    cloud('storage','cp','--if-generation-match=0',path,uri);
    demand(cloud('storage','cat',uri)===fs.readFileSync(path,'utf8').trim(),'PERSISTENCE_FAILURE:E10_RULES_JOURNAL');
  };
  const patch = async (rulesetName) => {
    const result=await api('PATCH',E10.release,{release:{name:E10.release,rulesetName},updateMask:'rulesetName'});
    demand(result.rulesetName===rulesetName,'RELEASE_COMPOSITION_FAILURE:E10_RELEASE_ACK');
  };
  if(mode==='preflight' || mode==='apply') {
    demand(found.rulesetName===before.rulesetName && found.sourceSha256===before.sourceSha256,'E10_PREDECESSOR_DRIFT');
    // Changing the account balance cannot clear an audited shared-pool HOLD.
    // Admission requires a separately verified provider allocation and native
    // spend window. Keep the exact authority pinned across the entire run.
    const costControl=pending.makeEconomicControl;
    demand(costControl?.state==='READY','ENVIRONMENT_FAILURE:MAKE_SHARED_RESERVE_UNVERIFIED');
    if (descriptor.currentReaderRecoveryAuthorization) {
      demand(costControl.mode === monitored.mode, 'RELEASE_COMPOSITION_FAILURE:MONITORED_DEV_MODE_REQUIRED');
    }
    if (costControl.mode === monitored.mode) {
      const grant = E10.authorityPath;
      const recoveryHead=costControl.recoveryArm?.controlHead;
      demand(typeof recoveryHead==='string' && /^[0-9a-f]{40}$/.test(recoveryHead),'AUTH_FAILURE:RECOVERY_CODE_IDENTITY');
      readGit('merge-base','--is-ancestor',recoveryHead,'HEAD');
      const allowedControlDocs=new Set(['CXORBIA_RECOVERY_EXECUTION_CURRENT.json',
        'CXORBIA_I3_CANONICAL_CANDIDATE_DESCRIPTOR_2026-09-24.json',descriptor.moduleTruthPath,descriptor.findingsLedgerPath,
        'docs/checkpoints/CXORBIA_I3_GOOGLE_HANDOFF_20261125.json','docs/checkpoints/CXORBIA_I3_E10_MAKE_ADMISSION.json']);
      const changed=readGit('diff','--name-only',recoveryHead,'HEAD').trim();
      demand(!changed||changed.split('\n').every(file=>allowedControlDocs.has(file)),'AUTH_FAILURE:RECOVERY_OWNER_DRIFT');
      const window = 'docs/checkpoints/CXORBIA_I3_MONITORED_WINDOW_149B_AUTHORITY_AND_INTERRUPTION_20261127.json';
      demand(descriptor.currentReaderRecoveryAuthorization?.path === grant &&
        readGit('rev-parse','HEAD:'+grant).trim() === monitored.grant &&
        readGit('rev-parse','HEAD:'+window).trim() === monitored.window &&
        pending.pairedCloudBuild?.imageBuild?.id === monitored.image &&
        pending.pairedCloudBuild.imageBuild.digest === monitored.digest &&
        pending.pairedCloudBuild.launchTag === monitored.launchTag, 'RELEASE_COMPOSITION_FAILURE:MONITORED_DEV_AUTHORITY');
    }
    const admission=pending.makeAdmission;
    demand(admission?.path==='docs/checkpoints/CXORBIA_I3_E10_MAKE_ADMISSION.json' &&
      admission.gitBlob===readGit('rev-parse','HEAD:'+admission.path).trim() &&
      validateMakeAdmission(JSON.parse(readGit('show','HEAD:'+admission.path))), 'ENVIRONMENT_FAILURE:E10_MAKE_ADMISSION');
    const predecessor = descriptor.currentMaterialization;
    demand(predecessor.sourceSha===E10.predecessor && predecessor.runtimeRevision==='cxorbia-live-hr-dev-00395-lnc' &&
      predecessor.hostingVersion==='sites/cxorbia-backend-dev/versions/e9a216661b686246','E10_PREDECESSOR_PAIR');
    await (dependencies.bindPaidReaderWindow||bindPaidReaderWindow)({control:costControl,id,
      launchTag:pending.pairedCloudBuild?.launchTag,serviceAccount:build.serviceAccount,cloud,http,token,claimWindow:()=>record('monitored-window-claim',{
        runId:id,authorityBlob:monitored.grant,source:E10.source,digest:monitored.digest,recoveryBuildId:costControl.recoveryArm.buildId
      },true),apply:mode==='apply'});
    if(mode==='preflight') return;
    const source=fs.readFileSync(e.SOURCE_DIR+'/firestore.rules','utf8');
    demand(sha(source)===E10.targetHash,'E10_PRODUCT_RULES_HASH');
    record('intent',{runId:id,sourceSha:E10.source,authorityBlob:E10.authorityBlob,before},true);
    const created=await api('POST','projects/'+E10.project+'/rulesets',{source:{files:[{name:'firestore.rules',content:source}]}});
    demand(/^projects\/cxorbia-backend-dev\/rulesets\/[a-f0-9-]{36}$/.test(created.name) && created.name!==E10.prior,'E10_CREATED_RULESET');
    record('e10-rules-created',{runId:id,createdRulesetName:created.name,before});
    const current=await state();
    demand(current.rulesetName===before.rulesetName&&current.sourceSha256===before.sourceSha256,'E10_CONCURRENT_RELEASE');
    await patch(created.name);
    const applied=await state();
    demand(applied.rulesetName===created.name && applied.sourceSha256===E10.targetHash,'E10_AFTER_DRIFT');
    return;
  }
  const saved=JSON.parse(cloud('storage','cat',prefix+id+'/e10-rules-created.json'));
  demand(saved.runId===id && saved.before?.rulesetName===E10.prior,'E10_CREATED_IDENTITY');
  if(mode==='rollback' && found.rulesetName===before.rulesetName && found.sourceSha256===before.sourceSha256) return;
  demand(found.rulesetName===saved.createdRulesetName && found.sourceSha256===E10.targetHash,'E10_FOREIGN_TRANSITION');
  if(mode==='rollback'){
    // The importer creates a protected marker in the same transaction as its
    // records. Never weaken rules after possible exposure or a nonempty read.
    const expected='cxorbia-i3-paired-dev/results/'+id+'/runtime-transition-intent.json';
    const journal=await http(token,'GET','https://storage.googleapis.com/storage/v1/b/cxorbia-backend-dev_cloudbuild/o?'+
      new URLSearchParams({prefix:expected,fields:'items(name),nextPageToken'}));
    demand(journal.ok&&!journal.payload.nextPageToken&&!(journal.payload.items||[]).some(item=>item.name===expected),
      'E10_ROLLBACK_RUNTIME_EXPOSURE');
    const query=await http(token,'POST','https://firestore.googleapis.com/v1/projects/'+E10.project+
      '/databases/(default)/documents:runQuery',{structuredQuery:{from:[{collectionId:'hrImportRuns',allDescendants:true}],
      select:{fields:[{fieldPath:'__name__'}]},limit:1}});
    demand(query.ok&&Array.isArray(query.payload)&&query.payload.length>0&&query.payload.every(r=>!r.document&&r.readTime),
      'E10_ROLLBACK_IMPORT_RECORDS_OR_UNKNOWN');
    const marketing=await http(token,'POST','https://firestore.googleapis.com/v1/projects/'+E10.project+
      '/databases/(default)/documents:runQuery',{structuredQuery:{from:[{collectionId:'resources',allDescendants:true}],
      where:{fieldFilter:{field:{fieldPath:'resourceType'},op:'EQUAL',value:{stringValue:'marketing_content'}}},
      select:{fields:[{fieldPath:'__name__'}]},limit:1}});
    demand(marketing.ok && Array.isArray(marketing.payload) && marketing.payload.length>0 &&
      marketing.payload.every(row=>!row.document && row.readTime),'E10_ROLLBACK_MARKETING_RECORDS_OR_UNKNOWN');
    await patch(E10.prior);
    const restored=await state();
    demand(restored.rulesetName===before.rulesetName && restored.sourceSha256===before.sourceSha256,'E10_ROLLBACK_READBACK');
    record('e10-rules-rollback',{runId:id,from:found,restored,rollbackTransitions:1});
    return;
  }
  record('e10-rules-readback',{runId:id,authorityBlob:E10.authorityBlob,project:E10.project,release:E10.release,
    sourceSha:E10.source,sourceTree:E10.tree,before,after:found,storageBefore:E10.storage,storageAfter:E10.storage,
    createdRulesetName:saved.createdRulesetName,releaseTransitions:1,rollbackTransitions:0,readbackVerified:true,production:false});
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  if(process.argv[2]==='--i3-paired') await pairedRules(process.argv[3]);
  else await historicalDeploy();
}
