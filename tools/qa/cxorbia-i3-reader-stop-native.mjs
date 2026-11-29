// Control-only transport for the independent Google recovery execution.
// The product and paired publisher never receive the Make credential.
import {createHash, generateKeyPairSync, privateDecrypt, constants, createDecipheriv, createPrivateKey, createPublicKey, randomBytes} from 'node:crypto';

const reader=10200465, writer=10199316, org=4090072;
const scenario='/api/v2/scenarios/'+reader;
const api='https://eu2.make.com';
const must=(condition,code)=>{if(!condition)throw Error(code);};
import {E10} from '../release/cxorbia-i3-e10-rules-contract.mjs';
const scopeSha=E10.source;
const sha=data=>createHash('sha256').update(data).digest('hex');
const idPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const granted=['organizations:read','scenarios:read','scenarios:write'];

// Only the selected process has the private key. A second build with the
// same Google principal can at most read an envelope for the first key.
export function newRecoveryRecipient(buildId,pem) {
  must(idPattern.test(buildId),'SOURCE_FAILURE:RECOVERY_BUILD_ID');
  const privateKey=pem?createPrivateKey(pem):generateKeyPairSync('rsa',{modulusLength:3072}).privateKey;
  const publicKey=createPublicKey(privateKey).export({type:'spki',format:'pem'});
  const keyId=sha(publicKey),binding=Buffer.from([scopeSha,buildId,keyId].join('/'));
  return {buildId,keyId,publicKey,open(envelope,now=Date.now()){
    must(envelope?.buildId===buildId && envelope.keyId===keyId && envelope.version===1,
      'AUTH_FAILURE:RECOVERY_RECIPIENT');
    let clear,wrappedKey;
    try{
      wrappedKey=privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash:'sha256',oaepLabel:binding},Buffer.from(envelope.wrappedKey,'base64'));
      const decipher=createDecipheriv('aes-256-gcm',wrappedKey,Buffer.from(envelope.iv,'base64'));
      decipher.setAAD(binding);
      decipher.setAuthTag(Buffer.from(envelope.tag,'base64'));
      clear=Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext,'base64')),decipher.final()]);
      const auth=JSON.parse(clear.toString('utf8'));
      must(auth.buildId===buildId && auth.zone==='eu2.make.com' && auth.organizationId===org &&
        auth.source===scopeSha && Array.isArray(auth.scopes) &&
        JSON.stringify([...auth.scopes].sort())===JSON.stringify(granted) &&
        Number.isSafeInteger(auth.issuedAtMs) && Number.isSafeInteger(auth.expiresAtMs) &&
        auth.issuedAtMs<=now && auth.expiresAtMs>now && auth.expiresAtMs-auth.issuedAtMs<=300000 &&
        auth.kind==='authorization_code' && typeof auth.code==='string' && auth.code.length>0 && typeof auth.state==='string' && auth.state.length>0,
        'AUTH_FAILURE:RECOVERY_ENVELOPE_POLICY');
      return auth;
    }catch{throw Error('AUTH_FAILURE:RECOVERY_ENVELOPE');}
    finally{clear?.fill(0);wrappedKey?.fill(0);}
  }};
}

