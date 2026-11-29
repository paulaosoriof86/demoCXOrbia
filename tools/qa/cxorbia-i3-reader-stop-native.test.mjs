import {test} from 'node:test';
import assert from 'node:assert/strict';
import {newRecoveryRecipient,sealRecoveryEnvelope,prepareRecoveryConsent,createReaderRecoveryTransport,closeAndReadBack,revokeRecoveryOAuth} from './cxorbia-i3-reader-stop-native.mjs';

const buildId='4d233f89-3fe3-4042-ac9f-ca1b2b99dbd8';
import {E10} from '../release/cxorbia-i3-e10-rules-contract.mjs';
const source=E10.source;
const json=(data,status=200)=>({status,ok:status>=200&&status<300,json:async()=>structuredClone(data)});

test('encrypted recovery material remains unusable to another execution of the same runner',async()=>{
  const recipient=newRecoveryRecipient(buildId),other=newRecoveryRecipient(buildId),now=Date.now();
  const base={kind:'authorization_code',source,buildId,zone:'eu2.make.com',organizationId:4090072,
    scopes:['scenarios:read','organizations:read','scenarios:write'],issuedAtMs:now-1000,expiresAtMs:now+1000,code:'synthetic-authorization-code',state:'fixture-state'};
  const envelope=await sealRecoveryEnvelope(recipient,base);
  assert.equal(recipient.open(envelope,now).buildId,buildId);
  assert.throws(()=>other.open(envelope,now),/RECOVERY_RECIPIENT/);
  assert.throws(()=>other.open({...envelope,keyId:other.keyId},now),/AUTH_FAILURE/);
  for(const change of [{scopes:[...base.scopes,'hooks:write']},{expiresAtMs:now-1},{issuedAtMs:now-3600000},{kind:'pat'},{zone:'eu1.make.com'}]){
    const invalid=await sealRecoveryEnvelope(recipient,{...base,...change});
    assert.throws(()=>recipient.open(invalid,now),/AUTH_FAILURE/);
  }
});

function controlProvider(change={}){
  const writes=[],reads=[];
  const client=createReaderRecoveryTransport(async()=>'fixture',async(input,opts)=>{
    const url=new URL(input);assert.equal(url.origin,'https://eu2.make.com');assert.equal(opts.redirect,'error');
    if(opts.method==='POST'){writes.push(url.pathname);assert.equal(url.pathname,'/api/v2/scenarios/10200465/stop');
      return json({scenario:{id:10200465,isActive:false,...change.ack}},change.status??200);}
    reads.push(url.pathname+url.search);
    if(url.pathname.endsWith('/logs')){const state=url.searchParams.get('displayStatus');
      assert.ok(['RUNNING','WAITING'].includes(state));return json({scenarioLogs:change[state]??[]});}
    if(url.pathname.endsWith('/organizations/4090072'))return json({organization:{id:4090072,zone:'eu2.make.com',isPaused:false,autoPurchasingActivated:false,unusedCenticredits:'182400',...change.meter}});
    if(url.pathname.endsWith('/10199316'))return json({scenario:{id:10199316,isActive:false}});
    assert.equal(url.pathname,'/api/v2/scenarios/10200465');
    return json({scenario:{id:10200465,isActive:false,hookId:null,iswaiting:false,scheduling:{type:'on-demand'},dlqCount:0,...change.reader}});
  });
  return {client,writes,reads};
}

test('inactive reader stop is followed by separate state, running, waiting, writer and meter observations',async()=>{
  const p=controlProvider();const proof=await closeAndReadBack(p.client);
  assert.equal(proof.stop.scenarioId,10200465);assert.equal(proof.independentReadback.method,'GET');assert.equal(proof.observation.availableCenticredits,182400);
  assert.equal(p.reads.length,5);assert.deepEqual(p.writes,['/api/v2/scenarios/10200465/stop']);
});

test('unknown queues, active executions, provider rejection or wrong target never issue a clean stop receipt',async()=>{
  for(const changed of [{RUNNING:[{}]},{WAITING:[{}]},{reader:{dlqCount:1}},{reader:{iswaiting:true}},{reader:{hookId:123}},
    {reader:{hookId:undefined}},{reader:{isActive:true}},{ack:{id:10199316}},{status:409},{meter:{unusedCenticredits:undefined}}]){
    const p=controlProvider(changed);await assert.rejects(closeAndReadBack(p.client));assert.equal(p.writes.length,1);
  }
});

test('issuer verification requires both the refresh grant rejection and a denied Make resource read',async()=>{
  const auth={kind:'oauth',clientId:'fixture-client',accessToken:'fixture-access',refreshToken:'fixture-refresh'};
  async function verify(refresh,access=401){
    const removed=[];
    const run=revokeRecoveryOAuth(auth,async (url,opts)=>{
      assert.equal(opts.redirect,'error');
      if(url==='https://www.make.com/oauth/v2/revoke'){removed.push(opts.body.get('token'));return json({});}
      if(url==='https://www.make.com/oauth/v2/token')return refresh;
      assert.equal(new URL(url).pathname,'/api/v2/scenarios/10200465');return json({},access);
    });
    return {run,removed};
  }
  const good=await verify(json({error:'invalid_grant'},400));assert.equal((await good.run).readStatus,401);
  for(const status of [200,403,503]){const p=await verify(json({error:'invalid_grant'},400),status);await assert.rejects(p.run,/REVOCATION_UNVERIFIED/);}
  const retry=await verify(json({access_token:'fixture-new-access',refresh_token:'fixture-new-refresh'}));await assert.rejects(retry.run,/STILL_USABLE/);
  assert.deepEqual(retry.removed,['fixture-refresh','fixture-access','fixture-new-refresh','fixture-new-access']);
});

