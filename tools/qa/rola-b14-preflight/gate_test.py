from owner_gate import check,admit,sha,read
import time,json
m,j=check()
p=dict(makeScenarioGet=json.loads(read("metadata.json")),jobAbsent=True,saAbsent=True,template=j,jobReadbackNormalized=j,ready=True,uid='LAB',generation=1,jobResource=m['resource'],caller=m['invoker'],metadataSha256=sha(read('metadata.json')),manifestSha256=sha(read('manifest.json')),checkedUnix=int(time.time()),expiresUnix=int(time.time())+890,exclusive=True,unused=True,baselineIntact=True,noOverrides=True,noOtherGrants=True,meterVerified=True,journalLocked=True,upperMicroUSD=dict(prior=0,build=0,run=17100,network=0,make=0,logging=1000,other=0,**{'import':0}))
admit(p,True);admit(p)
for delta in [dict(makeScenarioGet={**p["makeScenarioGet"],"connections":[]}),dict(upperMicroUSD={**p['upperMicroUSD'],'prior':981901}),dict(expiresUnix=1),dict(unused=False),dict(noOverrides=False),dict(ready=False),dict(meterVerified=False),dict(caller='other'),dict(journalLocked=False),dict(generation=2),dict(jobReadbackNormalized={})]:
 try:admit({**p,**delta})
 except ValueError:continue
 raise AssertionError(delta)
print('GATE LAB PASS 2 positive 11 negative')
