import crypto from 'node:crypto';
import {resolveCountryHrPeriodBinding,discoverExcelMonthlyWorksheets} from './cxorbia-country-hr-binding-v1.mjs';
import {parseTab,buildPeriods,buildShoppers} from '../../tools/hr-source/tya-build-live-hr-source-safe-r20.mjs';
import {summarizeCanonicalPeriods,validateCanonicalHistory} from '../../tools/hr-source/tya-canonical-visit-state-r20.mjs';
// I3 F2: read-only original Excel HR, scoped by durable Firestore project/country/period.
const str=x=>String(x??'').trim();
const norm=x=>str(x).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\s+/g,' ');
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const fail=code=>{throw Error('MAPPING_FAILURE:F2_'+code)};
const getCountry=x=>str(x.country||x.pais).toUpperCase();
const getPeriod=(x,p)=>str(x.periodId||x.measurementPeriodId||(x.periodKey?p+'-'+x.periodKey:''));
const fields=(v,names)=>names.map(k=>norm(v[k]??v.hrManaged?.[k]));
const groups=[['cinemaId','quincena','escenario'],['sucursal','quincena','escenario'],['sucursal','quincena','escenario','tipoCombo']];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const validScope=s=>s&&/^[a-z0-9_-]+$/i.test(str(s.tenantId))&&/^[a-z0-9_-]+$/i.test(str(s.projectId));
const validPeriod=(p,v)=>str(v).startsWith(p+'-')&&/^20\d{2}-(0[1-9]|1[0-2])$/.test(str(v).slice(p.length+1));
const stamp=s=>{
 const t=s?.updateTime;
 if(!Number.isSafeInteger(t?.seconds)||!Number.isInteger(t?.nanoseconds)||t.nanoseconds<0||t.nanoseconds>=1e9)fail('VERSION_UNVERIFIABLE');
 return {seconds:t.seconds,nanoseconds:t.nanoseconds};
};
function matchDurable(source,scope,previous,{sourceSiblings=1}={}){
 // Original row identity is a stronger join than financial state, and must
 // preserve ALL historical documents that refer to the same HR row.
 const pool=previous.filter(v=>getCountry(v)===scope.countryCode&&getPeriod(v,scope.projectId)===scope.periodId);
 // F2: physical Excel row, scenario and combo can change. In a single country,
 // project and month, cinema ID + execution cut establish the stable visit.
 // Historical duplicate documents are aliases, not extra assignments.
 const stableKeys=['cinemaId','quincena'],stable=fields(source,stableKeys);
 const stableMatches=stable.every(Boolean)?pool.filter(v=>same(fields(v,stableKeys),stable)):[];
 // Two independently listed rows in THIS month are two separate visits,
 // even if cinema and execution cut agree. They must not share a durable ID.
 // Exact scoped source coordinates are the only automatic join in this case.
 if(sourceSiblings>1){
   const precise=pool.filter(v=>str(v.hrRowId)===str(source.hrRowId)&&
     str(v.sourceTab)===str(source.sourceTab)&&str(v.sourceRow)===str(source.sourceRow)
     &&fields(v,['cinemaId','sucursal','quincena']).every((x,i)=>
       x===fields(source,['cinemaId','sucursal','quincena'])[i]));
   if(!precise.length)return null;
   const sameId=precise.filter(v=>str(v.id)===str(source.id));
   const canonical=precise.filter(v=>/^hr_20\\d{2}-(0[1-9]|1[0-2])_(gt|hn)_/i.test(str(v.id)));
   const chosen=sameId.length===1?sameId[0]:canonical.length===1?canonical[0]:
     precise.length===1?precise[0]:null;
   if(!chosen)return null; // ambiguous old references stay durable, no write/merge
   return {primary:chosen,cohort:precise};
 }
 if(stableMatches.length){
   const branch=fields(source,['sucursal'])[0];
   if(branch&&stableMatches.some(v=>fields(v,['sucursal'])[0]&&fields(v,['sucursal'])[0]!==branch))
     fail('STABLE_SITE_BRANCH_CONTRADICTION');
   const owners=stableMatches.filter(v=>str(v.periodId)===scope.periodId);
   const canonical=owners.filter(v=>/^hr_20\d{2}-(0[1-9]|1[0-2])_(gt|hn)_/i.test(str(v.id)));
   if(canonical.length>1)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   const exact=owners.filter(v=>str(v.id)===str(source.id));
   if(exact.length>1)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   const chosen=canonical.length===1?canonical[0]:exact.length===1?exact[0]:
     owners.length===1?owners[0]:null;
   if(!chosen)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   const sameCoordinate=pool.filter(v=>str(v.hrRowId)===str(source.hrRowId)&&
     str(v.sourceTab)===str(source.sourceTab)&&str(v.sourceRow)===str(source.sourceRow));
   // Preserve strictly coordinate-linked historical aliases that have NO
   // competing cinema or branch identity; do not absorb an unrelated row.
   const neutralAliases=sameCoordinate.filter(v=>str(v.id)!==str(chosen.id)&&
     fields(v,['cinemaId','sucursal']).every(x=>!x));
   const cohort=[...new Map([...stableMatches,...neutralAliases].map(v=>[str(v.id),v])).values()];
   return {primary:chosen,cohort};
 }
 const coord=v=>str(v.sourceTab)+'|'+str(v.sourceRow);
 const hrRow=str(source.hrRowId);
 const matchesHrRow=v=>hrRow&&str(v.hrRowId)===hrRow&&
    str(v.sourceTab)===str(source.sourceTab)&&str(v.sourceRow)===str(source.sourceRow);
 const rowFamily=pool.filter(matchesHrRow);
 // Reject a source-row collision: when both original cinema and branch are
 // known but DIFFER, it is not the same visit despite its physical row.
 const foreign=rowFamily.filter(v=>{
   const a=fields(source,['cinemaId','sucursal']),b=fields(v,['cinemaId','sucursal']);
   return a.every(Boolean)&&b.every(Boolean)&&a[0]!==b[0]&&a[1]!==b[1];
 });
 if(foreign.length){
   // A worksheet row can move. Never reuse a mismatched historical coordinate.
   // Require three independent business-key joins to one durable owner.
   const strong=groups.map(keys=>pool.filter(row=>{
     const sourceKeys=fields(source,keys);
     return sourceKeys.every(Boolean)&&same(sourceKeys,fields(row,keys));
   }));
   // Duplicate historical documents may refer to the SAME visit. Require
   // the exact same document cohort across all business-key groups rather than
   // falsely treating the duplicates as separate visits.
   const ids=rows=>rows.map(v=>str(v.id)).sort();
   const cohort=strong[0];
   if(!cohort.length||!strong.every(rows=>rows.length&&same(ids(rows),ids(cohort))))
      fail('EXACT_HR_ROW_CONTRADICTORY_BUSINESS_IDENTITY');
   const candidates=cohort.filter(v=>str(v.periodId)===scope.periodId);
   const exact=candidates.filter(v=>str(v.id)===str(source.id));
   if(exact.length>1)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   let selected=exact[0]||null;
   if(!selected){
     const canonical=candidates.filter(v=>/^hr_20\d{2}-(0[1-9]|1[0-2])_(gt|hn)_/i.test(str(v.id)));
     if(canonical.length===1)selected=canonical[0];
     else if(canonical.length===0&&candidates.length===1)selected=candidates[0];
   }
   if(!selected)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   return {primary:selected,cohort};
 }
 if(rowFamily.length){
   const exact=pool.filter(v=>str(v.id)===str(source.id));
   if(exact.length>1||exact.length===1&&!matchesHrRow(exact[0]))
     fail('SOURCE_VISIT_ID_COORDINATE_CONFLICT');
   const candidates=rowFamily.filter(v=>str(v.periodId)===scope.periodId);
   let chosen=exact[0]||null;
   if(!chosen){
     const hrKeys=candidates.filter(v=>/^hr_20\d{2}-(0[1-9]|1[0-2])_(gt|hn)_/i.test(str(v.id)));
     if(hrKeys.length===1)chosen=hrKeys[0];
     else if(candidates.length===1)chosen=candidates[0];
   }
   if(!chosen||str(chosen.periodId)!==scope.periodId)
     fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
   if(rowFamily.some(v=>!matchesHrRow(v)))fail('HR_ROW_COHORT_DRIFT');
   return {primary:chosen,cohort:rowFamily};
 }
 // Only for a reordered source worksheet: all three business identities
 // must independently resolve to the SAME one durable identity.
 const hits=groups.map(keys=>pool.filter(row=>{
   const first=fields(source,keys);return first.every(Boolean)&&same(first,fields(row,keys));
 }));
 if(hits.every(x=>x.length===0))return null;
 // Original row moved or its old tab reference differs. Historical aliases
 // may legitimately produce several *documents* for one business visit.
 // Every independent key set must identify exactly the same cohort.
 const ids=rows=>rows.map(v=>str(v.id)).sort();
 const cohort=hits[0];
 if(!cohort.length||!hits.every(rows=>rows.length&&same(ids(rows),ids(cohort))))
   fail('DURABLE_VISIT_AMBIGUOUS');
 const candidates=cohort.filter(v=>str(v.periodId)===scope.periodId);
 const exact=candidates.filter(v=>str(v.id)===str(source.id));
 if(exact.length>1)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
 let selected=exact[0]||null;
 if(!selected){
   const canonical=candidates.filter(v=>/^hr_20\d{2}-(0[1-9]|1[0-2])_(gt|hn)_/i.test(str(v.id)));
   if(canonical.length===1)selected=canonical[0];
   else if(canonical.length===0&&candidates.length===1)selected=candidates[0];
 }
 if(!selected)fail('CANONICAL_DURABLE_OWNER_NOT_PROVEN');
 return {primary:selected,cohort};
}
function newVisitId(source,scope){
 // A visit belongs to its OWN configured month/worksheet/row. Neither cinema
 // nor scenario/film is a cross-period invariant; multiple visits at the same
 // cinema and cut are distinct when the source has distinct rows.
 const sourceTab=str(source.sourceTab),sourceRow=Number(source.sourceRow);
 if(!sourceTab||!Number.isSafeInteger(sourceRow)||sourceRow<1)fail('NEW_VISIT_IDENTITY_MISSING');
 return 'hr_excel_'+sha([scope.tenantId,scope.projectId,scope.periodId,scope.countryCode,sourceTab,sourceRow].join('|')).slice(0,28);
}
const headerFields=rows=>{
 const n=x=>norm(x).replace(/[^a-z0-9 ]/g,'').trim();
 for(const r of rows.slice(0,14)){
  const cells=r.map(n),shopper=cells.indexOf('shopper asignado');
  if(shopper>=0)return {shopper,phone:cells.findIndex(x=>['telefono','whatsapp'].includes(x)),
    email:cells.findIndex(x=>['mail','correo','email'].includes(x))};
 }
 return null;
};
export function selectHrPeriodWindow({projectId,periodIds,timeZone='UTC',requestedPeriodId,now=new Date()}={}){
 if(!str(projectId)||!Array.isArray(periodIds)||periodIds.some(p=>!validPeriod(projectId,p)))fail('PERIOD_SELECTION');
 const date=now instanceof Date?now:new Date(now);if(!Number.isFinite(date.getTime()))fail('PERIOD_CLOCK');
 let parts;try{parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit'}).formatToParts(date);}catch{fail('PERIOD_TIMEZONE');}
 const year=Number(parts.find(p=>p.type==='year').value),month=Number(parts.find(p=>p.type==='month').value);
 const key=offset=>new Date(Date.UTC(year,month-1+offset,1)).toISOString().slice(0,7);
 const routine=[-1,0,1].map(n=>projectId+'-'+key(n)),catalog=[...new Set(periodIds)].sort();
 if(requestedPeriodId&&(!validPeriod(projectId,requestedPeriodId)||!catalog.includes(requestedPeriodId)))fail('REQUESTED_PERIOD_NOT_REGISTERED');
 const historical=Boolean(requestedPeriodId&&!routine.includes(requestedPeriodId));
 return {schemaVersion:'cxorbia.hr-read-scope.v1',mode:historical?'explicit_period':'rolling_window',timeZone,referenceMonth:key(0),
  previousPeriodId:routine[0],currentPeriodId:routine[1],nextPeriodId:routine[2],nextPeriodAvailable:catalog.includes(routine[2]),
  periodIds:historical?[requestedPeriodId]:routine.filter(p=>catalog.includes(p)),
  ...(historical?{requestedPeriodId}:{}),catalogPeriodIds:catalog};
}

export async function resolveExcelOriginalProjectPlan({db,scope,now=new Date(),readInventory,inventoryCache,discoveryContexts,localOnly=false}={}){
 if(!db?.doc||!validScope(scope))fail('INVALID_SCOPE');
 // HTTP route flags do not change the identity of an operational source.
 const requestedPeriodId=str(scope.hrPeriodId||'');
 scope={tenantId:scope.tenantId,projectId:scope.projectId,...(requestedPeriodId?{hrPeriodId:requestedPeriodId}:{})};
 // Reuse document snapshots only within this plan. The independent plan
 // resolution after the provider read obtains new snapshots and detects drift.
 const sourceDb=db,planReads=new Map();
 db={doc(documentPath){return {get(){
  if(!planReads.has(documentPath))planReads.set(documentPath,sourceDb.doc(documentPath).get());
  return planReads.get(documentPath);
 }}}};
 const project=await db.doc('tenants/'+scope.tenantId+'/projects/'+scope.projectId).get();
 const raw=project.exists?project.data():null;
 if(!raw||raw.tenantId!==scope.tenantId||(raw.projectId&&raw.projectId!==scope.projectId))fail('PROJECT_SCOPE');
 const source=raw.operationalSource||raw.routeSource||{};
 if(source.mode!=='external'||source.providerType!=='excel_online'||source.readPolicy!=='external_live'||
   !['external_read_only','bidirectional_gated'].includes(source.writePolicy)||!Array.isArray(source.countryBindings))fail('SOURCE_POLICY');
 const timeZone=raw.hrReadWindow?.timeZone||source.timeZone||raw.timeZone||raw.timezone||'UTC';
 const reference=selectHrPeriodWindow({projectId:scope.projectId,periodIds:[],timeZone,now});
 if(requestedPeriodId&&!validPeriod(scope.projectId,requestedPeriodId))fail('PERIOD_SELECTION');
 const routine=[reference.previousPeriodId,reference.currentPeriodId,reference.nextPeriodId];
 const wanted=[...routine,...(requestedPeriodId?[requestedPeriodId]:[])];
 const localAnchors=[];
 const countries=[...(raw.countries||[])].sort(),jobs=[],settings=[],configured=[],discoveries={};
 if(!countries.length||new Set(countries).size!==countries.length||countries.length!==source.countryBindings.length)fail('COUNTRY_SCOPE');
 for(const countryCode of countries){
  const found=source.countryBindings.filter(c=>c.countryCode===countryCode);
  if(found.length!==1||!/^[A-Z]{2}$/.test(countryCode))fail('COUNTRY_BINDING');
  const s=await db.doc('tenants/'+scope.tenantId+'/integrationSettings/'+found[0].providerBindingId).get();
  const row=s.exists?s.data():{};
  if(row.tenantId!==scope.tenantId||row.projectId!==scope.projectId||row.countryCode!==countryCode||
     row.providerType!=='excel_online'||row.enabled!==true||row.hrWritesEnabled!==(source.writePolicy==='bidirectional_gated')||
     row.readPolicy!=='external_live'||row.writePolicy!==source.writePolicy||row.mappingRef!==found[0].mappingRef||
     !Array.isArray(row.periodSheets)||!row.periodSheets.length)fail('COUNTRY_SETTING');
  const periods=[...new Set(row.periodSheets.map(x=>str(x.periodId)))].sort();
  if(!periods.every(x=>validPeriod(scope.projectId,x)))fail('PERIOD_IDS');
  settings.push({countryCode,stamp:stamp(s),periods});
  // Firestore updateTime binds the complete setting (including its registry).
  // A last-confirmed lookup never needs to resolve an unrelated period.
  localAnchors.push([countryCode,found[0].providerBindingId,row.mappingRef,sha([row.driveId,row.itemId])]);
  if(localOnly)continue;
  let discovery=discoveryContexts?.[countryCode];
  if(!discovery&&typeof readInventory==='function'&&wanted.some(p=>!periods.includes(p))){
   const anchor=await resolveCountryHrPeriodBinding({db,...scope,countryCode,periodId:periods.at(-1),purpose:'operational'});
   const cacheKey=sha([scope.tenantId,scope.projectId,countryCode,anchor.proof.workbookSha256,anchor.proof.settingStamp,reference.referenceMonth,[...new Set(wanted)].sort()]);
   let saved=inventoryCache?.get(cacheKey);
   if(!saved||saved.expiresAt<=new Date(now).getTime()){
    const task=(async()=>{const inventory=await readInventory(anchor);
     if(inventory?.complete!==true||!Array.isArray(inventory.worksheets)||!/^[a-f0-9]{64}$/.test(inventory.inventoryHash||''))fail('INVENTORY_INCOMPLETE');
     const catalog=[...new Set([...periods,...wanted])].map(periodId=>({periodId,periodKey:periodId.slice(-7)}));
     const found=discoverExcelMonthlyWorksheets({worksheets:inventory.worksheets,periodCatalog:catalog,existing:row.periodSheets});
     if(found.issues.length)fail('INVENTORY_AMBIGUOUS');
     const byId=new Map(inventory.worksheets.map(x=>[x.id,x]));
     const entries=found.entries.filter(x=>!periods.includes(x.periodId)&&wanted.includes(x.periodId));
     if(entries.some(x=>x.scenarioKey))fail('INVENTORY_NEW_SCENARIO_REQUIRES_BINDING');
     return {tenantId:scope.tenantId,projectId:scope.projectId,countryCode,providerBindingId:foundBindingId(),
      workbookFingerprint:anchor.proof.workbookSha256,settingStamp:anchor.proof.settingStamp,inventoryHash:inventory.inventoryHash,complete:true,
      entries:entries.map(x=>({...x,visibility:byId.get(x.worksheetId)?.visibility})),observedAt:new Date(now).getTime(),expiresAt:new Date(now).getTime()+86400000};
     function foundBindingId(){return anchor.privateProvider.providerBindingId;}
    })();
    saved={tenantId:scope.tenantId,projectId:scope.projectId,expiresAt:new Date(now).getTime()+86400000,promise:task};
    if(inventoryCache){inventoryCache.set(cacheKey,saved);while(inventoryCache.size>64)inventoryCache.delete(inventoryCache.keys().next().value);}
    task.catch(()=>{if(inventoryCache?.get(cacheKey)===saved)inventoryCache.delete(cacheKey);});
   }
   discovery=await saved.promise;
  }
  if(discovery)discoveries[countryCode]=discovery;
  configured.push({countryCode,periods:[...new Set([...periods,...(discovery?.entries||[]).map(x=>x.periodId)])].sort()});
 }
 // The same local configuration key identifies the last confirmed automatic
 // window, even when its exact worksheet list required provider discovery.
 const localBindingFingerprint=sha({tenantId:scope.tenantId,projectId:scope.projectId,projectStamp:stamp(project),timeZone,referenceMonth:reference.referenceMonth,
   explicitPeriod:requestedPeriodId&&!routine.includes(requestedPeriodId)?requestedPeriodId:null,settings,localAnchors});
 if(localOnly)return {scope,proof:{providerType:'excel_online',localBindingFingerprint,bindingFingerprint:localBindingFingerprint}};
 const readScope=selectHrPeriodWindow({projectId:scope.projectId,periodIds:configured.flatMap(c=>c.periods),timeZone,requestedPeriodId,now});
 if(readScope.mode==='rolling_window')delete scope.hrPeriodId;
 if(!readScope.periodIds.length)fail('NO_REGISTERED_PERIOD_IN_WINDOW');
 for(const {countryCode,periods}of configured)for(const periodId of periods.filter(p=>readScope.periodIds.includes(p)))
  jobs.push(await resolveCountryHrPeriodBinding({db,...scope,countryCode,periodId,purpose:'operational',discovery:discoveries[countryCode]}));
 jobs.sort((a,b)=>a.scope.periodId.localeCompare(b.scope.periodId)||a.scope.countryCode.localeCompare(b.scope.countryCode));
 const unique=new Set(jobs.map(x=>x.scope.countryCode+'|'+x.scope.periodId));
 if(unique.size!==jobs.length)fail('DUPLICATE_SCOPE');
 const proof={schemaVersion:'cxorbia.i3.f2.excel-original-plan.v1',...scope,providerType:'excel_online',
   readPolicy:'external_live',writePolicy:source.writePolicy,projectStamp:stamp(project),settings,readScope,
   bindingFingerprints:jobs.map(x=>x.proof.bindingFingerprint),periodCount:new Set(jobs.map(x=>x.scope.periodId)).size,
   jobCount:jobs.length,hrWrites:false,production:false};
 proof.bindingFingerprint=sha(proof);
 proof.localBindingFingerprint=localBindingFingerprint;
 return {scope,project:raw,proof,readScope,discoveryContexts:discoveries,periodCatalog:readScope.catalogPeriodIds.map(periodId=>({tenantId:scope.tenantId,projectId:scope.projectId,id:periodId,periodId,key:periodId.slice(-7),periodKey:periodId.slice(-7),externalReadCurrent:readScope.periodIds.includes(periodId)})),bindings:jobs};
}
async function limited(items,limit,fn){
 const out=new Array(items.length);let n=0;
 await Promise.all(Array.from({length:Math.min(items.length,Math.max(1,limit))},async()=>{
  while(n<items.length){const i=n++;out[i]=await fn(items[i]);}
 }));
 return out;
}
export function authorizedHrReviewObservation({visit,principal,scope,privateReviewNotes}={}){
 const id=str(visit?.visitId||visit?.id),note=privateReviewNotes?.get?.(id);
 if(!note||!scope?.tenantId||!scope?.projectId||note.tenantId!==scope.tenantId||note.projectId!==scope.projectId||
   visit?.tenantId!==scope.tenantId||visit?.projectId!==scope.projectId||note.periodId!==visit.periodId||
   note.observationDigest!==visit.hrReview?.observationDigest)return null;
 const role=str(principal?.role),staff=['super','admin','ops','coordinador'].includes(role);
 const owner=str(visit.canonicalShopperId||visit.shopperId),shopper=str(principal?.canonicalShopperId||principal?.shopperId);
 if(!str(principal?.uid)||(!staff&&(role!=='shopper'||!owner||!shopper||owner!==shopper||note.shopperId!==owner)))return null;
 return typeof note.observation==='string'?note.observation:null;
}

export async function readExcelOriginalProjectSnapshot({db,plan,columnMap,cinemaRegistry,readBinding}={}){
 if(!db?.doc||!plan?.scope||plan.proof?.providerType!=='excel_online'
  ||typeof readBinding!=='function'||!str(columnMap?.contractId)||!plan.bindings?.length||
  plan.bindings.some(binding=>binding.privateProvider?.mappingRef!==columnMap.contractId)
  ||!cinemaRegistry?.cinemas)fail('READER_CONTRACT');
 const {tenantId,projectId}=plan.scope,root=db.collection('tenants').doc(tenantId);
 const docs=await root.collection('projects').doc(projectId).collection('visits').get();
 const durable=docs.docs.map(d=>({...d.data(),id:d.id})),used=new Set();
 const crossDocs=await root.collection('shopperIdentityCrosswalk').get();
 const aliases=new Map();
 for(const item of crossDocs.docs){
  const d=item.data()||{};
  if(str(d.sourceType).toLowerCase()!=='hr_external'||d.projectId&&d.projectId!==projectId)continue;
  const target=str(d.shopperId);if(!target)continue;
  for(const alias of [item.id,d.sourceStableKey,d.sourceShopperId].map(str).filter(Boolean)){
    if(aliases.has(alias)&&aliases.get(alias)!==target)fail('SHOPPER_CROSSWALK_AMBIGUOUS');
    aliases.set(alias,target);
  }
 }
 const responses=await limited(plan.bindings,4,async binding=>{
   const read=await readBinding(binding);
   if(read.proof?.bindingFingerprint!==binding.proof.bindingFingerprint||
     read.proof.externalRevisionIndependentlyVerified!==true||!Array.isArray(read.privateProviderRows))
       fail('PROVIDER_READ_INVALID');
   return {binding,read};
 });
 const identity=new Map(),privateReviewNotes=new Map(),visits=[],tabs=[],sourceRevisions=[],matched=new Set();
 let matchedSourceVisits=0;
 for(const {binding,read}of responses){
  const scope=binding.scope,key=scope.periodId.slice(-7),year=Number(key.slice(0,4)),month=Number(key.slice(5));
  sourceRevisions.push({country:scope.countryCode,periodId:scope.periodId,sha:read.proof.sourceRevision});
  // Count rows from THIS country/period only. Never inspect another month
  // to decide whether the current source describes a separate visit.
  const periodTabs=read.privateProviderRows.map(rawTab=>{
   const sheet=binding.privateProvider.worksheets.find(x=>x.worksheetId===rawTab.worksheetId);
   if(!sheet)fail('TAB_UNBOUND');
   const tab={country:scope.countryCode,key,year,month,tabTitle:sheet.worksheetName,label:key,fullLabel:key,
     scenarioKey:sheet.scenarioKey||null};
   const parsed=parseTab(tab,rawTab.values,columnMap,cinemaRegistry);
   if(parsed.issues.some(x=>x.severity==='critical'))fail('COLUMN_MAPPING');
   return {rawTab,tab,parsed};
  });
  const sameCutCounts=new Map();
  for(const {parsed} of periodTabs)for(const visit of parsed.visits){
   const marker=JSON.stringify(fields(visit,['cinemaId','quincena']));
   sameCutCounts.set(marker,(sameCutCounts.get(marker)||0)+1);
  }
  for(const {rawTab,tab,parsed} of periodTabs){
   if(!parsed.visits.length)continue;
   tabs.push(tab);
   const indexes=headerFields(rawTab.values);
   for(const source of parsed.visits){
    const owner=matchDurable(source,scope,durable,{sourceSiblings:sameCutCounts.get(JSON.stringify(fields(source,['cinemaId','quincena'])))||1});
    const prior=owner?.primary||null;
    const stable=prior?str(prior.id):newVisitId(source,scope);
    if(!stable||used.has(stable))fail('DUPLICATE_VISIT_ID');used.add(stable);
    if(owner){
      matchedSourceVisits++;
      for(const related of owner.cohort)matched.add(str(related.id));
    }
    const alias=str(source.shopperId),canonical=alias?(aliases.get(alias)||alias):null;
    const reviewNote=(parsed.privateReviewNotes||[]).find(note=>note.sourceRow===source.sourceRow);
    if(reviewNote)privateReviewNotes.set(stable,{tenantId,projectId,periodId:scope.periodId,shopperId:canonical,
      observation:reviewNote.observation,observationDigest:reviewNote.observationDigest});
    const original=rawTab.values[(source.sourceRow||0)-1]||[];
    if(alias&&canonical&&indexes){
     const displayName=str(original[indexes.shopper]);
     if(displayName){
      const value={displayName,country:scope.countryCode,phone:indexes.phone>=0?str(original[indexes.phone]):'',
        email:indexes.email>=0?str(original[indexes.email]):''};
      if(!identity.has(canonical))identity.set(canonical,value);
      if(!identity.has(alias))identity.set(alias,value);
     }
    }
    visits.push({...source,tenantId,projectId,program:projectId,rootProjectId:projectId,id:stable,visitId:stable,hrRowId:str(source.hrRowId||prior?.hrRowId),periodId:scope.periodId,
      shopperId:canonical,canonicalShopperId:canonical,sourceTab:source.sourceTab,
      sourceRow:source.sourceRow,excelSourceRow:source.sourceRow,
      excelWorksheetFingerprint:sha(rawTab.worksheetId),
      durableAliasIds:owner?owner.cohort.map(v=>str(v.id)).filter(id=>id!==stable):[],
      sourceSafe:true,piiProtected:true});
   }
  }
 }
 if(!visits.length||!tabs.length)fail('NO_VISITS');
 // Original historical periodId=YYYY-MM docs are retained in Firestore,
 // never rewritten or treated as a second current-period assignment.
 // Only the canonical project-scoped operational docs must match every HR visit.
 const unprefixedHistory=durable.filter(v=>/^20\d{2}-(0[1-9]|1[0-2])$/.test(str(v.periodId)));
 // A new month, new country or changed list of cinemas must NEVER be rejected
 // because a different month's durable visits are not in this period's HR.
 // Cross-period records remain untouched, accessible by their durable owners.
 const requestedScopes=new Set(plan.bindings.map(b=>b.scope.countryCode+'|'+b.scope.periodId));
 const missing=durable.filter(v=>requestedScopes.has(getCountry(v)+'|'+getPeriod(v,projectId))&&
   !matched.has(str(v.id))&&!v._archived&&
   !/^20\d{2}-(0[1-9]|1[0-2])$/.test(str(v.periodId))&&
   !['cancelada','cancelled','archived','archivada'].includes(norm(v.estado||v.status)));
 // A live Excel source is authoritative. Unmatched historical Firestore rows
 // are preserved and reported, never replayed into current HR or treated as
 // available visits. This is read-only review, not interperiod reconciliation.
 // Writes remain gated separately by exact remote field ACK and identity proof.
 const periods=buildPeriods(visits,tabs).map(period=>({...period,tenantId,projectId,id:projectId+'-'+period.key,periodId:projectId+'-'+period.key})),history=validateCanonicalHistory(visits,periods);
 if(history.decision!=='PASS_CANONICAL_HISTORY')fail('HISTORY');
 const shoppers=buildShoppers(visits).map(shopper=>({...shopper,tenantId,projectId})),summary=summarizeCanonicalPeriods(visits).map(row=>({...row,tenantId,projectId,periodId:projectId+'-'+row.periodKey}));
 const revision=sha(sourceRevisions.sort((a,b)=>a.periodId.localeCompare(b.periodId)||a.country.localeCompare(b.country)));
 const count=key=>visits.filter(v=>v.canonicalFacets?.[key]===true).length;
 const byCountry={},byStatus={};
 for(const v of visits){byCountry[v.country]=(byCountry[v.country]||0)+1;byStatus[v.estado]=(byStatus[v.estado]||0)+1}
 const counts={periods:periods.length,tabs:tabs.length,visits:visits.length,shoppers:shoppers.length,
  assigned:count('assigned'),unassigned:visits.length-count('assigned'),realized:count('realized'),
  scheduled:count('scheduled'),submitted:count('submitted'),questionnaireCompleted:count('questionnaire'),
  liquidationConfirmed:count('liquidationConfirmed'),paymentConfirmed:count('paymentConfirmed'),byCountry,byStatus};
 const snapshot={generatedAt:new Date().toISOString(),buildLabel:'cxorbia-original-excel-i3-f2',
  tenantId,projectId,tenantName:str(plan.project.tenantName||tenantId),projectName:str(plan.project.name||plan.project.projectName||projectId),
  source:{type:'excel_online_original',providerType:'excel_online',accessMode:'make_graph_delegated',
    sourceRevision:revision,sourceSafe:true,rawWorkbookExposed:false,privateContactDataExposed:false,
    columnMapContract:columnMap.contractId,canonicalStateAcrossAllDetectedPeriods:plan.readScope.periodIds.length===plan.readScope.catalogPeriodIds.length},
  tenantConfig:{tenantId,tenantName:str(plan.project.tenantName||tenantId),configurable:true},projectConfig:{...plan.project,projectId,hrSourceType:'excel_online_original'},
  sourceRevision:revision,sourceSafe:true,imported:false,firestoreWrites:0,production:false,
  periods,visits,shoppers,counts,periodOperationalSummary:summary,periodCatalog:plan.periodCatalog,
  readScope:{...plan.readScope,countryPeriods:plan.bindings.map(b=>({countryCode:b.scope.countryCode,periodId:b.scope.periodId})),freshPeriodIds:plan.readScope.periodIds},
  tabsRead:tabs.map(x=>({country:x.country,periodKey:x.key,scenarioKey:x.scenarioKey})),
  issues:missing.length?[{code:'DURABLE_NOT_IN_CURRENT_EXTERNAL_SOURCE',severity:'review',count:missing.length,
    writesAllowed:false,sourceAuthority:'excel_online_original'}]:[],
  safeState:{writes:false,imports:false,deploy:false,production:false,payments:false,
    unmatchedDurableHistoricalReviewRequired:missing.length>0}};
 return {snapshot,identity,privateReviewNotes,proof:{bindingFingerprint:plan.proof.bindingFingerprint,sourceRevision:revision,
   periodReads:responses.length,visits:visits.length,matchedDurable:matched.size,unmatchedActive:missing.length,
   matchedSourceVisits,newSourceVisits:visits.length-matchedSourceVisits,
   historicalAliasesPreserved:matched.size-matchedSourceVisits,
   historicalUnprefixedDocsPreserved:unprefixedHistory.length,
   periodScopesVerified:requestedScopes.size,otherPeriodsNotReconciled:true,
   independentlyVerified:true,hrWrites:0,firestoreWrites:0,production:false}};
}

import {bindCaptureInventory} from './cxorbia-country-hr-binding-v1.mjs';
import {readExcelWorksheetInventoryThroughMake,readExcelPeriodThroughMake} from './cxorbia-make-graph-provider-v1.mjs';

// Server-only. config comes from the scoped integration setting, never a browser payload.
export async function captureSnapshot({db,scope,config,runScenario}){
  if(!Number.isInteger(config.firstDataRow)||config.firstDataRow<=config.headerRow||
     config.firstDataRow>config.lastRow||!Number.isInteger(config.lastRow)||config.lastRow>=200)
     fail('CAPTURE_RANGE_CONFIG');
  const lastDataRow=config.lastRow;
  // B14 reads through the next row; never silently drop an adjacent extension.
  config={...config,lastRow:lastDataRow+1};
  const base=await resolveCountryHrPeriodBinding({...scope,db,purpose:'original_readback'});
  const inventory=await readExcelWorksheetInventoryThroughMake({binding:base,runScenario});
  const binding=bindCaptureInventory(base,inventory,config);
  const read=await readExcelPeriodThroughMake({binding,columnMap:config,runScenario});
  if(!read.proof.externalRevisionIndependentlyVerified||read.privateProviderRows.length!==1||
     read.proof.bindingFingerprint!==binding.proof.bindingFingerprint)fail('CAPTURE_READBACK');
  const rows=read.privateProviderRows[0].values;
  if(rows[lastDataRow].some(x=>str(x)))fail('CAPTURE_SPILL');
  if(rows.slice(config.headerRow,config.firstDataRow-1).some(row=>row.some(x=>str(x))))
    fail('CAPTURE_UNMAPPED_ROW');
  return {scope:binding.scope,roundId:config.roundId,revision:read.proof.sourceRevision,
    fingerprint:binding.proof.bindingFingerprint,readAt:new Date().toISOString(),
    entries:rows.slice(config.firstDataRow-1,lastDataRow).flatMap((row,i)=>row.slice(0,8).some(x=>str(x))?
      [{row:i+config.firstDataRow,plan:row.slice(0,8),results:row.slice(8,14),
        format:row[14],linkLabels:row.slice(15,17),actualDate:row[17],target:row[18],
        metrics:row.slice(19,22),monitoringStatus:row[22],rowHash:sha(row)}]:[])};
}

export function captureTiming(start,now,target=12){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(now)||!(target>=10&&target<=15))fail('CAPTURE_TIME');
  const at=m=>start-m*60000;
  return {preventive:[at(60),at(30)],open:at(15),target:at(target),close:at(10),
    state:now>at(10)?'EXPIRED':now<at(target)?'WAIT':'VERIFY_NOW'};
}

