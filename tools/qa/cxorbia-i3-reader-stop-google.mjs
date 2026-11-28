// Independent close-only execution on Cloud Build. It shares the paired
// publisher's result journal; it cannot start a Make scenario or deploy.
import fs from 'node:fs';
import {recoveryBuildSpecDigest} from '../release/cxorbia-i3-e10-rules-contract.mjs';
import {execFileSync} from 'node:child_process';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {newRecoveryRecipient,sealRecoveryEnvelope,prepareRecoveryConsent,createReaderRecoveryTransport,closeAndReadBack,revokeRecoveryOAuth,superviseReader} from './cxorbia-i3-reader-stop-native.mjs';

const project='cxorbia-backend-dev', secret='cxorbia-dev-make-reader-stop';
const root='gs://'+project+'_cloudbuild/cxorbia-i3-paired-dev/results/';
const source='7f78a8fac2ea366860cf41211f8ebc894f7837e6', digest='sha256:85d9f551441d6c07182f80393665dc55ea34c384616a08d61bc43ee0a52817aa';
const launchTag='cxorbia-e10-pair-7f78a8fac2ea-85d9f551-a1',grant='dfef949c937fa2013daf0fcb324a6fb3da51d23b';
const operator='cxorbia-c6-runner-dev@'+project+'.iam.gserviceaccount.com';
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const sum=v=>createHash('sha256').update(v).digest('hex');
const must=(pass,label)=>{if(!pass)throw Error(label);};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

function cli(args,input){
  try{return execFileSync('gcloud',[...args,'--project='+project,'--quiet'],{
    encoding:'utf8',stdio:['pipe','pipe','pipe'],timeout:15000,maxBuffer:2*1024*1024,input}).trim();}
  catch(e){const missing=/\b404\b|no (?:URLs|objects) matched|not found|matched no objects/i.test(String(e.stderr));
    // A permission denial must never be treated as an empty control queue.
    const denied=/\b(?:401|403)\b|denied|forbidden/i.test(String(e.stderr));
    throw Error(missing&&!denied?'PROVIDER_FAILURE:OBJECT_NOT_FOUND':'PROVIDER_FAILURE:GOOGLE_CONTROL_REQUEST');}
}
const read=uri=>JSON.parse(cli(['storage','cat',uri]));
function exists(uri){try{cli(['storage','objects','describe',uri,'--format=value(generation)']);return true;}
  catch(e){if(e.message==='PROVIDER_FAILURE:OBJECT_NOT_FOUND')return false;throw e;}}
function once(uri,data){const raw=JSON.stringify(data)+'\n';
  try{cli(['storage','cp','--if-generation-match=0','-',uri],raw);}catch(e){if(!exists(uri))throw e;}
  const gen=cli(['storage','objects','describe',uri,'--format=value(generation)']);must(/^[1-9]\d*$/.test(gen)&&cli(['storage','cat',uri+'#'+gen])===raw.trim(),'PERSISTENCE_FAILURE:RECOVERY_RECEIPT');return {uri:uri+'#'+gen,sha256:sum(raw)};}