// The access and refresh tokens are first issued inside this native process.
export function prepareRecoveryConsent(clientId,redirectUri,fetchImpl=fetch,clock=Date.now,local={}){
  const redirect=new URL(redirectUri);
  must(typeof clientId==='string'&&clientId.length>0&&
    (redirect.protocol==='https:'||(redirect.protocol==='http:'&&['127.0.0.1','[::1]'].includes(redirect.hostname)))&&
    !redirect.username&&!redirect.password&&!redirect.hash,'AUTH_FAILURE:RECOVERY_OAUTH_CLIENT');
  const verifier=local.verifier??randomBytes(48).toString('base64url'),state=local.state??randomBytes(32).toString('base64url');
  const scopes=granted.join(' '),url=new URL('https://www.make.com/oauth/v2/authorize');
  url.search=new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope:scopes,
    state,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
  return {url:url.href,async exchange(envelope,hardEnd){
    must(envelope.kind==='authorization_code'&&envelope.state===state&&envelope.expiresAtMs>clock(),'AUTH_FAILURE:RECOVERY_CONSENT_STATE');
    const response=await fetchImpl('https://www.make.com/oauth/v2/token',{method:'POST',redirect:'error',
      signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},
      body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,redirect_uri:redirectUri,code:envelope.code,code_verifier:verifier})});
    must(response.ok,'AUTH_FAILURE:RECOVERY_CODE_EXCHANGE');
    const result=await response.json(),issuedAtMs=clock();
    const auth={kind:'oauth',clientId,issuedAtMs,expiresAtMs:Math.min(hardEnd,issuedAtMs+3600000),accessToken:result.access_token,
      refreshToken:result.refresh_token,accessExpiresAtMs:issuedAtMs+Number(result.expires_in)*1000};
    const narrow=result.scope===undefined||typeof result.scope==='string'&&
      JSON.stringify(result.scope.trim().split(/\s+/).sort())===JSON.stringify(granted);
    if(!narrow||String(result.token_type).toLowerCase()!=='bearer'||!auth.accessToken||!auth.refreshToken||
        !Number.isFinite(auth.accessExpiresAtMs)||auth.accessExpiresAtMs<=issuedAtMs){
      if(auth.refreshToken&&auth.accessToken)await revokeRecoveryOAuth(auth,fetchImpl);
      else for(const [hint,token] of [['access_token',auth.accessToken],['refresh_token',auth.refreshToken]]){
        if(typeof token!=='string'||!token.length)continue;
        const revoked=await fetchImpl('https://www.make.com/oauth/v2/revoke',{method:'POST',redirect:'error',
          signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/x-www-form-urlencoded'},
          body:new URLSearchParams({client_id:clientId,token,token_type_hint:hint})});
        must(revoked.ok,'AUTH_FAILURE:RECOVERY_ISSUER_REVOKE');
      }
      throw Error('AUTH_FAILURE:RECOVERY_ISSUED_SCOPE');
    }
    return auth;
  }};
}

function query(path,params){
  const q=new URLSearchParams(params);
  return path+(q.size?'?'+q:'');
}
const fields=(...names)=>names.map(n=>['cols[]',n]);

// No generic URL, method or target is provided to a caller. For GETs that
// return execution metadata, only an empty/nonempty result leaves the process.
export function createReaderRecoveryTransport(accessToken,fetchImpl=fetch,clock=Date.now) {
  const call=async(method,path)=>{
    const res=await fetchImpl(api+path,{method,headers:{Authorization:'Bearer '+await accessToken(),Accept:'application/json'},
      redirect:'error',signal:AbortSignal.timeout(10000)});
    must(res.status===200,'PROVIDER_FAILURE:MAKE_READER_CONTROL_HTTP_'+res.status);
    return res.json();
  };
  async function scenarioState(id,columns){
    const body=await call('GET',query('/api/v2/scenarios/'+id,fields('id','isActive',...columns)));
    must(body.scenario?.id===id && typeof body.scenario.isActive==='boolean','MAPPING_FAILURE:MAKE_SCENARIO_STATE');
    return body.scenario;
  }
  async function activeExecution(status){
    const body=await call('GET',query(scenario+'/logs',[['displayStatus',status],['pg[limit]','1']]));
    must(Array.isArray(body.scenarioLogs),'MAPPING_FAILURE:MAKE_EXECUTION_CENSUS');
    return body.scenarioLogs.length;
  }
  return {
    async debitedSince(startMs){
      must(Number.isSafeInteger(startMs) && startMs<=clock(),'MAPPING_FAILURE:MAKE_METER_START');
      const body=await call('GET',query(scenario+'/logs',[['from',String(startMs)],['pg[limit]','100'],['pg[offset]','0'],['showCheckRuns','true']]));
      must(Array.isArray(body.scenarioLogs) && body.scenarioLogs.length<100 && !body.pg?.last,'MAPPING_FAILURE:MAKE_WINDOW_LOGS_INCOMPLETE');
      let total=0;
      for(const row of body.scenarioLogs){
        if(row.type==='modify')continue;
        const amount=row.centicredits;
        must((typeof amount==='number'||typeof amount==='string'&&/^[0-9]+$/.test(amount))&&
          Number.isSafeInteger(Number(amount))&&Number(amount)>=0,'MAPPING_FAILURE:MAKE_READER_DEBIT_UNOBSERVED');
        total+=Number(amount);
      }
      must(Number.isSafeInteger(total),'MAPPING_FAILURE:MAKE_READER_DEBIT_UNOBSERVED');
      return total;
    },
    async observe(){
      const [r,w,running,waiting,meter]=await Promise.all([
        scenarioState(reader,['scheduling','hookId','iswaiting','dlqCount']),
        scenarioState(writer,[]),activeExecution('RUNNING'),activeExecution('WAITING'),
        call('GET','/api/v2/organizations/'+org)
      ]);
      // An installed hook has a separate ingress queue. The authorized
      // scenario is on-demand and has none. An unknown shape blocks release.
      must(r.scheduling?.type==='on-demand' && r.hookId===null && typeof r.iswaiting==='boolean' &&
        Number.isSafeInteger(r.dlqCount) && r.dlqCount>=0,'MAPPING_FAILURE:MAKE_ON_DEMAND_QUEUE');
      const o=meter.organization;
      must(o?.id===org && o.zone==='eu2.make.com' && typeof o.isPaused==='boolean' && typeof o.autoPurchasingActivated==='boolean' &&
        /^[0-9]+$/.test(String(o.unusedCenticredits)) && Number.isSafeInteger(Number(o.unusedCenticredits)),
        'MAPPING_FAILURE:MAKE_ORGANIZATION_METER');
      return {readerId:reader,writerId:writer,organizationId:org,readerActive:r.isActive,writerActive:w.isActive,
        running,waiting,incomplete:r.dlqCount,pending:Math.max(waiting,Number(r.iswaiting)),
        autoPurchasing:o.autoPurchasingActivated,organizationActive:!o.isPaused,
        availableCenticredits:Number(o.unusedCenticredits),observedAtMs:clock()};
    },
    async stop(){
      const path=scenario+'/stop';
      const body=await call('POST',path);
      must(body.scenario?.id===reader && body.scenario.isActive===false,'PROVIDER_FAILURE:MAKE_STOP_ACK');
      return {method:'POST',path,status:200,scenarioId:reader,isActive:false,observedAtMs:clock()};
    }
  };
}