export function salesFromCompleteMap(seats){
  if(!Array.isArray(seats)||!seats.length||new Set(seats.map(s=>s.id)).size!==seats.length||
    !seats.every(s=>str(s.id)&&(['available','unavailable'].includes(s.state)||
     (s.state==='excluded'&&str(s.exhibitorProof)))))fail('CAPTURE_AMBIGUOUS');
  const sold=seats.filter(s=>s.state==='unavailable').length;
  const free=seats.filter(s=>s.state==='available').length;
  return {sold,free,capacity:sold+free};
}

// Only a durable, validated original may generate downstream work.
// Firestore transactions fence duplicate deliveries; no provider call inside a retry.
export async function stageCaptureWork({db,scope,roundId,sessionId,revision,original,kind}){
 const parts=[scope.tenantId,scope.projectId,scope.countryCode,roundId,sessionId,revision];
 if(!parts.every(x=>typeof x==='string'&&/^[A-Za-z0-9_:-]{1,180}$/.test(x))||
   !['captured','schedule','failure','risk','sync_error','recovered','closed'].includes(kind))fail('OUTBOX_SCOPE');
 const root='tenants/'+scope.tenantId+'/projects/'+scope.projectId;
 const key=sha(parts), eventId=sha([key,kind,original?.sha256??null]);
 const source=db.doc(root+'/captureSessions/'+key),out=db.doc(root+'/captureOutbox/'+eventId);
 return db.runTransaction(async tx=>{
   const current=(await tx.get(source)).data();
   if(!current||current.revision!==revision||current.sessionId!==sessionId||
      current.roundId!==roundId||current.countryCode!==scope.countryCode)fail('OUTBOX_STALE');
   if(kind==='captured'&&(!/^[a-f0-9]{64}$/.test(original?.sha256??'')||
     current.originalSha256!==original.sha256||current.storage!=='VERIFIED'||current.validation!=='VALID'))
      fail('ORIGINAL_UNVERIFIED');
   if((await tx.get(out)).exists)return {eventId,duplicate:true};
   tx.create(out,{eventId,sessionKey:key,kind,revision,originalSha256:original?.sha256??null,
     whatsapp:'HOLD_DESTINATION',sendEnabled:false,
     ...(kind==='captured'?{drive:'PENDING',hr:'HOLD_WRITE_GATE'}:{})});
   return {eventId,duplicate:false};
 });
}