const policyUrl='https://firestore.googleapis.com/v1/projects/'+project+'/databases/(default)/documents/cxorbiaProviderBudgets/dev_make_hr_reader';
async function policy(method='GET',query='',body){
  const r=await fetch(policyUrl+query,{method,headers:{Authorization:'Bearer '+cli(['auth','print-access-token']),'Content-Type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(12000)});
  must(r.ok,'AUTH_FAILURE:RECOVERY_ADMISSION_CONTROL');return r.json();
}
async function closeAdmission(){
  const doc=await policy();must(doc.fields?.source?.stringValue===source&&doc.fields.windowId?.stringValue===launchTag,'AUTH_FAILURE:FOREIGN_ADMISSION');
  if(doc.fields.enabled?.booleanValue!==false||doc.fields.readerRecoveryClosed?.stringValue!==grant){
    must(typeof doc.fields.enabled?.booleanValue==='boolean' && doc.updateTime,'PERSISTENCE_FAILURE:ADMISSION_SHAPE');
    const qs=new URLSearchParams({'updateMask.fieldPaths':'enabled','currentDocument.updateTime':doc.updateTime});
    qs.append('updateMask.fieldPaths','readerRecoveryClosed');
    await policy('PATCH','?'+qs,{fields:{enabled:{booleanValue:false},readerRecoveryClosed:{stringValue:grant}}});
    const after=await policy();must(after.fields?.windowId?.stringValue===launchTag&&after.fields.enabled?.booleanValue===false&&after.fields.readerRecoveryClosed?.stringValue===grant,'PERSISTENCE_FAILURE:ADMISSION_CLOSE');
  }
}

function removeGoogleAccess(setup){
  const version=String(setup.secretVersion);
  must(/^[1-9]\d*$/.test(version),'AUTH_FAILURE:RECOVERY_SECRET_VERSION');
  const versionState=()=>cli(['secrets','versions','describe',version,'--secret='+secret,'--format=value(state)']);
  let state;
  try{state=versionState();}catch(e){if(e.message!=='PROVIDER_FAILURE:OBJECT_NOT_FOUND')throw e;}
  if(state&&state!=='DISABLED'){
    cli(['secrets','versions','disable',version,'--secret='+secret]);
    must(versionState()==='DISABLED','PERSISTENCE_FAILURE:SECRET_STILL_ENABLED');
  }
  const member='serviceAccount:'+operator,role='roles/secretmanager.secretAccessor';
  function binds(){return JSON.parse(cli(['secrets','get-iam-policy',secret,'--format=json'])).bindings||[];}
  const found=binds().filter(b=>b.role===role&&b.members.includes(member));
  if(found.length===0)return;
  must(found.length===1&&found[0].condition?.title===setup.iamCondition.title&&
    found[0].condition.expression===setup.iamCondition.expression,'AUTH_FAILURE:RECOVERY_IAM_SCOPE');
  // Delete exactly the grant installed for this run. A condition file avoids
  // CLI escaping and preserves the exact expression and optional description.
  const file='/workspace/reader-stop-iam-condition.json';
  fs.writeFileSync(file,JSON.stringify(found[0].condition),{mode:0o600});
  cli(['secrets','remove-iam-policy-binding',secret,'--member='+member,'--role='+role,'--condition-from-file='+file]);
  must(!binds().some(b=>b.role===role&&b.members.includes(member)),'PERSISTENCE_FAILURE:RECOVERY_IAM_STILL_GRANTED');
}
const describe=id=>JSON.parse(cli(['builds','describe',id,'--region=global','--format=json']));
async function refreshAccess(auth){
  if(Date.now()+30000<auth.accessExpiresAtMs)return auth.accessToken;
  const body=new URLSearchParams({grant_type:'refresh_token',refresh_token:auth.refreshToken,client_id:auth.clientId});
  const headers={'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'};
  if(auth.clientSecret)headers.Authorization='Basic '+Buffer.from(auth.clientId+':'+auth.clientSecret).toString('base64');
  const r=await fetch('https://www.make.com/oauth/v2/token',{method:'POST',headers,body,signal:AbortSignal.timeout(10000),redirect:'error'});
  must(r.ok,'AUTH_FAILURE:RECOVERY_REFRESH');const data=await r.json();
  must(data.access_token&&Number(data.expires_in)>0,'AUTH_FAILURE:RECOVERY_REFRESH_RESPONSE');
  auth.accessToken=data.access_token;auth.refreshToken=data.refresh_token||auth.refreshToken;
  auth.accessExpiresAtMs=Date.now()+Number(data.expires_in)*1000;return auth.accessToken;
}

const keyFile='/workspace/cxorbia-reader-native-keys/recipient.json';
export function verifiedRecipientResult(job,expectedSpec){
  must(job.projectId===project&&job.status==='WORKING'&&job.serviceAccount==='projects/'+project+'/serviceAccounts/'+operator&&
    job.steps?.length===2&&job.steps[0].id==='cxorbia-reader-recipient'&&job.steps[0].status==='SUCCESS'&&
    job.steps[1].id==='cxorbia-reader-stop-recovery'&&recoveryBuildSpecDigest(job)===expectedSpec,
    'AUTH_FAILURE:RECOVERY_PROVIDER_ATTESTATION');
  const bytes=job.results?.buildStepOutputs?.[0];
  must(typeof bytes==='string'&&bytes.length>0&&bytes.length<12000,'AUTH_FAILURE:RECOVERY_RECIPIENT_NOT_ATTESTED');
  const result=JSON.parse(Buffer.from(bytes,'base64').toString('utf8'));
  must(result.buildId===job.id&&typeof result.publicKey==='string'&&sum(result.publicKey)===result.keyId&&
    result.authorityBlob===grant&&result.source===source&&result.digest===digest,'AUTH_FAILURE:RECOVERY_RECIPIENT_IDENTITY');
  const url=new URL(result.consentUrl);
  must(url.origin==='https://www.make.com'&&url.pathname==='/oauth/v2/authorize'&&url.searchParams.get('code_challenge_method')==='S256'&&
    url.searchParams.get('scope')==='organizations:read scenarios:read scenarios:write','AUTH_FAILURE:RECOVERY_CONSENT_SCOPE');
  return result;
}
function makePeer(id,setup,local){
  const recipient=newRecoveryRecipient(id,local.pem),consent=prepareRecoveryConsent(setup.oauthClientId,setup.registeredRedirectUri,fetch,Date.now,local);
  const publicResult={buildId:id,keyId:recipient.keyId,publicKey:recipient.publicKey,consentUrl:consent.url,authorityBlob:grant,source,digest};
  return {recipient,consent,publicResult};
}
async function main([mode,id,generation]){
  must(['--recipient','--watch'].includes(mode)&&uuid(id)&&/^[1-9]\d*$/.test(generation),'SOURCE_FAILURE:RECOVERY_NATIVE_ARGUMENTS');
  const job=describe(id),folder=root+id+'/',setup=read(root+launchTag+'/recovery-custody.json#'+generation);
  const timeout=Number(String(job.timeout).match(/^(\d+)s$/)?.[1]);
  must(job.id===id&&job.projectId===project&&job.status==='WORKING'&&job.serviceAccount==='projects/'+project+'/serviceAccounts/'+operator&&
    job.steps?.length===2&&job.steps[0].id==='cxorbia-reader-recipient'&&job.steps[1].id==='cxorbia-reader-stop-recovery'&&job.substitutions?._CXORBIA_SCOPE==='I3_READER_STOP_RECOVERY'&&
    job.substitutions._CXORBIA_SOURCE_SHA===source&&timeout>0&&timeout<=3600&&
    (job.options?.machineType??'E2_MEDIUM')==='E2_MEDIUM'&&setup.authorityBlob===grant&&setup.launchTag===launchTag&&
    setup.source===source&&setup.digest===digest&&/^[1-9]\d*$/.test(String(setup.secretVersion))&&
    ['custodyReadback','issuerRevocationBinding','compensationBinding'].every(k=>/^[a-f0-9]{64}$/.test(setup[k]))&&
    Number.isSafeInteger(setup.compensationDurationMs)&&Number.isSafeInteger(setup.cleanupTailMs)&&setup.cleanupTailMs>0&&
    setup.compensationDurationMs>setup.cleanupTailMs,'AUTH_FAILURE:RECOVERY_JOB_BINDING');
  const buildEnd=Date.parse(job.startTime)+timeout*1000;
  if(mode==='--recipient'){
    must(process.env.BUILDER_OUTPUT,'ENVIRONMENT_FAILURE:NATIVE_STEP_OUTPUT');
    const key=generateKeyPairSync('rsa',{modulusLength:3072}).privateKey;
    const local={pem:key.export({type:'pkcs8',format:'pem'}),verifier:randomBytes(48).toString('base64url'),state:randomBytes(32).toString('base64url')};
    fs.mkdirSync('/workspace/cxorbia-reader-native-keys',{mode:0o700});
    fs.writeFileSync(keyFile,JSON.stringify(local),{mode:0o600,flag:'wx'});
    fs.writeFileSync(resolve(process.env.BUILDER_OUTPUT,'output'),JSON.stringify(makePeer(id,setup,local).publicResult));
    return;
  }
  const local=JSON.parse(fs.readFileSync(keyFile,'utf8'));fs.unlinkSync(keyFile);
  const {recipient,consent,publicResult}=makePeer(id,setup,local);
  // The provisioning party obtains the public key/challenge from builds.get
  // on this exact verified build. Workspace files, logs and arbitrary GCS
  // writes by another build are never accepted as recipient attestation.
  let auth;
  try{
    const attested=verifiedRecipientResult(job,recoveryBuildSpecDigest(job));
    must(JSON.stringify(attested)===JSON.stringify(publicResult),'AUTH_FAILURE:RECOVERY_PEER_SUBSTITUTION');
    while(!auth && Date.now()+900000+setup.compensationDurationMs<buildEnd){
      let raw;
      try{raw=cli(['secrets','versions','access',String(setup.secretVersion),'--secret='+secret]);}
      catch(e){if(e.message!=='PROVIDER_FAILURE:OBJECT_NOT_FOUND')throw e;await sleep(2000);continue;}
      auth=await consent.exchange(recipient.open(JSON.parse(raw)),buildEnd);
    }
    must(auth&&auth.clientId&&auth.refreshToken,'AUTH_FAILURE:RECOVERY_ISSUANCE');
  }catch(error){removeGoogleAccess(setup);throw error;}
  let refreshing;
  const client=createReaderRecoveryTransport(()=>refreshing??=(refreshAccess(auth).finally(()=>{refreshing=undefined;})));
  const limit=Math.min(auth.expiresAtMs,buildEnd);
  let publicationId,publicationControl,window,retired=false,rehearsal,stopAttested=false;
  async function retire(){
    if(retired)return;
    let issuer;
    try{
      for(;;){
        try{issuer=await revokeRecoveryOAuth(auth);break;}
        catch(e){if(Date.now()+45000>=limit)throw e;await sleep(2000);}
      }
    }finally{removeGoogleAccess(setup);}
    once(folder+'make-reader-credential-retired.json',{buildId:id,source,issuer,versionDisabled:true,iamRemoved:true,observedAtMs:Date.now()});retired=true;
  }
  try{
    must(Date.now()+900000+setup.compensationDurationMs<limit,'AUTH_FAILURE:RECOVERY_TIME_REMAINING');
    const baseline=await client.observe();must(!baseline.readerActive&&baseline.running===0&&baseline.pending===0&&baseline.incomplete===0,'PROVIDER_FAILURE:REHEARSAL_READER_NOT_IDLE');
    rehearsal=await closeAndReadBack(client);stopAttested=true;
    const arm={recoveryBuildId:id,recipientKeyId:recipient.keyId,buildSpecSha256:recoveryBuildSpecDigest(job),authorityBlob:grant,windowAuthorityBlob:'c22372cc658067912b11f58cf16a209fa2314f48',
      launchTag,source,digest,zone:'eu2.make.com',organizationId:4090072,readerId:10200465,writerId:10199316,
      stopAcknowledged:true,readerActive:false,running:0,pending:0,incomplete:0,issuedAtMs:auth.issuedAtMs,expiresAtMs:limit,
      compensationDurationMs:setup.compensationDurationMs,evidence:{stop:rehearsal.stop,independentReadback:rehearsal.independentReadback,
        custodyReadback:setup.custodyReadback,issuerRevocationBinding:setup.issuerRevocationBinding,compensationBinding:setup.compensationBinding}};
    const armPin=once(folder+'make-reader-recovery-armed.json',arm);console.info(JSON.stringify({event:'cxorbia.reader.recovery.armed',...armPin}));
    const idsQuery=['builds','list','--region=global','--filter=tags='+launchTag+' AND status=WORKING','--limit=2','--format=value(id)'];
    while(Date.now()+setup.compensationDurationMs<limit){
      const ids=cli(idsQuery).split(/\s+/).filter(Boolean);
      must(ids.length<=1,'RELEASE_COMPOSITION_FAILURE:CONCURRENT_PAIRED_BUILD');
      if(ids.length){
        const b=describe(ids[0]);must(uuid(b.id)&&b.id!==id&&b.projectId===project&&b.substitutions?._CXORBIA_SOURCE_SHA===source&&
          b.substitutions._CXORBIA_SCOPE==='I3_PAIRED_DEV'&&b.steps?.some(s=>s.id==='vrm154-156-dev-materialization'),'SOURCE_FAILURE:PUBLICATION_BINDING');
        publicationId=b.id;publicationControl=b.substitutions._CXORBIA_CONTROL_SHA;break;
      }
      await sleep(3000);
    }
    if(!publicationId)return;
    const pair=root+publicationId+'/';
    must(/^[a-f0-9]{40}$/.test(publicationControl),'SOURCE_FAILURE:PUBLICATION_CONTROL');
    execFileSync('git',['fetch','--no-tags','-q','origin',publicationControl],{stdio:'pipe',timeout:30000});
    const descriptor=JSON.parse(execFileSync('git',['show',publicationControl+':CXORBIA_I3_CANONICAL_CANDIDATE_DESCRIPTOR_2026-09-24.json'],{encoding:'utf8',maxBuffer:8*1024*1024}));
    const control=descriptor.pendingDevSuccessor?.makeEconomicControl,pin=control?.providerAllocation;
    must(control?.state==='READY'&&control.mode==='DIRECCION_SINGLE_MONITORED_DEV_WINDOW'&&control.authorityBlob===grant&&
      control.source===source&&control.launchTag===launchTag&&control.recoveryArm?.buildId===id&&control.recoveryArm.sha256===armPin.sha256&&
      typeof pin?.uri==='string'&&pin.uri.startsWith(root)&&/^[A-Za-z0-9_/-]+[.]json#[1-9][0-9]*$/.test(pin.uri.slice(root.length)),
      'AUTH_FAILURE:RECOVERY_ALLOCATION_BINDING');
    const raw=cli(['storage','cat',pin.uri]);
    must(sum(raw)===pin.sha256||sum(raw+'\n')===pin.sha256,'PERSISTENCE_FAILURE:RECOVERY_ALLOCATION_HASH');
    const allocation=JSON.parse(raw),w=allocation.controlledWindow;
    const {verifiedAllocation}=await import('../release/cxorbia-corte6-firestore-rules-deploy.mjs');
    must(verifiedAllocation(allocation,Date.now(),control)&&Number.isSafeInteger(w.availableCenticredits)&&
      Math.floor(w.availableCenticredits/100)===w.availableCredits&&allocation.expiresAtMs+setup.compensationDurationMs<=limit,
      'ENVIRONMENT_FAILURE:RECOVERY_WINDOW');
    window={startsAtMs:w.startsAtMs,endsAtMs:allocation.expiresAtMs,initialCenticredits:w.availableCenticredits,
      remainingSharedMargin:w.scenarios.reduce((total,s)=>total+([10196136,10221181].includes(s.id)?s.knownDebit:s.maximumDebit),0)};
    const recorded=new Set();
    const sharedIds=new Set(w.scenarios.filter(s=>s.id!==10199316&&s.active===true).map(s=>s.id));
    async function snapshot(){
      const observation=await client.observe();
      const charged=await client.debitedSince(window.startsAtMs);
      // Shared charges may be admitted only with an independent observation
      // tied to this exact native run and baseline. Missing evidence stops new reads.
      const remaining=window.initialCenticredits-observation.availableCenticredits-charged;
      let sharedVerified=remaining===0;
      if(remaining>0&&exists(pair+'shared-debit-'+remaining+'.json')){
        const uri=pair+'shared-debit-'+remaining+'.json';
        const generation=cli(['storage','objects','describe',uri,'--format=value(generation)']);
        must(/^[1-9][0-9]*$/.test(generation),'PERSISTENCE_FAILURE:SHARED_DEBIT_GENERATION');
        const s=read(uri+'#'+generation),events=s.events;
        sharedVerified=s.organizationId===4090072&&s.runId===publicationId&&s.baselineAtMs===window.startsAtMs&&
          remaining<=100*window.remainingSharedMargin&&Array.isArray(events)&&events.length>0&&
          sum(JSON.stringify(events))===s.providerEventsSha256&&
          new Set(events.map(e=>e.scenarioId+'/'+e.executionId)).size===events.length&&
          events.every(e=>sharedIds.has(e.scenarioId)&&typeof e.executionId==='string'&&/^[a-f0-9-]{20,50}$/.test(e.executionId)&&
            Number.isSafeInteger(e.debitedAtMs)&&e.debitedAtMs>=window.startsAtMs&&e.debitedAtMs<=observation.observedAtMs&&
            Number.isSafeInteger(e.centicredits)&&e.centicredits>0)&&events.reduce((n,e)=>n+e.centicredits,0)===remaining;
      }
      return {observation,charged,sharedVerified};
    }
    async function emit(stage,observation,charged){
      if(recorded.has(stage))return;
      must(charged%100===0,'MAPPING_FAILURE:MAKE_PUBLICATION_DEBIT_UNIT');
      const r={runId:publicationId,project,stage,sourceSha:source,digest,scenarioId:10200465,readerActive:observation.readerActive,
        writerActive:observation.writerActive,readerPending:observation.pending+observation.running+observation.incomplete,
        autoPurchasing:observation.autoPurchasing,independentlyObserved:true,observedAtEpoch:observation.observedAtMs/1000,
        remainingSharedMargin:window.remainingSharedMargin,availableCenticredits:observation.availableCenticredits,publicationCreditsUsed:charged/100,
        recoveryBuildId:id};
      once(pair+'make-reader-'+stage+'.json',r);recorded.add(stage);
    }
    const readSignal=async(stopping)=>{
      // Once stopped, the only possible publisher handoff is compensation or final closure.
      if(stopping){
        if(exists(pair+'reader-close-required-on-failure.json'))return {stage:'closed-on-failure'};
        if(exists(pair+'reader-close-required.json'))return {stage:'closed'};
        return {observable:false};
      }
      const {observation:o,charged,sharedVerified}=await snapshot();
      const signal={observable:true,observedAtMs:o.observedAtMs,unexpectedDebit:!sharedVerified||charged>9000,
        reserveAtRisk:!o.organizationActive||o.autoPurchasing||o.writerActive||
          o.availableCenticredits<100*(392+window.remainingSharedMargin)-charged};
      if(exists(pair+'reader-close-required-on-failure.json'))return {...signal,stage:'closed-on-failure'};
      if(exists(pair+'reader-close-required.json'))return {...signal,stage:'closed'};
      if(signal.unexpectedDebit||signal.reserveAtRisk)return signal;
      if(!recorded.has('funding-preflight')&&exists(pair+'reader-funding-preflight-required.json')){
        must(!o.readerActive&&charged===0&&o.running===0&&o.pending===0&&o.incomplete===0,'ENVIRONMENT_FAILURE:RECOVERY_FUNDING');
        await emit('funding-preflight',o,charged);
      }
      if(o.readerActive&&!recorded.has('enabled')){
        must(recorded.has('funding-preflight')&&exists(pair+'reader-enable-permitted.json')&&charged===0,'ENVIRONMENT_FAILURE:PREDECESSOR_NOT_CONTAINED');
        await emit('enabled',o,charged);
      }
      return signal;
    };
    await superviseReader({client,windowEndsAtMs:window.endsAtMs,compensateByMs:limit-setup.cleanupTailMs,pollMs:15000,wait:sleep,readSignal,closeAdmission,
      record:async(stage,o)=>{if(stage==='deadline-closed'){once(folder+'deadline-closed.json',{id,publicationId,observedAtMs:o.observedAtMs});return;}
        await emit(stage,o,await client.debitedSince(window.startsAtMs));},retire});
  }finally{
    // A fault even between arm and publisher admission is handled by Google.
    if(!retired)try{if(publicationId)await closeAdmission();}
    finally{try{if(stopAttested)await closeAndReadBack(client);}finally{await retire();}}
  }
}

const builder='gcr.io/cloud-builders/gcloud@sha256:9c2b896ca8d587726aaaad99c83ba8bcf3f7495d82ae574906ede11d87dc31d0';
const nativeFile='tools/qa/cxorbia-i3-reader-stop-google.mjs';
const checkout='/workspace/reader-control';
const node='/workspace/reader-node/bin/node';
const bootstrap=`import base64,hashlib,os,pathlib,shutil,subprocess,sys,urllib.request
run=lambda *args:subprocess.run(args,check=True)
head,generation,native=sys.argv[1:]
if not shutil.which("git"):
    run("apt-get","-qq","update")
    run("apt-get","-qq","install","-y","--no-install-recommends","git")
dest=pathlib.Path("/workspace/reader-node");dest.mkdir()
url="https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-24.22.3.tgz"
with urllib.request.urlopen(url,timeout=30) as response: data=response.read()
if hashlib.sha512(data).digest()!=base64.b64decode("KHsob+Fv9YerATvYujMbiyJqnRCvLtrcr/eTNqRqiOSGp97EOiRP1yP47+knGgQ/xnc3XY8xzkW587dlZzNqRA=="): raise RuntimeError("NODE_INTEGRITY")
tar=dest/"node.tgz";tar.write_bytes(data);run("tar","xzf",str(tar),"-C",str(dest),"--strip-components=1","package/bin/node")
root="/workspace/reader-control"
run("git","init","-q",root);os.chdir(root)
run("git","remote","add","origin","https://github.com/paulaosoriof86/demoCXOrbia.git")
run("git","fetch","--quiet","--no-tags","--depth=1","origin",head)
run("git","checkout","--quiet","--detach","FETCH_HEAD")
if subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip()!=head:raise RuntimeError("CONTROL_SHA")
run("/workspace/reader-node/bin/node","tools/qa/cxorbia-i3-reader-stop-google.mjs","--recipient",native,generation)`;

export function recoveryDefinition(head,generation,native='$BUILD_ID'){
  must(/^[a-f0-9]{40}$/.test(head)&&/^[1-9]\d*$/.test(generation)&&(native==='$BUILD_ID'||uuid(native)),'SOURCE_FAILURE:RECOVERY_DEFINITION');
  return {serviceAccount:'projects/'+project+'/serviceAccounts/'+operator,timeout:'3600s',options:{machineType:'E2_MEDIUM',logging:'CLOUD_LOGGING_ONLY'},
    tags:['cxorbia-dev-reader-stop-7f78a8fa'],substitutions:{_CXORBIA_CONTROL_SHA:head,_CXORBIA_SOURCE_SHA:source,_CXORBIA_SCOPE:'I3_READER_STOP_RECOVERY'},
    steps:[
      {id:'cxorbia-reader-recipient',name:builder,entrypoint:'python3',args:['-c',bootstrap,head,generation,native]},
      {id:'cxorbia-reader-stop-recovery',name:builder,entrypoint:node,dir:checkout,args:[nativeFile,'--watch',native,generation]}
    ]};
}
export function reviewedRecipient(job,head,generation){
  const matches=[job.id,'$BUILD_ID'].some(native=>{
    const expected=recoveryDefinition(head,generation,native);
    return recoveryBuildSpecDigest(job)===recoveryBuildSpecDigest(expected);
  });
  must(matches,'AUTH_FAILURE:UNREVIEWED_RECOVERY_BUILD');
  return verifiedRecipientResult(job,recoveryBuildSpecDigest(job));
}
async function command(args){
  const [mode,a,b,c]=args;
  if(mode==='--definition'){console.log(JSON.stringify(recoveryDefinition(a,b),null,2));return;}
  if(mode==='--verify-recipient'||mode==='--deposit-code'){
    must(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()===b,'AUTH_FAILURE:PROVISIONING_CONTROL_HEAD');
    must(uuid(a),'SOURCE_FAILURE:RECOVERY_BUILD_ID');
    const recipient=reviewedRecipient(describe(a),b,c);
    const setup=read(root+launchTag+'/recovery-custody.json#'+c),consent=new URL(recipient.consentUrl);
    must(setup.authorityBlob===grant&&consent.searchParams.get('client_id')===setup.oauthClientId&&
      consent.searchParams.get('redirect_uri')===setup.registeredRedirectUri,'AUTH_FAILURE:RECOVERY_ISSUER_CLIENT');
    if(mode==='--verify-recipient'){console.log(JSON.stringify(recipient));return;}
    // getpass reads the user's private terminal and suppresses echo. Only the
    // PKCE code is entered; the access/refresh tokens are issued in Cloud Build.
    must(process.stdin.isTTY===true,'AUTH_FAILURE:PRIVATE_TERMINAL_REQUIRED');
    const callback=new URL(execFileSync('python3',['-c','from getpass import getpass,GetPassWarning; import warnings; warnings.simplefilter("error",GetPassWarning); print(getpass("Make OAuth callback (hidden): "))'],
      {encoding:'utf8',stdio:['inherit','pipe','inherit']}).trim());
    const target=new URL(setup.registeredRedirectUri),state=callback.searchParams.get('state'),code=callback.searchParams.get('code');
    must(!callback.username&&!callback.password&&!callback.hash&&callback.origin===target.origin&&callback.pathname===target.pathname&&
      state===consent.searchParams.get('state')&&code,'AUTH_FAILURE:RECOVERY_CALLBACK');
    const now=Date.now(),sealed=await sealRecoveryEnvelope(recipient,{buildId:a,zone:'eu2.make.com',organizationId:4090072,
      source,kind:'authorization_code',scopes:consent.searchParams.get('scope').split(' '),issuedAtMs:now,expiresAtMs:now+300000,state,code});
    const name=cli(['secrets','versions','add',secret,'--data-file=-','--format=value(name)'],JSON.stringify(sealed));
    must(name.endsWith('/secrets/'+secret+'/versions/'+setup.secretVersion),'PERSISTENCE_FAILURE:RECOVERY_SECRET_VERSION');
    console.log('ENCRYPTED_AUTHORIZATION_CODE_DEPOSITED');return;
  }
  return main(args);
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  command(process.argv.slice(2)).catch(error=>{
    const safe=/^(?:AUTH_FAILURE|ENVIRONMENT_FAILURE|PROVIDER_FAILURE|PERSISTENCE_FAILURE|SOURCE_FAILURE|MAPPING_FAILURE|RELEASE_COMPOSITION_FAILURE):[A-Z0-9_]+$/;
    console.error(safe.test(error.message)?error.message:'ENVIRONMENT_FAILURE:NATIVE_READER_RECOVERY');
    process.exitCode=1;
  });
}
