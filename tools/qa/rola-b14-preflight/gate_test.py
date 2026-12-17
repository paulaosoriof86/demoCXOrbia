from owner_gate import check,admit,sha,read
import time,json
m,j=check()
p=dict(makeScenarioGet=json.loads(read("metadata.json")),jobAbsent=True,saAbsent=True,template=j,jobReadbackNormalized=j,ready=True,uid='LAB',generation=1,jobResource=m['resource'],caller=m['invoker'],metadataSha256=sha(read('metadata.json')),manifestSha256=sha(read('manifest.json')),checkedUnix=int(time.time()),expiresUnix=int(time.time())+890,exclusive=True,unused=True,baselineIntact=True,noOverrides=True,noOtherGrants=True,journalLocked=True,upperMicroUSD=dict(prior=0,build=0,run=17100,network=0,make=0,other=0,**{'import':0}))
p['costEvidence']={k:dict(operation=m['operation'],category=k,microUSD=v,verified=True,ref='LAB-'+k)
 for k,v in p['upperMicroUSD'].items()}
p['loggingPolicy']=dict(authority='PORT-ORD-CX-20261216-ROLA-P0-01/USD5-20261216',
 job=m['resource'],operation=m['operation'],residual='PLATFORM_LOGGING_ONLY',
 reconcile='EXECUTION_UID_AND_JOURNAL',lateOverrun='ALERT_DIRECTION_BLOCK_REPLAY',
 journalRef='LAB-prior',forecastRef='LAB-forecast',expectedMicroUSD=1000,reserveMicroUSD=4982900)
admit(p,True);admit(p)
for delta in [dict(makeScenarioGet={**p["makeScenarioGet"],"connections":[]}),dict(expiresUnix=1),dict(unused=False),dict(noOverrides=False),dict(ready=False),dict(caller='other'),dict(journalLocked=False),dict(generation=2),dict(jobReadbackNormalized={})]:
 try:admit({**p,**delta})
 except ValueError:continue
 raise AssertionError(delta)

from copy import deepcopy
def altered(**amounts):
 q=deepcopy(p)
 for k,v in amounts.items():
  q['upperMicroUSD'][k]=q['costEvidence'][k]['microUSD']=v
 q['loggingPolicy']['reserveMicroUSD']=5000000-sum(q['upperMicroUSD'].values())
 return q
def policy(**fields):
 return {**p,'loggingPolicy':{**p['loggingPolicy'],**fields}}
bad=[altered(run=17099),altered(prior=4982900),altered(prior=4982901),altered(prior=-1),
 altered(prior=True),altered(build=1),altered(network=1),altered(make=1),
 policy(reserveMicroUSD=4982899),policy(reserveMicroUSD=4982901),
 policy(expectedMicroUSD=4982901),policy(expectedMicroUSD=-1),policy(expectedMicroUSD=True),
 policy(residual='ALL'),policy(reconcile=''),policy(journalRef='other'),policy(lateOverrun=''),
 policy(authority='USD1'),policy(forecastRef=' '),policy(operation='other'),policy(job='other'),
 {**p,'meterVerified':True},{**p,'meterVerified':False}]
for category in p['upperMicroUSD']:
 for key in ('costEvidence','upperMicroUSD'):
  q=deepcopy(p);del q[key][category];bad.append(q)
 for field,value in [('ref',''),('verified',False),('microUSD',42),('operation','other'),('category','wrong')]:
  q=deepcopy(p);q['costEvidence'][category][field]=value;bad.append(q)
for mode in (True,False):
 for q in (altered(prior=1000000,other=2000),policy(expectedMicroUSD=4982900)):
  admit(q,mode)
 for q in bad:
  try:admit(q,mode)
  except ValueError:continue
  raise AssertionError('accepted invalid economics')
print('gate LAB: 6 positive, 9 non-economic negatives,',2*len(bad),'economic negatives')
