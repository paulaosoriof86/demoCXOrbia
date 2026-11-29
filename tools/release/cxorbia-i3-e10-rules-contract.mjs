import {createHash} from 'node:crypto';
import {selectHrPeriodWindow} from '../../backend/runtime/cxorbia-excel-operational-snapshot-v1.mjs';

// A lower bound only. Discovery of additional worksheets and later cold
// instances can increase the number of paid calls. Never authorize from this
// calculation alone. The run-bound Firestore grant remains authoritative.
export function coldReaderMinimum({projectId,timeZone,now,countryPeriods,probeCount}) {
  if (!countryPeriods.length || !Number.isSafeInteger(probeCount) || probeCount < 1)
    throw Error('MAPPING_FAILURE:HR_READER_WINDOW_PLAN');
  const window = selectHrPeriodWindow({projectId,timeZone,now,periodIds:[]});
  const months = [window.previousPeriodId,window.currentPeriodId,window.nextPeriodId];
  let rangeCalls = 0, inventoryCalls = 0;
  for (const periods of countryPeriods) {
    if (!Array.isArray(periods) || periods.length === 0 || periods.some(p=>typeof p !== 'string' || !p.startsWith(projectId+'-')))
      throw Error('MAPPING_FAILURE:HR_READER_WINDOW_REGISTRY');
    rangeCalls += periods.filter(p=>months.includes(p)).length;
    if (months.some(p=>!periods.includes(p))) inventoryCalls++;
  }
  return {rangeCalls,inventoryCalls,firstProbeCalls:rangeCalls+inventoryCalls,
    minimumCalls:probeCount*rangeCalls+inventoryCalls};
}

// Historical sheets remain available on explicit requests. The five publication
// probes only read the rolling window. Reject duplicates and future registrations.
export function monitoredSheetRegistry(projectId, timeZone, now, periods) {
  const window = selectHrPeriodWindow({projectId, timeZone, now, periodIds:periods});
  return window.catalogPeriodIds.length === periods.length &&
    window.catalogPeriodIds.every(period => period <= window.currentPeriodId) &&
    window.periodIds.length === 2 && window.periodIds[0] === window.previousPeriodId &&
    window.periodIds[1] === window.currentPeriodId;
}

export const E10 = Object.freeze({
  project: 'cxorbia-backend-dev',
  release: 'projects/cxorbia-backend-dev/releases/cloud.firestore',
  source: '50dbfaefe8fb9cda70bb763902cbeaa2409a1e12',
  tree: 'ff0ae2090ffe394f17c43e91c48da5d56cb2cab1',
  predecessor: '72874c08560addf5d0bc4a23573d65ce86481c95',
  prior: 'projects/cxorbia-backend-dev/rulesets/25cb3df2-fa16-4804-9124-38d0a8fac057',
  priorHash: '0708af825d2baaad974285acd8d72df0a7861105e453da26199f08fd5a985d3e',
  targetHash: 'f7443d8adb0c54a26f2b82ac6a2d84a3c99a667bd66a8fad694e9677c6bf004b',
  rulesBlob: 'e4c8b6aea4a8d552205fcda8ff6f7d477921ccd6',
  storage: 'projects/cxorbia-backend-dev/rulesets/30db5c2c-07fe-4d6c-8be3-7de55a9f4457',
  authorityPath: 'docs/checkpoints/CXORBIA_I3_D07_PAIRED_DEV_AUTHORITY_20261129.json',
  authorityBlob: 'eb30ff45cbd652503cb9cb0984c0c90a7effa573',
  launchTag: 'cxorbia-e10-pair-50dbfaefe8fb-6044752b-a1',
  image: '39312bf0-18a7-48cc-8f86-b634ca09a89c',
  digest: 'sha256:6044752be1a49d06cefb45d4511f76b6c84f1a3ccccc800cccf8ae9abde44b62',
});

// This accumulated artifact is authorized only for isolated execution. A full
// paired request or seal must not fall through the historical zero-rules path.
const isolatedOnlySources = new Set([
  '46a993ac054cbb3f05424a2d0b737590cdc639af',
  '17d5a65a942f585c580a792d45201f0c2cb61977',
  '7f78a8fac2ea366860cf41211f8ebc894f7837e6',
]);