// Pure scheduling projection. Never interpret missing reads as cancellations.
export function captureRadar(sessions,now,heartbeat,capacity){
 if(!Array.isArray(sessions)||!Number.isInteger(capacity)||capacity<0)fail('RADAR_INPUT');
 const stale=!Number.isSafeInteger(heartbeat)||heartbeat>now||now-heartbeat>=300000;
 const ids=new Set();
 return sessions.map(s=>{
  if(!str(s.key)||ids.has(s.key))fail('DUPLICATE_SESSION');
  ids.add(s.key);
  const t=captureTiming(s.start,now);
  const simultaneous=sessions.filter(x=>x.start===s.start).length;
  const reasons=[];
  if(stale)reasons.push('WATCHDOG');
  if(s.innocuous!==true)reasons.push('PROVIDER_HOLD');
  if(s.liveVerified!==true)reasons.push('SOURCE_HOLD');
  if(capacity<simultaneous)reasons.push('CAPACITY');
  if(t.state==='EXPIRED')reasons.push('EXPIRED');
  return {...t,key:s.key,simultaneous,reasons,prepare:s.start-1200000,alert:s.start-1020000,
    escalation:now>=t.preventive[0]&&reasons.length>0};
 });
}

// Isolated notification preparation; no delivery or API calls here.
export function captureAlert(event,binding){
 if(!['risk','failure','recovered','captured','schedule','sync_error','closed'].includes(event.kind)||
    !str(event.key)||!str(event.revision)||!Number.isInteger(event.attempt)||event.attempt<0)fail('ALERT_INPUT');
 const id=sha([event.key,event.revision,event.kind]);
 const verified=binding?.verified===true&&binding?.subject==='Proyecto Cines – Operaciones'&&
   /^\d+(?:-\d+)?@g\.us$/.test(binding.groupId)&&binding.groupId===binding.requestedId&&binding.sender===binding.expectedSender&&
   /^\d+@c\.us$/.test(binding.sender);
 const status=event.uncertain?'RECONCILE':!verified?'HOLD_BINDING':event.attempt>=3?'REVIEW':'MOCK';
 return {id,status,sendEnabled:false,delaySeconds:status==='MOCK'?[0,15,45][event.attempt]:null,
   message:'[PRUEBA ROLA] '+({risk:'Riesgo de ventana',failure:'Falla de captura',recovered:'Recuperación',captured:'Captura validada',schedule:'Cambio de horario',sync_error:'Error de sincronización',closed:'Cierre de jornada'})[event.kind]+' · '+id.slice(0,12)};
}

