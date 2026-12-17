"""Local gate for the original CX owner. No dispatch or IAM capability."""
import json,hashlib,subprocess,base64,pathlib,sys
P=pathlib.Path(__file__).parent
def require(b):
 if not b: raise ValueError("HOLD")
def sha(b):return hashlib.sha256(b).hexdigest()
def read(name):return (P/name).read_bytes()
def check():
 m=json.loads(read('manifest.json'))
 for k,v in m['files'].items():
  require(len(read(k))==v['bytes'] and sha(read(k))==v['sha256'])
 j=json.loads(read('job.json'))
 t=j['template']; s=t['template']; c,=s['containers']
 require(t['taskCount']==t['parallelism']==1 and s['timeout']=='60s' and s['maxRetries']==0)
 require(c['image']==m['image'] and c['command']==['/usr/local/bin/node'])
 require(c['resources']=={'limits':{'cpu':'1','memory':'512Mi'}})
 require(s['serviceAccount']==m['runtime'])
 require(set(c)=={'args','image','command','resources'})
 args=c['args']
 require(args[:5]==['--permission','--no-addons','--disable-proto=throw','--input-type=module','--eval'])
 require(len(args)==9 and args[5]==read('verify.mjs').decode() and args[6]=='--')
 require(base64.b64decode(args[7])==read('metadata.json') and args[8]==sha(read('metadata.json')))
 return m,j
def lab():
 m,j=check()
 args=j['template']['template']['containers'][0]['args']
 env=dict(CLOUD_RUN_JOB=m['job'],CLOUD_RUN_EXECUTION=m['job']+'-lab',CLOUD_RUN_TASK_INDEX='0',CLOUD_RUN_TASK_COUNT='1',CLOUD_RUN_TASK_ATTEMPT='0')
 def run(a,e):
  return subprocess.run([__import__('shutil').which('node'),*a],env=e,capture_output=True,timeout=5)
 pos=run(args,env)
 require(pos.returncode==0)
 print(pos.stdout.decode().strip())
 for key in env:require(run(args,{**env,key:'x'}).returncode!=0)
 require(run(args[:-1]+['0'*64],env).returncode!=0)
 for k,v in [('id',1),('teamId',1),('isActive',True),('lastEdit','wrong')]:
  data=json.loads(read('metadata.json'));data['scenario'][k]=v;b=json.dumps(data).encode()
  require(run(args[:-2]+[base64.b64encode(b).decode(),sha(b)],env).returncode!=0)
 print('LAB PASS 1 positive 10 negative')
def admit(proof,precreate=False):
 m,j=check()
 # Evidence must be independently obtained and authenticated by registry-v2.
 # This check never grants approval or substitutes for registry validation.
 import time
 if precreate:require(proof["jobAbsent"] is True and proof["saAbsent"] is True and proof["template"]==j)
 else:require(proof['jobReadbackNormalized']==j and proof['ready'] is True and proof['uid'] and proof['generation']==1)
 require(proof['jobResource']==m['resource'] and proof['caller']==m['invoker'])
 require(proof['metadataSha256']==sha(read('metadata.json')) and proof['manifestSha256']==sha(read('manifest.json')))
 raw=proof['makeScenarioGet']
 live={k:raw[k] for k in ('scenario','trigger','interface')}
 live['modules']=[{k:item[k] for k in ('id','module','version')} for item in raw['modules']]
 live['connections']=[{k:item[k] for k in ('id','status','usedByModules','app')} for item in raw['connections']]
 require(live==json.loads(read('metadata.json')))
 now=time.time()
 require(0<=now-proof['checkedUnix']<=60 and proof['checkedUnix']<=now<proof['expiresUnix']<=proof['checkedUnix']+900)
 for k in ['exclusive','unused','baselineIntact','noOverrides','noOtherGrants','journalLocked']:
  require(proof[k] is True)
 # Only platform Logging has residual uncertainty. MSP authenticates
 # the journal, tariff evidence and scoped receipts before either phase.
 require('meterVerified' not in proof)
 costs=proof['upperMicroUSD']
 require(set(costs)=={'prior','import','build','run','network','make','other'})
 require(all(type(x)==int and x>=0 for x in costs.values()))
 require(costs['run']>=17100 and costs['build']==costs['make']==costs['network']==0)
 evidence=proof['costEvidence']
 require(set(evidence)==set(costs))
 for key,amount in costs.items():
  record=evidence[key]
  require(record['operation']==m['operation'] and record['category']==key)
  require(type(record['microUSD'])==int and record['microUSD']==amount)
  require(record['verified'] is True and isinstance(record['ref'],str) and record['ref'].strip())
 policy=proof['loggingPolicy']
 require(policy['authority']=='PORT-ORD-CX-20261216-ROLA-P0-01/USD5-20261216')
 require(policy['job']==m['resource'] and policy['operation']==m['operation'])
 require(policy['residual']=='PLATFORM_LOGGING_ONLY')
 require(policy['reconcile']=='EXECUTION_UID_AND_JOURNAL' and policy['lateOverrun']=='ALERT_DIRECTION_BLOCK_REPLAY')
 require(isinstance(policy['journalRef'],str) and policy['journalRef'].strip())
 require(policy['journalRef']==evidence['prior']['ref'])
 require(isinstance(policy['forecastRef'],str) and policy['forecastRef'].strip())
 forecast=policy['expectedMicroUSD']
 reserve=policy['reserveMicroUSD']
 require(type(forecast)==int and type(reserve)==int and 0<=forecast<=reserve)
 # Assign all remaining headroom, never represent it as a measured upper bound.
 require(reserve>0 and sum(costs.values())+reserve==5000000)
 print(json.dumps(dict(operation=m['operation'],priorMicroUSD=costs['prior'],
   runEstimate60sMicroUSD=1140,runReserveMicroUSD=costs['run'],
   loggingExpectedMicroUSD=forecast,loggingReserveMicroUSD=reserve,
   cumulativeReserveMicroUSD=5000000,actualMicroUSD=None,reconciliation='PENDING_EXECUTION')))
 print('LOCAL_CONSTRAINTS_PASS_ONLY')
if __name__=='__main__':
 if sys.argv[1:]==['lab']:lab()
 elif sys.argv[1:]==["precreate"]:admit(json.load(sys.stdin),True)
 elif sys.argv[1:]==['check']:admit(json.load(sys.stdin))
 else:raise SystemExit('HOLD')