test('a disconnected operator causes deadline closure before the native rollback request arrives',async()=>{
  const {superviseReader}=await import('./cxorbia-i3-reader-stop-native.mjs');
  let now=1000,signals=0,retired=false,grant=true;const p=controlProvider(),stages=[];
  const done=await superviseReader({client:p.client,windowEndsAtMs:10000,compensateByMs:20000,clock:()=>now,wait:async ms=>{now+=ms;},
    readSignal:async()=>{signals++;if(signals===1)throw Error('disconnected');
      return {observable:true,observedAtMs:now,unexpectedDebit:false,reserveAtRisk:false,stage:'closed-on-failure'};},
    closeAdmission:async()=>{grant=false;},record:async(stage)=>{assert.equal(grant,false);stages.push(stage);},retire:async()=>{retired=true;}});
  assert.equal(done.stage,'closed-on-failure');assert.deepEqual(stages,['deadline-closed','closed-on-failure']);assert.equal(p.writes.length,1);assert.equal(retired,true);
});

test('an expired operational deadline stops the reader while the longer recovery period remains available',async()=>{
  const {superviseReader}=await import('./cxorbia-i3-reader-stop-native.mjs');
  let now=1000,at;const p=controlProvider(),stages=[];
  const done=await superviseReader({client:p.client,windowEndsAtMs:7000,compensateByMs:16000,clock:()=>now,wait:async ms=>{now+=ms;},
    readSignal:async()=>({observable:true,observedAtMs:now,unexpectedDebit:false,reserveAtRisk:false}),
    closeAdmission:async()=>{at=now;},record:async(stage)=>stages.push(stage),retire:async()=>{}});
  assert.equal(at,7000);assert.equal(done.closed,true);assert.deepEqual(stages,['deadline-closed']);assert.equal(now,16000);
});


test('the authorization code is exchanged inside the native recipient with the matching PKCE verifier and exact scopes',async()=>{
  const {createHash}=await import('node:crypto');
  let calls=0;
  const c=prepareRecoveryConsent('fixture-client','http://127.0.0.1:8200/callback',async(url,req)=>{
    calls++;assert.equal(url,'https://www.make.com/oauth/v2/token');
    assert.equal(createHash('sha256').update(req.body.get('code_verifier')).digest('base64url'),expected.searchParams.get('code_challenge'));
    return json({token_type:'Bearer',access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:300,scope:expected.searchParams.get('scope')});
  },()=>1000);
  const expected=new URL(c.url);
  assert.equal(expected.searchParams.get('scope'),'organizations:read scenarios:read scenarios:write');
  const input={kind:'authorization_code',code:'fixture-code',state:expected.searchParams.get('state'),expiresAtMs:2000};
  await assert.rejects(c.exchange({...input,state:'foreign'},30000),/CONSENT_STATE/);
  const a=await c.exchange(input,30000);assert.equal(calls,1);assert.equal(a.issuedAtMs,1000);assert.equal(a.expiresAtMs,30000);
});

test('a recovered meter cannot cancel a previous cut-off when the first STOP fails',async()=>{
  const {superviseReader}=await import('./cxorbia-i3-reader-stop-native.mjs');
  let now=1000,stops=0;
  const provider=controlProvider(),states=[];
  const result=await superviseReader({client:{...provider.client,stop:async()=>{
    if(++stops===1)throw Error('transient');
    return provider.client.stop();}},windowEndsAtMs:20000,compensateByMs:30000,
    clock:()=>now,wait:async delay=>{now+=delay;},readSignal:async stopping=>{
      states.push(stopping);return {observable:true,observedAtMs:now,unexpectedDebit:states.length===1,
        reserveAtRisk:false,stage:states.length===3?'closed-on-failure':undefined};
    },closeAdmission:async()=>{},record:async()=>{},retire:async()=>{}});
  assert.equal(result.stage,'closed-on-failure');assert.deepEqual(states,[false,true,true]);assert.equal(stops,2);
});

test('reader window accounting accepts integer units and rejects missing or incomplete coverage',async()=>{
  const amounts=[{status:1,centicredits:'300'},{status:1,centicredits:300},{type:'modify'}];
  const run=(rows,pg={})=>createReaderRecoveryTransport(async()=>'fixture',async href=>{
    const u=new URL(href);assert.equal(u.searchParams.get('showCheckRuns'),'true');
    assert.equal(u.searchParams.get('pg[offset]'),'0');return json({scenarioLogs:rows,pg});
  },()=>1000).debitedSince(0);
  assert.equal(await run(amounts),600);
  for(const amount of [null,undefined,'1.5',-2,'',true])await assert.rejects(run([{centicredits:amount}]),/UNOBSERVED/);
  await assert.rejects(run(amounts,{last:'another-page'}),/INCOMPLETE/);
});