// Bound bucket and authorized session identity supplied by the backend.
export async function preserveCapture(bucket,scope,png,capturedAt){
 const fields=['tenantId','projectId','roundId','countryCode','sessionId','revision','moment'];
 if(!fields.every(k=>typeof scope[k]==='string'&&str(scope[k]))||!Number.isSafeInteger(capturedAt)||
   !Buffer.isBuffer(png)||png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')fail('ORIGINAL_INPUT');
 const id=sha(fields.map(k=>scope[k])),digest=crypto.createHash('sha256').update(png).digest('hex');
 const key='captures/'+id+'.png',file=bucket.file(key);
 try{
   await file.save(png,{resumable:false,validation:'crc32c',preconditionOpts:{ifGenerationMatch:0},
    metadata:{contentType:'image/png',metadata:{sha256:digest,capturedAt:String(capturedAt)}}});
 }catch(e){if(Number(e.code)!==412)throw e;}
 const [meta]=await file.getMetadata();
 if(!meta.generation||meta.metadata?.sha256!==digest||meta.metadata?.capturedAt!==String(capturedAt))fail('ORIGINAL_CONFLICT');
 const [copy]=await bucket.file(key,{generation:meta.generation}).download();
 if(!png.equals(copy))fail('ORIGINAL_READBACK');
 return {id,key,generation:meta.generation,sha256:digest,capturedAt,storage:'VERIFIED',validation:'PENDING',drive:'PENDING'};
}
