"""ROLA-only route. Only receive bytes from fixed OneDrive download modules, never fetch hyperlinks."""
import hashlib,json,io,zipfile,re,posixpath,xml.etree.ElementTree as ET
from urllib.parse import urlsplit
def check(ok,msg):
 if not ok: raise ValueError(msg)
def digest(b):return hashlib.sha256(b).hexdigest()
def extract(raw,p):
 check(len(raw)<=8000000,'SIZE')
 with zipfile.ZipFile(io.BytesIO(raw)) as z:
  check(len(set(z.namelist()))==len(z.namelist()) and sum(i.file_size for i in z.infolist())<=32000000,'ZIP')
  def xml(path):
   b=z.read(path)
   check(b'<!' not in b,'DTD')
   return ET.fromstring(b)
  wb=xml('xl/workbook.xml')
  sheets=[s for s in wb.findall('.//{*}sheet') if s.get('name')=='Capturas Factor Corrección']
  check(len(sheets)==1,'SHEET')
  rid='{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id'
  def rels(path):return {e.get('Id'):e for e in xml(path)}
  ref=rels('xl/_rels/workbook.xml.rels')[sheets[0].get(rid)]
  path=posixpath.normpath(posixpath.join('xl',ref.get('Target'))).lstrip('/')
  check(re.fullmatch(r'xl/worksheets/sheet[0-9]+.xml',path),'PATH')
  w=xml(path)
  uid=w.get('{http://schemas.microsoft.com/office/spreadsheetml/2014/revision}uid')
  check(uid and uid==p['worksheetId'],'OOXML_UID')
  links=rels('xl/worksheets/_rels/'+posixpath.basename(path)+'.rels')
  shared=xml('xl/sharedStrings.xml') if 'xl/sharedStrings.xml' in z.namelist() else []
  def string(e):return ''.join(x.text or '' for x in e.iterfind('.//{*}t'))
  rows=[[None]*23 for _ in range(196)]
  for c in w.iterfind('.//{*}c'):
   m=re.fullmatch(r'([A-W])(\d+)',c.get('r',''))
   if not m:continue
   n=int(m[2]);k=ord(m[1])-65
   if n<5:continue
   v=c.findtext('{*}v');t=c.get('t','n')
   if t=='inlineStr':v=string(c)
   if v is None:
    check(c.find('{*}f') is None or n>=200,'UNCACHED_FORMULA');continue
   if n>=200:
    check(k>=8 or v=='','SPILL');continue
   if t=='s':v=string(shared[int(v)])
   elif t=='n' and v!='':v=float(v)
   elif t=='b':v=v=='1'
   check(t!='e','CELL_ERROR')
   rows[n-5][k]=v
  check(rows[0]==p['headers'],'HEADER')
  urls={}
  for h in w.iterfind('.//{*}hyperlink'):
   m=re.fullmatch(r'([PQ])(\d+)',h.get('ref',''))
   if not m or not 6<=int(m[2])<200:continue
   link=links[h.get(rid)];u=link.get('Target');a=urlsplit(u)
   check(link.get('Type','').endswith('/hyperlink') and link.get('TargetMode')=='External' and a.scheme=='https' and a.netloc in p['hosts'],'TARGET')
   pair=urls.setdefault(m[2],{});check(m[1] not in pair,'DUP_LINK');pair[m[1]]=u
  ids=set()
  for n,row in enumerate(rows[1:],6):
   if not any(x not in (None,'') for x in row):continue
   pair=urls.get(str(n),{})
   check(row[1]==p['country'] and all(x not in (None,'') for x in row[:8]) and set(pair)=={'P','Q'} and pair['Q'] not in ids,'ROW')
   ids.add(pair['Q'])
  check(len(ids)==len(urls)>0,'LINK_COUNT')
  return rows,urls
def allowed(d,g):
 cc=d.get('countryCode');p=g['books'].get(cc)
 if not p or p.get('readGranted') is not True or not g.get('projectId') or not g.get('periodId') or not g.get('tenantId'):return False
 expected={k:g[k] for k in ('tenantId','projectId','periodId')}
 expected.update(countryCode=cc,driveId=p['driveId'],itemId=p['itemId'],worksheetId=p['worksheetId'],rangeAddress='A5:W200',operation='read')
 expected['bindingFingerprint']=digest(json.dumps(expected,separators=(',',':'),ensure_ascii=False).encode())
 return d==expected
def respond(d,g,first,second,before,after,revision,http):
 check(set(http)==set(("metadataBefore","metadataAfter","versionBefore","versionAfter","first","second")) and all(x==200 for x in http.values()),"HTTP")
 check(allowed(d,g),'DENIED')
 check(revision and revision==g['providerRevision'],'REVISION')
 check(all(before.get(k) and before[k]==after.get(k) for k in ('versionId','eTag','cTag','lastModifiedDateTime','itemId','driveId')),'DRIFT')
 check(before['itemId']==d['itemId'] and before['driveId']==d['driveId'] and first==second,'CONTENT_DRIFT')
 p=g['books'][d['countryCode']]
 v,u=extract(first,p);v2,u2=extract(second,p)
 check(v==v2 and u==u2,'READBACK')
 return dict(d,http=http,worksheetName='Capturas Factor Corrección',providerRevision=revision,before=before,after=after,values1=v,values2=v2,hyperlinks=u,complete=True,contentSHA256=digest(first),checks={'worksheet':'OOXML','range':'OOXML','links':'OOXML'})