export async function closeAndReadBack(client){
  const stop=await client.stop(), observation=await client.observe();
  must(observation.readerActive===false && observation.running===0 && observation.pending===0 &&
    observation.incomplete===0,'PROVIDER_FAILURE:MAKE_READER_NOT_DRAINED');
  return {stop,independentReadback:{method:'GET',readerId:reader,isActive:false,
    running:observation.running,pending:observation.pending,incomplete:observation.incomplete,observedAtMs:observation.observedAtMs},observation};
}

// A provider response to /revoke is deliberately idempotent. Verify both the
// access denial and the refresh rejection. If a refresh unexpectedly succeeds,
// revoke the returned credentials too and retain a failure for recovery.
export async function revokeRecoveryOAuth(auth,fetchImpl=fetch){
  must(auth.kind==='oauth' && auth.clientId && auth.accessToken && auth.refreshToken,'AUTH_FAILURE:RECOVERY_OAUTH_BINDING');
  const issuer='https://www.make.com/oauth/v2/';
  const post=(action,data)=>{
    const body=new URLSearchParams({...data,client_id:auth.clientId});
    const headers={Accept:'application/json','Content-Type':'application/x-www-form-urlencoded'};
    if(auth.clientSecret)headers.Authorization='Basic '+Buffer.from(auth.clientId+':'+auth.clientSecret).toString('base64');
    return fetchImpl(issuer+action,{method:'POST',body,headers,redirect:'error',signal:AbortSignal.timeout(10000)});
  };
  const revoke=async(token,hint)=>{
    const r=await post('revoke',{token,token_type_hint:hint});
    must(r.ok,'AUTH_FAILURE:RECOVERY_ISSUER_REVOKE');
  };
  await revoke(auth.refreshToken,'refresh_token');
  await revoke(auth.accessToken,'access_token');
  const test=await post('token',{grant_type:'refresh_token',refresh_token:auth.refreshToken});
  const result=await test.json();
  if(test.ok){
    if(typeof result.refresh_token==='string')await revoke(result.refresh_token,'refresh_token');
    if(typeof result.access_token==='string')await revoke(result.access_token,'access_token');
    throw Error('AUTH_FAILURE:RECOVERY_REFRESH_STILL_USABLE');
  }
  must(test.status===400 && result?.error==='invalid_grant','AUTH_FAILURE:RECOVERY_REFRESH_REVOCATION_UNVERIFIED');
  const read=await fetchImpl(api+query(scenario,fields('id','isActive')),{method:'GET',headers:{Authorization:'Bearer '+auth.accessToken},
    redirect:'error',signal:AbortSignal.timeout(10000)});
  must(read.status===401,'AUTH_FAILURE:RECOVERY_ACCESS_REVOCATION_UNVERIFIED');
  return {issuer:'www.make.com',refreshRejected:'invalid_grant',readStatus:401};
}