export function exactPendingRules(pending, gitBlob, gitRead) {
  if (isolatedOnlySources.has(pending.sourceSha)) return false;
  if (pending.sourceSha === '5d681a6e3012d8651c39513a3fb2cc867ba2cd08') return false;
  if (pending.sourceSha !== E10.source)
    return pending.rulesDeploys === 0 && pending.rulesAuthority === undefined;
  return pending.pairedCloudBuild?.imageBuild?.id === E10.image && pending.pairedCloudBuild.imageBuild.digest === E10.digest &&
    pending.pairedCloudBuild.launchTag === E10.launchTag && pending.sourceTree === E10.tree && pending.predecessorProductSourceSha === E10.predecessor &&
    pending.scope === 'RUNTIME_AND_HOSTING' && pending.rulesDeploys === 1 &&
    pending.storageRulesDeploys === 0 && pending.rulesAuthority?.path === E10.authorityPath &&
    pending.rulesAuthority.gitBlob === E10.authorityBlob && gitBlob(E10.authorityPath) === E10.authorityBlob &&
    gitRead(['rev-parse', E10.source + ':firestore.rules']).trim() === E10.rulesBlob &&
    createHash('sha256').update(gitRead(['show', E10.source + ':firestore.rules'])).digest('hex') === E10.targetHash;
}

export function validateRulesSeal(result, runId) {
  const historical = ['7f78a8fac2ea366860cf41211f8ebc894f7837e6','5d681a6e3012d8651c39513a3fb2cc867ba2cd08'].includes(result.sourceSha);
  if (isolatedOnlySources.has(result.sourceSha) && !historical) return false;
  if (result.sourceSha === E10.source && result.runtimeDigest !== E10.digest) return false;
  const proof = result.firestoreRulesTransition;
  const rulesTree = result.sourceSha === E10.source ? E10.tree :
    result.sourceSha === '7f78a8fac2ea366860cf41211f8ebc894f7837e6' ? '4baae7ae495d5baf9b059879ea6e5dce8e16a470' :
    result.sourceSha === '5d681a6e3012d8651c39513a3fb2cc867ba2cd08' ? '86adc4486fca8bda3a9f997f756142f8379912ef' : null;
  if (!rulesTree)
    return result.firestoreRulesDeploys === 0 && !proof;
  if (!proof || result.sourceTree !== rulesTree || result.firestoreRulesDeploys !== 1 ||
      result.storageRulesDeploys !== 0 || result.executionProvider !== 'GOOGLE_CLOUD_BUILD' ||
      typeof runId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId)) return false;
  const newName = proof.after?.rulesetName || '';
  return proof.runId === runId && proof.project === E10.project && proof.release === E10.release &&
    proof.authorityBlob === (historical ? 'ad1a88d898ba0374a3a177fc23f0c69ffce506e3' : E10.authorityBlob) && proof.sourceSha === result.sourceSha && proof.sourceTree === rulesTree &&
    proof.before?.rulesetName === E10.prior && proof.before.sourceSha256 === E10.priorHash &&
    newName !== E10.prior && /^projects\/cxorbia-backend-dev\/rulesets\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(newName) &&
    proof.after.sourceSha256 === (historical ? '751b1074d76704a972926dcf6df8593c30ac19c5baf7a2d87d71f8b6bb52b22d' : E10.targetHash) && result.firestoreRuleset === newName &&
    proof.storageBefore === E10.storage && proof.storageAfter === E10.storage &&
    proof.createdRulesetName === newName && proof.releaseTransitions === 1 && proof.rollbackTransitions === 0 &&
    proof.readbackVerified === true && proof.production === false;
}

export function validateMakeAdmission(observation, now = Date.now()) {
  const observed = Date.parse(observation?.observedAt);
  const cents = observation?.unusedCenticredits;
  return observation?.organizationId === 4090072 && observation.automaticPurchasing === false &&
    typeof cents === 'string' && /^[0-9]+$/.test(cents) && BigInt(cents) >= 19000n &&
    Number.isFinite(observed) && now >= observed && now - observed <= 10 * 60_000 &&
    observation.sourceSha === E10.source && observation.sourceTree === E10.tree &&
    observation.hrReadAllowance === 90 && observation.restorationReserve === 100 &&
    observation.concurrentWriter === false && observation.f3Debit === 0;
}

const sortedJson = value => Array.isArray(value) ? value.map(sortedJson) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,sortedJson(value[k])])) : value;

export function recoveryBuildSpecDigest(native) {
  // Hash the full granted execution definition, excluding only provider outputs.
  const definition = Object.fromEntries(Object.keys(native).sort().filter(key =>
    !['id','name','projectId','status','statusDetail','createTime','startTime','finishTime','results',
      'timing','logUrl','warnings','failureInfo','sourceProvenance'].includes(key)).map(key=>[key,native[key]]));
  if (Array.isArray(definition.steps)) definition.steps = definition.steps.map(step =>
    Object.fromEntries(Object.entries(step).filter(([key])=>!['timing','pullTiming','status','exitCode'].includes(key))));
  return createHash('sha256').update(JSON.stringify(sortedJson(definition))).digest('hex');
}