// Used by the existing native journal consumer. If telemetry disappears or
// no fresh operator observation arrives, this process closes the reader itself.
// Closing admission and stopping Make are attempted independently.
export async function superviseReader({client,windowEndsAtMs,compensateByMs,clock=Date.now,
  pollMs=3000,wait,readSignal,closeAdmission,record,retire}){
  must(Number.isSafeInteger(windowEndsAtMs)&&Number.isSafeInteger(compensateByMs)&&
    Number.isSafeInteger(pollMs)&&pollMs>0&&pollMs<=15000&&windowEndsAtMs>clock()&&windowEndsAtMs-clock()<=900000&&compensateByMs>windowEndsAtMs,
    'AUTH_FAILURE:RECOVERY_DEADLINES');
  let proof,stopping=false,closed=false,admissionClosed=false,lastPhase;
  try{
    while(clock()<compensateByMs){
      let phase;
      try{phase=await readSignal(stopping||clock()>=windowEndsAtMs);}catch{phase={observable:false};}
      stopping=stopping||clock()>=windowEndsAtMs||!phase?.observable||
        !Number.isSafeInteger(phase.observedAtMs)||phase.observedAtMs>clock()||clock()-phase.observedAtMs>30000||
        phase.unexpectedDebit!==false||phase.reserveAtRisk!==false||
        ['closed','closed-on-failure'].includes(phase.stage);
      if(stopping){
        if(!admissionClosed)try{await closeAdmission();admissionClosed=true;}catch{/* Still stop the provider. */}
        if(!closed){
          try{proof=await closeAndReadBack(client);closed=true;}catch{/* Recheck until compensation deadline. */}
        }
        if(closed&&admissionClosed){
          const stage=phase?.stage;
          if(['closed','closed-on-failure'].includes(stage)){
            // Fetch again after the publisher's request. Old observations
            // cannot satisfy its minimum timestamp.
            let obs=await client.observe();
            if(obs.readerActive){
              closed=false;
              proof=await closeAndReadBack(client);
              closed=true;
              obs=proof.observation;
            }
            must(!obs.readerActive&&!obs.writerActive&&obs.running===0&&obs.pending===0&&obs.incomplete===0,
              'PROVIDER_FAILURE:MAKE_READER_DRAIN_READBACK');
            await record(stage,obs,proof);
            return {stage,closed:true};
          }
          if(lastPhase!=='deadline-closed'){await record('deadline-closed',proof.observation,proof);lastPhase='deadline-closed';}
        }
      }
      const next=closed?compensateByMs:Math.min(windowEndsAtMs,compensateByMs);
      await wait(Math.max(1,Math.min(pollMs,next>clock()?next-clock():compensateByMs-clock())));
    }
    must(closed&&admissionClosed,'PROVIDER_FAILURE:INDEPENDENT_READER_CLOSURE');
    return {stage:'deadline-closed',closed:true};
  }finally{
    // The native timer above performs closure on loss of Work. This covers
    // errors in the native process after the timer starts, including GCS errors.
    try{
      if(!admissionClosed)await closeAdmission();
    }finally{
      try{if(!closed)await closeAndReadBack(client);}finally{await retire();}
    }
  }
}

// Seal in the independent provisioning context only after authenticating the
// exact native build, its executable, and its printed recipient fingerprint.
// Secret Manager receives this ciphertext, never the issuer credential.
export async function sealRecoveryEnvelope(recipient,credential){
  const {randomBytes,publicEncrypt,createCipheriv}=await import('node:crypto');
  must(idPattern.test(recipient.buildId)&&recipient.buildId===credential.buildId&&sha(recipient.publicKey)===recipient.keyId,
    'AUTH_FAILURE:RECOVERY_PUBLIC_RECIPIENT');
  const binding=Buffer.from([scopeSha,recipient.buildId,recipient.keyId].join('/'));
  const key=randomBytes(32),iv=randomBytes(12),clear=Buffer.from(JSON.stringify(credential));
  try{
    const wrappedKey=publicEncrypt({key:recipient.publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256',oaepLabel:binding},key);
    const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(binding);
    const ciphertext=Buffer.concat([cipher.update(clear),cipher.final()]);
    return {version:1,buildId:recipient.buildId,keyId:recipient.keyId,wrappedKey:wrappedKey.toString('base64'),
      iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
  }finally{key.fill(0);clear.fill(0);}
}
