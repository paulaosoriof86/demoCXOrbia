/* CXOrbia · Certificación (admin + shopper) — durable connected authority */
CX.certStore = CX.certStore || {
  _demo:{},
  connected(){return CX.BACKEND?.enabled===true;},
  safeId(v){return String(v||'main').trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'')||'main';},
  normalizeName(value){
    const rawName=String(value||'');
    if(/[<>\x00-\x1f\x7f]/.test(rawName))throw new Error('CERT_BANK_NAME_INVALID');
    const name=rawName.trim().replace(/\s+/g,' ');
    if(name.length<3||name.length>120)throw new Error('CERT_BANK_NAME_INVALID');
    return name;
  },
  recertificationCandidates(data){
    // A project-scoped list must not silently stop at the first forty shoppers.
    const source=data?.shoppersFor?data.shoppersFor():data?.shoppers;
    const seen=new Set();
    return (Array.isArray(source)?source:[]).filter(shopper=>{
      // Match Shoppers' canonical activeRows(): a retired/superseded identity
      // may remain in HR history, but cannot receive a fresh recert request.
      if(['retired_by_admin','superseded_exact_alias'].includes(String(shopper?.identityState||''))
        ||String(shopper?.status||'').toLowerCase()==='retired')return false;
      const id=String(shopper?.id||'').trim();
      if(!id||seen.has(id))return false;
      seen.add(id);return true;
    }).sort((a,b)=>String(a.nombre||'').localeCompare(String(b.nombre||''),'es'));
  },
  recertificationTarget(scope,shopperId,shoppers){
    if(scope==='all')return {scope:'all',shopperId:''};
    if(scope!=='one')throw new Error('RECERT_SCOPE_INVALID');
    const id=String(shopperId||'').trim();
    if(!id||!(Array.isArray(shoppers)&&shoppers.some(shopper=>String(shopper?.id||'')===id)))
      throw new Error('RECERT_SHOPPER_SELECTION_REQUIRED');
    return {scope:'one',shopperId:id};
  },
  editorOptions(value){
    const options=Array.isArray(value)?value.map(x=>String(x||'')):[];
    return Array.from({length:Math.max(4,options.length)},(_,index)=>options[index]||'');
  },
  importQuestions(questions){
    const valid=(Array.isArray(questions)?questions:[]).filter(q=>q?.q&&Array.isArray(q.ops)&&q.ops.length>=2&&q.correcta&&q.ops.includes(q.correcta));
    if(!valid.length)throw new Error('NO_VALID_QUESTIONS');
    if(valid.some(q=>q.ops.length>4))throw new Error('CERT_IMPORT_MAX_FOUR_OPTIONS');
    return valid;
  },
  equalReviewValue(left,right){
    if(left===right)return true;
    if(left===null||right===null||typeof left!=='object'||typeof right!=='object')return false;
    if(Array.isArray(left)||Array.isArray(right)){
      if(!Array.isArray(left)||!Array.isArray(right)||left.length!==right.length)return false;
      for(let index=0;index<left.length;index++)
        if(!Object.prototype.hasOwnProperty.call(left,index)||!Object.prototype.hasOwnProperty.call(right,index)
          ||!this.equalReviewValue(left[index],right[index]))return false;
      return true;
    }
    const isMap=value=>{const proto=Object.getPrototypeOf(value);return Object.prototype.toString.call(value)==='[object Object]'&&(proto===null||Object.getPrototypeOf(proto)===null);};
    if(!isMap(left)||!isMap(right))return false;
    const keys=Object.keys(left);
    return keys.length===Object.keys(right).length
      &&keys.every(key=>Object.prototype.hasOwnProperty.call(right,key)&&this.equalReviewValue(left[key],right[key]));
  },
  resourceId(pid,certificationId='main'){
    const projectId=String(CX.data?.currentProjectId||'project'),base=('certbank-'+projectId+'-'+String(pid||'period')).replace(/[^a-zA-Z0-9_-]+/g,'-'),cid=this.safeId(certificationId);
    return cid==='main'?base:(base+'-'+cid);
  },
  banks(pid){
    if(this.connected()){
      return (CX.backendResources?.list?.({projectId:CX.data.currentProjectId,periodId:pid,resourceType:'certification_bank'})||[])
        .filter(row=>row?.bank)
        .map(row=>Object.assign({},row.bank,{certificationId:row.bank.certificationId||'main',__resourceId:row.id,__resourceVersion:row.version,__resourcePeriodId:row.periodId}))
        .sort((a,b)=>String(a.certificationName||a.name||a.certificationId).localeCompare(String(b.certificationName||b.name||b.certificationId)));
    }
    return Object.values(this._demo[pid]||{});
  },
  bank(pid,certificationId){
    const rows=this.banks(pid),selected=String(certificationId||''),cid=selected?this.safeId(selected):'';
    if(selected){
      const exact=rows.find(x=>x.__resourceId===selected);if(exact)return exact;
      const legacy=rows.filter(x=>this.safeId(x.certificationId)===cid);
      if(legacy.length===1)return legacy[0];
      if(legacy.length>1)throw new Error('CERT_BANK_SELECTION_AMBIGUOUS');
    }
    return rows.find(x=>['published','confirmed','approved_preview'].includes(String(x.estado||'')))||rows[0]||null;
  },
  async save(pid,data,certificationId,options={}){
    pid=String(data?.__resourcePeriodId||pid);
    const cid=this.safeId(certificationId||data?.certificationId||'main'),bank=Object.assign({},data,{certificationId:cid});
    if(bank.certificationName!==undefined)bank.certificationName=this.normalizeName(bank.certificationName);
    delete bank.__resourceId;delete bank.__resourceVersion;delete bank.__resourcePeriodId;
    if(!this.connected()){this._demo[pid]=this._demo[pid]||{};this._demo[pid][cid]=bank;CX.bus&&CX.bus.emit('cert');return {ok:true,status:'committed',committed:true,providerAck:true,successUiAllowed:true,demo:true,item:bank};}
    if(!CX.backendResources?.saveMetadata)return {ok:false,status:'blocked',providerAck:false,successUiAllowed:false,code:'CERT_DURABLE_BACKEND_UNAVAILABLE'};
    const id=this.resourceId(pid,cid),projectId=CX.data.currentProjectId;
    if(options.expectedResourceId&&options.expectedResourceId!==id)throw new Error('CERT_REVIEW_RESOURCE_ID_MISMATCH');
    const preserveExistingVisibility=options.preserveExistingVisibility===true;
    if(preserveExistingVisibility&&(!Number.isInteger(options.expectedVersion)||options.expectedVersion<1
      ||options.expectedResourceId!==id||options.requireReadback!==true))
      throw new Error('CERT_REVIEW_EXACT_VISIBILITY_SOURCE_REQUIRED');
    const metadata={
      id,resourceType:'certification_bank',projectId,periodId:pid,
      n:bank.certificationName||bank.name||'Banco de certificación',tipo:'certification_bank',bank
    };
    // An existing review changes bank content only. The versioned Firestore
    // transaction carries forward access fields from the exact prior document;
    // setting defaults here would widen an admin-only QA bank to Shopper.
    if(!preserveExistingVisibility)Object.assign(metadata,{visibleRoles:['super','admin','ops','coordinador','shopper'],targetAll:false});
    const result=await CX.backendResources.saveMetadata(metadata,{projectId,periodId:pid,expectedVersion:options.expectedVersion,requireReadback:options.requireReadback===true,
      idempotencyKey:'certbank.save:'+id+':'+String(bank.contentRevision||bank.updatedAt||bank.generatedAt||'current')});
    if(options.requireReadback&&result?.providerAck===true){
      const proof=result.readback,stored=proof?.confirmed===true&&proof.source==='firestore-server'?proof.item:null;
      if(!stored||stored.id!==id||stored.projectId!==projectId||projectId!==CX.data.currentProjectId||stored.periodId!==pid
        ||String(stored.version)!==String(result.item?.version)||String(stored.bank?.contentRevision)!==String(bank.contentRevision)
        ||String(stored.bank?.estado)!==String(bank.estado)||!this.equalReviewValue(stored.bank?.preguntas||[],bank.preguntas||[])
        ||String(stored.bank?.certificationName||'')!==String(bank.certificationName||'')||String(stored.n||'')!==String(bank.certificationName||bank.name||'Banco de certificación'))
        throw new Error('CERT_REVIEW_REMOTE_READBACK_MISMATCH');
    }
    if(result?.providerAck===true)CX.bus&&CX.bus.emit('cert');
    return result;
  },
  async reviewDraft(pid,original,questions,policy='authorized_admin',requestedName){
    if(!this.connected())throw new Error('CERT_REVIEW_CONNECTED_PROVIDER_REQUIRED');
    const uid=String(CX.backendCertifications?.currentUid?.()||'');
    const role=String(CX.session?.effectiveRole?.()||CX.session?.role||CX.session?.user?.role||'').toLowerCase();
    if(!uid||!['super','admin'].includes(role))throw new Error('CERT_REVIEW_AUTHORIZED_ADMIN_REQUIRED');
    const distinct=['maker_checker','distinct_reviewer','two_person'].includes(String(policy).toLowerCase());
    if(distinct&&String(original?.generadoPorUid||'')===uid)throw new Error('CERT_REVIEW_DISTINCT_REVIEWER_REQUIRED');
    if(!original||original.estado!=='pending_review'||!Array.isArray(original.preguntas)||!original.preguntas.length)
      throw new Error('CERT_REVIEW_PENDING_DRAFT_REQUIRED');
    const version=Number(original.__resourceVersion);
    if(!Number.isInteger(version)||version<1||!original.__resourceId)throw new Error('CERT_REVIEW_EXPECTED_VERSION_REQUIRED');
    if(!Array.isArray(questions)||questions.length!==original.preguntas.length)throw new Error('CERT_REVIEW_QUESTION_COUNT_CHANGED');
    const previousName=this.normalizeName(original.certificationName||original.name||'');
    const nextName=this.normalizeName(requestedName===undefined?previousName:requestedName);
    const nameChanged=nextName!==previousName;
    const pageCount=Number(original.documentSource?.extraction_quality?.pageCount||0);
    const normalized=questions.map((q,i)=>{
      const options=(Array.isArray(q.ops)?q.ops:[]).map(x=>String(x||'').trim());
      const revised={...original.preguntas[i],q:String(q.q||'').trim(),ops:options,correcta:String(q.correcta||'').trim(),exp:String(q.exp||'').trim(),fuente:String(q.fuente||'').trim()};
      if(!revised.q||options.length!==4||options.some(x=>!x)||new Set(options.map(x=>x.toLowerCase())).size!==4
        ||!options.includes(revised.correcta)||!revised.exp||!revised.fuente)throw new Error('CERT_REVIEW_INVALID_QUESTION_'+i);
      if(pageCount>0){
        const page=Number((revised.fuente.match(/p[aá]gina\s+(\d+)/i)||[])[1]||0);
        if(page<1||page>pageCount)throw new Error('CERT_REVIEW_SOURCE_PAGE_INVALID_'+i);
      }
      return revised;
    });
    const titles=new Set();
    for(const q of normalized){
      const key=q.q.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\s+/g,' ');
      if(titles.has(key))throw new Error('CERT_REVIEW_DUPLICATE_QUESTION');
      titles.add(key);
    }
    const changes=normalized.flatMap((q,i)=>JSON.stringify(q)===JSON.stringify(original.preguntas[i])?[]:[{index:i+1,before:original.preguntas[i],after:q}]);
    if(!changes.length&&!nameChanged)throw new Error('CERT_REVIEW_NO_CHANGES');
    const history=Array.isArray(original.reviewHistory)?original.reviewHistory.slice():[];
    if(history.length>=25)throw new Error('CERT_REVIEW_HISTORY_ARCHIVAL_REQUIRED');
    if(!globalThis.crypto?.subtle)throw new Error('CERT_REVIEW_SECURE_HASH_UNAVAILABLE');
    const revisionPayload=JSON.stringify({previous:String(original.contentRevision||''),version,questions:normalized,certificationName:nextName,sourceSha256:original.documentSource?.source_sha256||''});
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(revisionPayload));
    const revision=Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
    const now=new Date().toISOString();
    history.push({at:now,reviewerUid:uid,fromVersion:version,toVersion:version+1,previousContentRevision:String(original.contentRevision||''),contentRevision:revision,changes,
      nameChange:nameChanged?{before:previousName,after:nextName}:null});
    const next={...original,certificationName:nextName,preguntas:normalized,estado:'pending_review',contentRevision:revision,
      previousContentRevision:String(original.contentRevision||''),reviewHistory:history,reviewVersion:version+1,
      ultimaRevisionPorUid:uid,ultimaRevisionAt:now};
    return this.save(pid,next,original.certificationId,{
      expectedVersion:version,expectedResourceId:original.__resourceId,requireReadback:true,preserveExistingVisibility:true
    });
  },
  async lifecycle(action,pid,original,changes={}){
    const viewingPeriodId=pid;pid=String(original?.__resourcePeriodId||pid);
    if(!this.connected())throw new Error('CERT_BANK_CONNECTED_PROVIDER_REQUIRED');
    if(!['publish','configure','retire'].includes(action))throw new Error('CERT_BANK_ACTION_INVALID');
    const uid=String(CX.backendCertifications?.currentUid?.()||''),projectId=String(CX.data.currentProjectId||'');
    const tenantId=String(CX.data?.ctx?.().tenantId||CX.BACKEND?.tenantId||CX.session?.user?.tenantId||'');
    const version=Number(original?.__resourceVersion),rid=String(original?.__resourceId||'');
    if(!uid||!tenantId||!rid||!Number.isInteger(version)||version<1||!original?.contentRevision
      ||rid!==this.resourceId(pid,original.certificationId))throw new Error('CERT_BANK_EXACT_SOURCE_REQUIRED');
    const method={publish:'publishBank',configure:'configureBank',retire:'retireBank'}[action];
    if(typeof CX.backendCertifications?.[method]!=='function')throw new Error('CERT_BANK_RUNTIME_REQUIRED');
    const payload={bankResourceId:rid,periodId:pid,expectedVersion:version,expectedContentRevision:String(original.contentRevision)};
    if(action==='configure')Object.assign(payload,{gate:changes.gate,required:changes.required});
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify({uid,projectId,action,...payload})));
    payload.idempotencyKey='certbank.'+action+':'+Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');
    const result=await CX.backendCertifications[method](payload),stored=result?.item,bank=stored?.bank,receipt=result?.receipt;
    const expectedState=action==='publish'?'published':action==='retire'?'withdrawn':original.estado;
    if(!(result?.providerAck===true&&result?.committed===true&&result?.readbackVerified===true)
      ||projectId!==String(CX.data.currentProjectId||'')||uid!==String(CX.backendCertifications?.currentUid?.()||'')
      ||tenantId!==String(CX.data?.ctx?.().tenantId||CX.BACKEND?.tenantId||CX.session?.user?.tenantId||'')
      ||!stored||stored.id!==rid||stored.tenantId!==tenantId||stored.projectId!==projectId||stored.periodId!==pid
      ||stored.version!==version+1||stored.status!==(action==='retire'?'deleted':'active')||bank?.estado!==expectedState
      ||bank?.generadoPorUid!==original.generadoPorUid||bank?.certificationId!==original.certificationId
      ||!receipt||receipt.status!=='committed'||receipt.providerAck!==true||receipt.commandType!=='certification.'+action
      ||receipt.actorUid!==uid||receipt.authorUid!==original.generadoPorUid||receipt.tenantId!==tenantId||receipt.projectId!==projectId||receipt.periodId!==pid
      ||receipt.entityId!==rid||receipt.fromVersion!==version||receipt.entityVersion!==stored.version||receipt.toState!==expectedState
      ||!this.equalReviewValue(bank?.preguntas,original.preguntas)||!this.equalReviewValue(bank?.documentSource,original.documentSource)
      ||(action==='publish'&&(bank.revisadoPorUid!==uid||bank.contentRevision!==original.contentRevision))
      ||(action==='configure'&&(bank.gate!==changes.gate||bank.required!==changes.required||bank.contentRevision===original.contentRevision)))
      throw new Error('CERT_BANK_DURABLE_READBACK_MISMATCH');
    await CX.backendResources?.load?.({projectId,periodId:viewingPeriodId});
    CX.bus&&CX.bus.emit('cert');return result;
  },
  async clear(pid,certificationId='main'){
    const cid=this.safeId(certificationId),id=this.resourceId(pid,cid);
    if(!this.connected()){if(this._demo[pid])delete this._demo[pid][cid];return {ok:true,status:'committed',committed:true,providerAck:true,successUiAllowed:true,demo:true};}
    const original=this.bank(pid,certificationId);
    if(!original)throw new Error('CERT_BANK_EXACT_SOURCE_REQUIRED');
    return this.lifecycle('retire',pid,original);
  },
  /* parsea el texto/JSON de la IA a preguntas estructuradas [{q,ops:[],correcta,exp}] */
  parse(raw){
    try{ const j=JSON.parse(raw.replace(/```json|```/g,'').trim()); if(Array.isArray(j))return j; if(j.preguntas)return j.preguntas; }catch(e){}
    /* fallback: parse lista numerada "1. pregunta ... a) ... (correcta: X)" */
    const out=[]; const blocks=raw.split(/\n(?=\d+[.\)])/);
    blocks.forEach(b=>{ const q=(b.match(/^\d+[.\)]\s*(.+)/)||[])[1]; if(!q)return;
      const ops=[...b.matchAll(/[a-d]\)\s*([^\n]+)/gi)].map(m=>m[1].trim());
      const corr=(b.match(/correct[ao]:?\s*([^\n]+)/i)||[])[1];
      const exp=(b.match(/(?:explicaci[oó]n|porque)[:\s]+([^\n]+)/i)||[])[1]||'';
      out.push({q:q.trim(),ops:ops.length?ops:['Verdadero','Falso'],correcta:(corr||ops[0]||'').trim(),exp:exp.trim()});
    });
    return out.length?out:null;
  },

};
CX.module('cert', ({role,data,ui})=>{
  // A deferred callback belongs to this render, never to a newer bank or view.
  const mountToken={};
  CX.certStore._mountToken=mountToken;
  const p=data.period();
  // Etiquetas humanas únicamente: el estado técnico sigue intacto para permisos,
  // aprobación, elegibilidad, guardado y readback del proveedor.
  const bankStateLabel=value=>({
    draft:'Borrador',pending_review:'Pendiente de revisión',approved_preview:'Disponible para práctica',
    confirmed:'Confirmado',published:'Publicado',withdrawn:'Retirado'
  })[String(value||'').trim().toLowerCase()]||(value?'Estado por verificar':'Sin banco');
  const selectedCertId=()=>String(window.CX_CERT_SELECTED_ID||'');
  const bankList=()=>CX.certStore.banks(p.id);
  const selectedBank=()=>CX.certStore.bank(p.id,selectedCertId());
  const projectPrograms=()=>{const all=typeof data.programs==='function'?data.programs():[];let allowed=[];try{allowed=(CX.backendAuth?.context?.()?.projectIds||[]).map(String);}catch(_){}return all.filter(x=>!allowed.length||allowed.includes(String(x.key)));};
  const certFilters=()=>{
    const programs=projectPrograms(),banks=bankList();
    const project=programs.length>1?`<div><label class="lbl">Proyecto</label><select class="sel" onchange="if(CX.data.setCurrentProject(this.value)){window.CX_CERT_SELECTED_ID='';CX.router.nav('cert')}">${programs.map(x=>`<option value="${x.key}" ${String(x.key)===String(data.currentProjectId)?'selected':''}>${x.name||x.key}</option>`).join('')}</select></div>`:'';
    const bankSel=banks.length>1?`<div><label class="lbl">Certificación</label><select class="sel" onchange="window.CX_CERT_SELECTED_ID=this.value;CX.router.nav('cert')"><option value="">Selecciona certificación</option>${banks.map(b=>`<option value="${b.__resourceId||b.certificationId}" ${String(b.__resourceId||b.certificationId)===selectedCertId()?'selected':''}>${b.certificationName||b.name||b.certificationId} · ${bankStateLabel(b.estado)}${b.__resourcePeriodId?' · '+b.__resourcePeriodId:''}</option>`).join('')}</select></div>`:'';
    return project||bankSel?`<div class="grid g2" style="gap:10px;margin-bottom:14px">${project}${bankSel}</div>`:'';
  };
  const phCert=subtitle=>ui.ph('Certificación',subtitle)+certFilters();
  const historicalEvidenceFor=s=>Array.isArray(s?.certificationEvidenceRecords)?s.certificationEvidenceRecords:[];
  if(role==='shopper'){
    /* Bloque A (auditoría V101 — 20260711): un banco en estado draft/pending_review NO habilita
       certificación para el shopper — solo approved_preview (práctica, en este prototipo) o un
       estado confirmado por backend habilitan tomar el examen. Antes cualquier banco con
       preguntas se ofrecía sin mirar su estado. */
    const bank=selectedBank();
    const certification=CX.backendCertifications?.sessionDecision?.(bank,data.currentProjectId||p.projectId||'')
      ||{shopper:null,shopperId:'',durable:null,carry:{eligibilityGranted:false}};
    const shopper=certification.shopper,shopperId=certification.shopperId;
    const escape=value=>String(value==null?'':value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const attempts=CX.backendCertifications?.attemptHistory?.(shopperId)||[];
    const history=attempts.length?`<section class="card card-p" id="certAttemptHistory" style="margin-bottom:14px"><div class="card-t">Historial de intentos del proyecto</div>${attempts.map((attempt,index)=>`<details ${index===0?'open':''} data-attempt-id="${escape(attempt.id)}" style="margin-top:12px"><summary><b>${Number(attempt.score)}% · ${attempt.status==='voided_test'?'Anulado (prueba)':attempt.pass?'Aprobado':'No alcanzado'}</b> · requisito ${Number(attempt.gate)}% · ${escape(String(attempt.createdAt||'').slice(0,19).replace('T',' '))}</summary><div style="font-size:12px;margin:8px 0">${attempt.status==='voided_test'?'Intento de prueba anulado de manera auditada; no habilita visitas ni cuenta como certificación vigente.':'Intento guardado con ACK remoto; se conserva al cambiar de periodo.'} · periodo ${escape(attempt.periodId)}.</div>${(attempt.feedback||[]).map(f=>`<div class="cert-attempt-feedback" style="padding:9px 0;border-top:1px solid var(--border)"><b>${Number(f.index)+1}. ${escape(f.question||'Pregunta '+(Number(f.index)+1))}</b><div>${f.ok?'✓ Correcta':'↻ A reforzar'} · Tu respuesta: ${escape(f.selected)}${f.ok?'':' · Correcta: '+escape(f.correcta)}</div><div>${escape(f.exp)}</div></div>`).join('')||'<div class="muted">Este registro anterior conserva el resultado; no incluye retroalimentación detallada.</div>'}</details>`).join('')}</section>`:'';
    const durable=certification.durable;
    const carry=certification.carry;
    if(durable){
      return `${phCert( p.name+' · certificación vigente')}
        <div class="card card-p" style="border-left:4px solid var(--green)"><div class="card-t">✓ Certificación vigente</div><div style="font-size:12.5px;color:var(--t2);margin-top:6px">Último intento aprobado: <b>${durable.score}%</b> · requisito ${durable.gate}% · persistido con ACK remoto el ${String(durable.createdAt||'').slice(0,10)}. Vigente para este proyecto entre periodos.</div></div>${history}`;
    }
    if(carry.eligibilityGranted===true){
      return `${phCert( p.name+' · certificación histórica reutilizada')}
        <div class="card card-p" style="border-left:4px solid var(--green)"><div class="card-t">✓ Certificación vigente para este proyecto</div><div style="font-size:12.5px;color:var(--t2);margin-top:6px">Existe una certificación aprobada de este proyecto y no hay una solicitud vigente de re-certificación. No necesitas certificarte de nuevo mientras esa condición siga válida.</div></div>${history}`;
    }
    /* P0-7 (paquete acumulado 20260711): 'pending_backend' significa "esperando confirmación de
       backend", NO "disponible para tomar" — incluirlo aquí dejaba certificar sobre un banco que
       todavía no está aprobado ni confirmado. Solo approved_preview (práctica, rotulada como tal)
       o un estado ya confirmado por backend (confirmed/published) habilitan el examen. */
    const bankTakeable = bank && bank.preguntas && bank.preguntas.length && ['approved_preview','confirmed','published'].includes(bank.estado);
    if(bank && bank.preguntas && bank.preguntas.length && !bankTakeable){
      return `${phCert( p.name+' · banco en revisión')}
        <div class="card card-p">${ui.degraded('Hay un banco de preguntas en preparación ('+bankStateLabel(bank.estado)+') todavía no revisado/aprobado — no está disponible para certificarte. Vuelve a intentarlo cuando el equipo lo publique.',{title:'Certificación · banco no publicado'})}</div>${history}`;
    }
    if(bankTakeable){
      const host=ui.el('div'); const answers={};
      const draw=()=>{
        host.innerHTML=`
          ${phCert( p.name+' · '+bank.preguntas.length+' preguntas · requisito '+(bank.gate||80)+'%')}
          ${history}
          <div class="card card-p" id="examBox">
            ${bank.preguntas.map((q,i)=>`<div style="border:1px solid var(--border);border-radius:9px;padding:12px 14px;margin-bottom:10px">
              <b style="font-size:13px;color:var(--t1)">${i+1}. ${q.q}</b>
              <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">
                ${(q.ops||[]).map(o=>`<label class="flex" style="gap:8px;font-size:12.5px;cursor:pointer;padding:6px 9px;border:1px solid var(--border);border-radius:7px"><input type="radio" name="q${i}" value="${o.replace(/"/g,'&quot;')}"> ${o}</label>`).join('')}
              </div>
              <div class="examFb" data-i="${i}" style="display:none;margin-top:8px;font-size:11.5px;line-height:1.5"></div>
            </div>`).join('')}
            <div class="between" style="margin-top:8px"><span class="muted" style="font-size:11.5px">Responde y verifica; el feedback explica cada respuesta.</span><button class="btn btn-pr btn-sm" id="examGo">Verificar y certificar</button></div>
          </div>`;
        host.querySelectorAll('input[type=radio]').forEach(r=>r.addEventListener('change',e=>{answers[e.target.name]=e.target.value;}));
        host.querySelector('#examGo').addEventListener('click',async()=>{
          const btn=host.querySelector('#examGo'),isPreviewOnly=bank.estado==='approved_preview';
          const selected=bank.preguntas.map((q,i)=>answers['q'+i]||'');
          if(selected.some(x=>!x)){ui.toast('Responde todas las preguntas antes de enviar.','warn',3500);return;}
          btn.disabled=true;btn.textContent=isPreviewOnly?'Verificando práctica…':'Guardando intento…';
          try{
            let result;
            if(isPreviewOnly){
              // Practice is also server-graded. Answer keys must never be
              // bundled with the public question projection (VRM-297).
              if(!CX.backendCertifications?.previewAttempt)throw new Error('CERT_PRACTICE_PROVIDER_UNAVAILABLE');
              result=await CX.backendCertifications.previewAttempt({periodId:p.id,bankResourceId:bank.__resourceId,answers:selected});
              if(result?.providerAck!==true||result?.preview!==true||result?.providerWrites!==0)
                throw new Error('CERT_PRACTICE_PROVIDER_ACK_REQUIRED');
            }else{
              if(!CX.backendCertifications?.submitAttempt)throw new Error('CERT_PERSISTENCE_PROVIDER_UNAVAILABLE');
              result=await CX.backendCertifications.submitAttempt({periodId:p.id,bankResourceId:bank.__resourceId,answers:selected});
              if(!(result?.providerAck===true&&result?.committed===true))throw new Error('CERT_ATTEMPT_ACK_REQUIRED');
              try{window.CX_SCHEDULE_PROTECTED_AUTH_HR_RECONCILE?.('certification_attempt_committed',true);}catch(_){}
              try{CX.bus?.emit?.('visit-flow',{reason:'certification_attempt_committed',preserveUiState:true});}catch(_){}
            }
            const score=Number(result.score||0),pass=result.pass===true,feedback=Array.isArray(result.feedback)?result.feedback:[];
            feedback.forEach(x=>{const fb=host.querySelector('.examFb[data-i="'+x.index+'"]');if(fb){fb.style.display='block';fb.innerHTML=(x.ok?'<b style="color:var(--green)">✓ Correcta</b>':'<b style="color:var(--amber)">↻ A reforzar</b> · correcta: <b style="color:var(--green)">'+(x.correcta||'—')+'</b>')+(x.exp?'<div style="color:var(--t2);margin-top:3px">'+x.exp+'</div>':'');}});
            const ok=feedback.filter(x=>x.ok).length,box=host.querySelector('#examBox');
            box.insertAdjacentHTML('afterbegin',`<div class="flex" style="gap:14px;background:var(--${pass?'green':'amber'}-bg);border-radius:11px;padding:13px 16px;margin-bottom:12px"><div style="font-family:var(--disp);font-size:30px;font-weight:800;color:var(--${pass?'green':'amber'})">${score}%</div><div><b style="color:var(--t1)">${pass?'Aprobado':'No alcanzado'}</b> · ${ok}/${bank.preguntas.length} correctas · requisito ${result.gate||bank.gate||80}%<div style="font-size:12px;color:var(--t3)">${pass?(isPreviewOnly?'Práctica aprobada — no modifica elegibilidad.':'Intento persistido con ACK remoto · certificación vigente.'):(isPreviewOnly?'Práctica no aprobada — sin modificar elegibilidad.':'Intento persistido · repasa el feedback y vuelve a intentarlo.')}</div></div></div>`);
            if(!isPreviewOnly)CX.automations?.fire?.('certificacion',{shopper:(CX.session.user&&CX.session.user.name)||'',score,pass});
            ui.toast(pass?(isPreviewOnly?'✓ Práctica aprobada ('+score+'%)':'✓ Certificación aprobada y guardada ('+score+'%'):'Puntaje '+score+'% · '+(isPreviewOnly?'práctica sin guardado':'intento guardado'),'ok',4200);
          }catch(error){
            ui.toast('No se pudo confirmar el intento: '+String(error?.message||error),'warn',5200);
          }finally{
            btn.disabled=false;btn.textContent='Verificar y certificar';
          }
        });
      };
      draw(); return host;
    }
    /* Bloque A (auditoría V101 — 20260711): sin un banco publicado/tomable, este bloque mostraba
       SIEMPRE un examen y score fijos (88%, "Aprobado", "1 intento") como si fueran resultado real
       del shopper — incluso fuera de modo demo. Ahora solo se muestra fuera de demo si es
       explícitamente demo; fuera de demo se rotula "pendiente de fuente", sin inventar aprobación. */
    const _showFixturesShopper = CX.dataSource ? CX.dataSource.showFixtures() : true;
    if(!_showFixturesShopper){
      const ev=historicalEvidenceFor(shopper),approved=ev.filter(x=>String(x.sourceLegacyStatus||'').toLowerCase()==='approved').length,failed=ev.filter(x=>String(x.sourceLegacyStatus||'').toLowerCase()==='failed').length;
      const ownCurrent=(typeof data.visitsForShopper==='function'?data.visitsForShopper(shopperId,false):[]).filter(v=>String(data.recordPeriodId?data.recordPeriodId(v):(v.periodId||v.projectId)||'')===String(data.currentPeriodId||''));
      const scheduledCurrent=ownCurrent.filter(v=>{const f=data.visitFacets?.(v)||v.canonicalFacets||{};return f.scheduled===true&&f.realized!==true;});
      const humanReason=ev.length?'Encontramos evidencia histórica vinculada a tu identidad, pero todavía no está validada como certificación vigente para este proyecto. El equipo debe revisarla o publicar el banco correspondiente.':'No encontramos una certificación previa válida asociada a tu identidad y todavía no hay un banco de preguntas publicado para este proyecto. El equipo debe publicar la certificación antes de que puedas completarla.';
      return `${phCert( p.name+' · certificación pendiente')}
        ${ev.length?`<div class="card card-p" style="margin-bottom:12px;border-left:4px solid var(--amber)"><div class="card-t" style="font-size:13px">Tu historial de certificación está en revisión</div><div style="font-size:12px;color:var(--t2);line-height:1.6;margin-top:6px">${ev.length} registro(s) vinculados por identidad exacta · ${approved} aprobado(s) históricamente${failed?' · '+failed+' no aprobado(s)':''}. No se te marcará como certificada hasta que exista una validación vigente del mismo proyecto.</div></div>`:''}
        ${scheduledCurrent.length?`<div class="card card-p" style="margin-bottom:12px;border-left:4px solid var(--brand)"><div class="card-t" style="font-size:13px">Tu visita ya tiene fecha, pero la certificación sigue pendiente</div><div style="font-size:12px;color:var(--t2);line-height:1.6;margin-top:6px">La agenda proviene de la operación/HR y no reemplaza el requisito de certificación. Esta etapa permanece pendiente hasta que exista certificación vigente.</div></div>`:''}
        <div class="card card-p">${ui.degraded(humanReason,{title:'Certificación aún no disponible'})}</div>${history}`;
    }
    const fb=[
      {ok:true, q:'¿Puedes revelar que eres evaluador?', tu:'No', correcta:'No', exp:'El anonimato es la base del mystery shopping: si te identificas, el comportamiento del personal se altera y la medición pierde validez. Nunca reveles tu rol, ni siquiera al salir.'},
      {ok:true, q:'¿Qué incluye un combo en el reembolso?', tu:'Boleto + alimentos del escenario', correcta:'Boleto + alimentos del escenario', exp:'El combo cubre los consumos definidos en el instructivo del proyecto; conserva siempre el comprobante para el reembolso.'},
      {ok:false, q:'¿Desde cuándo se mide el tiempo de espera?', tu:'Desde que ordenas', correcta:'Desde que ingresas a la fila / punto de atención', exp:'El tiempo de espera se cronometra desde que el cliente entra a la fila o zona de atención, NO desde que llega al mostrador. Medirlo mal subestima el indicador y distorsiona el cumplimiento del estándar de servicio.', mat:'Protocolo de compra incógnita'},
      {ok:false, q:'¿Qué haces ante una incidencia (p. ej. mal trato)?', tu:'Lo anoto al final', correcta:'Registrar de inmediato con hora, lugar y evidencia', exp:'Las incidencias deben registrarse en el momento, con hora exacta, ubicación y evidencia (foto/audio según aplique). Anotarlo "al final" pierde detalles y debilita el reporte ante el cliente.', mat:'Evidencia y fotografía'},
    ];
    const aciertos=fb.filter(x=>x.ok).length, score=Math.round(aciertos/fb.length*100*1.1);
    return `
      ${phCert( p.name+' · aprueba el escenario antes de ejecutar')}
      <div class="card card-p" style="margin-bottom:14px;border-left:3px solid var(--brand)">
        <div style="font-size:11px;color:var(--t3);margin-bottom:8px">🎓 Ejemplo ilustrativo (modo demo) — no es un resultado de certificación real de este shopper.</div>
        <div class="flex" style="gap:14px;background:var(--green-bg);border-radius:11px;padding:13px 16px">
          <div style="font-family:var(--disp);font-size:30px;font-weight:800;color:var(--green)">${score}%</div>
          <div><b style="color:var(--t1)">Aprobado (demo)</b> · 1 intento de ejemplo · requisito mínimo superado<div style="font-size:12px;color:var(--t3)">Ejemplo del feedback dirigido que verá el shopper. Revisa abajo el detalle.</div></div>
        </div>
      </div>
      <div class="card card-p">
        <div class="card-h"><div class="card-t">🎯 Tu retroalimentación detallada</div><span class="muted" style="font-size:11px">${aciertos}/${fb.length} correctas</span></div>
        ${fb.map(x=>`<div style="border:1px solid var(--border);border-left:3px solid var(--${x.ok?'green':'amber'});border-radius:9px;padding:11px 13px;margin-bottom:9px">
          <div class="between" style="gap:10px"><b style="font-size:12.5px;color:var(--t1)">${x.ok?'✓':'↻'} ${x.q}</b>${x.ok?ui.bdg('Correcta','g'):ui.bdg('A reforzar','a')}</div>
          ${!x.ok?`<div style="font-size:11.5px;color:var(--t3);margin-top:5px">Tu respuesta: <span style="color:var(--red)">${x.tu}</span></div>
          <div style="font-size:11.5px;color:var(--t2);margin-top:2px">Respuesta correcta: <b style="color:var(--green)">${x.correcta}</b></div>`:''}
          <div style="font-size:11.5px;color:var(--t2);margin-top:6px;line-height:1.5">${x.exp}</div>
          ${!x.ok&&x.mat?`<button class="btn btn-soft btn-sm" data-mat="${x.mat}" style="margin-top:8px">📚 Repasar: ${x.mat} →</button>`:''}
        </div>`).join('')}
        <div style="margin-top:6px">${ui.aiBox('Te muestro exactamente qué fallaste, la respuesta correcta explicada y te llevo al material del Centro de Aprendizaje para reforzarlo antes de tu próxima visita.','Feedback dirigido y accionable')}</div>
      </div>
      <script></script>`.replace('<script></script>','')+(()=>{setTimeout(()=>{document.querySelectorAll('[data-mat]').forEach(b=>b.addEventListener('click',()=>CX.router.nav('aprendizaje')));},0);return '';})();
  }
  const _showFixtures = CX.dataSource ? CX.dataSource.showFixtures() : true;
  const bank = selectedBank();
  /* D04/E03: el estado del banco no equivale a la certificación de una persona.
     Un banco published/confirmed habilita intentos; la vigencia individual se
     acredita únicamente con un intento durable o carryover válido del proyecto. */
  const bankNotice=()=>{
    const state=String(bank?.estado||'').toLowerCase();
    if(['published','confirmed'].includes(state))return `<div role="status" style="border-left:4px solid var(--green);padding:9px 12px;background:var(--green-bg);border-radius:7px">
      <b style="color:var(--t1)">✓ ${state==='published'?'Banco de preguntas publicado':'Banco confirmado para certificación'}</b>
      <div style="font-size:12px;color:var(--t2);margin-top:5px">${(bank.preguntas||[]).length} pregunta(s) disponibles · mínimo ${bank.gate||80}%. La vigencia individual de cada shopper se verifica por separado mediante su intento confirmado o certificación histórica válida del mismo proyecto.</div>
    </div>`;
    if(state==='approved_preview')return ui.degraded('Banco revisado por '+(bank.revisadoPor||'—')+' y disponible para práctica. La publicación oficial sigue pendiente.',{title:'Certificación · práctica disponible · publicación pendiente'});
    if(state==='pending_review')return ui.degraded('El banco seleccionado sigue pendiente de revisión y publicación. Las aprobaciones históricas del mismo proyecto conservan su vigencia mientras no exista vencimiento o re-certificación solicitada.',{title:'Banco pendiente de revisión'});
    return ui.degraded('No se ha verificado un banco de preguntas publicado para esta selección. El historial individual no sustituye esa publicación.',{title:'Banco no publicado · verificación pendiente'});
  };
  const html=`
    ${phCert( p.name+' · banco de preguntas, requisito mínimo y reporte de vacíos')}
      <button class="btn btn-pr btn-sm" id="certIA">🤖 Crear certificación con IA (desde instructivo)</button>
      <button class="btn btn-soft btn-sm" id="certImp">📥 Importar banco</button>
      <button class="btn btn-soft btn-sm" id="certRecert">🔄 Solicitar re-certificación</button>
      <button class="btn btn-ghost btn-sm" id="certGate">⚙️ Requisito y % mínimo</button>
      ${['super','admin'].includes(String(role))?'<button class="btn btn-ghost btn-sm" id="certVoidTest">🧪 Anular intento de prueba</button>':''}
    </div>
    <div class="card card-p" style="margin-bottom:14px"><div class="between"><div><div class="card-t">Certificaciones del proyecto</div><div style="font-size:11px;color:var(--t3);margin-top:3px">${bankList().length} banco(s) del proyecto · se conservan entre periodos.</div></div><span class="bdg bdg-n">${bankStateLabel(bank?.estado)}</span></div></div>
    ${_showFixtures ? `
    <div class="grid g4" style="margin-bottom:16px" id="certKpis">
      <div data-ck="cert" style="cursor:pointer">${ui.kpi('Certificados (demo)',18,'g')}</div>
      <div data-ck="prog" style="cursor:pointer">${ui.kpi('En progreso (demo)',6,'a')}</div>
      <div data-ck="avg" style="cursor:pointer">${ui.kpi('Aprob. promedio (demo)','84%','b')}</div>
      <div data-ck="gate" style="cursor:pointer">${ui.kpi('Requisito activo','Sí','p')}</div>
    </div>
    <div class="card card-p">
      <div class="card-h"><div class="card-t">📊 Vacíos detectados · para el equipo (demo)</div></div>
      ${ui.bar(40,'Tiempos de espera','40%')}
      ${ui.bar(18,'Proceso de pago','18%')}
      ${ui.bar(9,'Registro incidencia','9%')}
      <div style="margin-top:12px">${ui.aiBox('El 40% falla la misma pregunta sobre tiempos de espera — conviene reforzar ese material. Genero el reporte de vacíos automáticamente. (datos de ejemplo)','Mejora continua')}</div>
    </div>` : `
    ${(()=>{const all=(data.shoppers||[]).flatMap(s=>historicalEvidenceFor(s)),approved=all.filter(x=>String(x.sourceLegacyStatus||'').toLowerCase()==='approved').length,failed=all.filter(x=>String(x.sourceLegacyStatus||'').toLowerCase()==='failed').length,shopperCount=(data.shoppers||[]).filter(s=>historicalEvidenceFor(s).length).length;return `
    <div class="grid g4" style="margin-bottom:16px" id="certKpis">
      <div data-ck="hist" style="cursor:pointer">${ui.kpi('Evidencias históricas',all.length,'a')}</div>
      <div data-ck="linked" style="cursor:pointer">${ui.kpi('Shoppers vinculados',shopperCount,'b')}</div>
      <div data-ck="approved" style="cursor:pointer">${ui.kpi('Aprobadas históricas',approved,'g')}</div>
      <div data-ck="gate" style="cursor:pointer">${ui.kpi('Requisito activo',bank&&bank.gate?'Sí':'No','p')}</div>
    </div>
    <div class="card card-p">
      <div style="font-size:12px;color:var(--t2);line-height:1.65;margin-bottom:10px"><b>Evidencia histórica exacta:</b> ${all.length} registro(s), ${approved} aprobado(s) legacy${failed?' y '+failed+' no aprobado(s)':''}. Una aprobación del mismo proyecto permanece vigente salvo vencimiento explícito o solicitud durable de re-certificación.</div>
      ${bankNotice()}
    </div>`;})()}`}`;
  setTimeout(()=>{
    if(CX.certStore._mountToken!==mountToken||!document.getElementById('certIA'))return;
    const ckData={
      cert:['Shoppers certificados (18)','<table class="tbl"><thead><tr><th>Shopper</th><th>Score</th><th>Fecha</th></tr></thead><tbody>'+['Evaluador 01|92|2026-05-12','Evaluador 03|88|2026-05-14','Evaluador 05|85|2026-05-20','Evaluador 07|90|2026-06-02'].map(r=>{const[n,s,f]=r.split('|');return `<tr><td><b>${n}</b></td><td>${CX.ui.bdg(s+'%','g')}</td><td style="font-size:12px">${f}</td></tr>`;}).join('')+'<tr><td colspan="3" style="font-size:11px;color:var(--t3);text-align:center">+ 14 más</td></tr></tbody></table>'],
      prog:['En progreso (6)','<table class="tbl"><thead><tr><th>Shopper</th><th>Avance</th><th>Intentos</th></tr></thead><tbody>'+['Evaluador 09|60|1','Evaluador 12|40|1','Evaluador 14|75|2'].map(r=>{const[n,a,i]=r.split('|');return `<tr><td><b>${n}</b></td><td>${CX.ui.bdg(a+'%','a')}</td><td>${i}</td></tr>`;}).join('')+'</tbody></table>'],
      avg:['Aprobación promedio · 84%','<p style="font-size:13px;color:var(--t2);line-height:1.7">Promedio del último intento de cada shopper certificado. El requisito mínimo exige 80%; el banco de preguntas (borrador local, revisado por un humano) y el feedback dirigido suben este indicador con el tiempo.</p>'],
      gate:['Requisito de certificación','<p style="font-size:13px;color:var(--t2);line-height:1.7">El requisito mínimo está <b>'+((bank&&bank.gate)?'activo':'inactivo')+'</b>: '+((bank&&bank.gate)?('un shopper no puede ejecutar visitas del proyecto hasta aprobar (≥'+bank.gate+'%). Una vez por proyecto, con reintentos.'):'no hay un banco de preguntas publicado todavía para este proyecto.')+' Configúralo en ⚙️ Requisito y % mínimo.</p>'],
    };
    if(!_showFixtures){
      const all=(data.shoppers||[]).flatMap(s=>historicalEvidenceFor(s)),approvedRows=all.filter(x=>String(x.sourceLegacyStatus||'').toLowerCase()==='approved'),linked=(data.shoppers||[]).filter(s=>historicalEvidenceFor(s).length);
      ckData.hist=['Evidencias históricas ('+all.length+')',all.length?'<table class="tbl"><thead><tr><th>Shopper</th><th>Proyecto</th><th>Estado</th><th>Fecha</th></tr></thead><tbody>'+all.slice(0,100).map(x=>'<tr><td>'+String(x.shopperId||'—')+'</td><td>'+String(x.projectId||'—')+'</td><td>'+String(x.sourceLegacyStatus||x.status||'—')+'</td><td>'+String(x.sourceApprovedAt||x.presentedAt||'—')+'</td></tr>').join('')+'</tbody></table>':ui.empty('🏆','Sin evidencia histórica.')];
      ckData.linked=['Shoppers con evidencia ('+linked.length+')',linked.length?'<table class="tbl"><tbody>'+linked.slice(0,100).map(x=>'<tr><td><b>'+String(x.nombre||x.id)+'</b></td><td>'+historicalEvidenceFor(x).length+' registro(s)</td></tr>').join('')+'</tbody></table>':ui.empty('👥','Sin shoppers vinculados.')];
      ckData.approved=['Aprobaciones históricas ('+approvedRows.length+')',approvedRows.length?'<table class="tbl"><tbody>'+approvedRows.slice(0,100).map(x=>'<tr><td>'+String(x.shopperId||'—')+'</td><td>'+String(x.projectId||'—')+'</td><td>'+String(x.sourceApprovedAt||x.presentedAt||'—')+'</td></tr>').join('')+'</tbody></table>':ui.empty('🏆','Sin aprobaciones.')];
    }
    document.querySelectorAll('#certKpis [data-ck]').forEach(el=>el.addEventListener('click',()=>{const d=ckData[el.dataset.ck];if(d)ui.modal(d[0],d[1]);}));
    const ia=document.getElementById('certIA');
    if(ia)ia.addEventListener('click',()=>ui.modal('🤖 Crear certificación con IA · '+p.name,`
      <p style="font-size:12.5px;color:var(--t2);margin-bottom:10px">Carga el <b>instructivo / protocolo</b> del proyecto (o pega el texto). La generación se ejecuta en el backend con Vertex AI; el navegador no recibe credenciales.</p>
      <label class="lbl" for="ciAiName">Nombre de la certificación</label>
      <input type="text" class="inp" id="ciAiName" maxlength="120" placeholder="Ej. Protocolo de visitas · periodo actual" style="margin-bottom:9px">
      <input type="file" class="inp" id="ciF" accept=".pdf,.docx,.txt,.md,.csv,.json" style="padding:7px;margin-bottom:8px">
      <textarea class="inp" id="ciT" rows="4" placeholder="…o pega el instructivo / qué debe dominar el evaluador" style="margin-bottom:10px"></textarea>
      <div class="grid g2" style="gap:10px 12px;margin-bottom:6px"><div><label class="lbl">Nº de preguntas</label><input class="inp" id="ciN" type="number" value="10"></div><div><label class="lbl">% mínimo para aprobar</label><input class="inp" id="ciG" type="number" value="80"></div></div>
      <div style="text-align:right;margin-top:10px"><button class="btn btn-green btn-sm" id="ciGo">Generar banco con IA</button></div>
    `,{onMount:(ov,close)=>{ov.querySelector('#ciGo').addEventListener('click',async()=>{
      const btn=ov.querySelector('#ciGo'),n=+ov.querySelector('#ciN').value||10,g=+ov.querySelector('#ciG').value||80,pasted=(ov.querySelector('#ciT').value||'').trim();
      btn.disabled=true;btn.textContent='Generando…';
      try{
        const certificationName=CX.certStore.normalizeName(ov.querySelector('#ciAiName')?.value);
        const file=ov.querySelector('#ciF')?.files?.[0]||null;
        let extraction=null,fileTxt='';
        if(file){
          extraction=await CX.ai.extractAttachment(file);
          if(extraction.ok){
            fileTxt='\n\n[Texto extraído de "'+extraction.name+'" · '+extraction.format+' · calidad '+extraction.extraction_quality.label+']:\n'+extraction.text;
          }else if(!pasted || extraction.code==='ATTACHMENT_FORMAT_UNSUPPORTED'){
            const msg=extraction.code==='ATTACHMENT_FORMAT_UNSUPPORTED'?'Formato no soportado. Retira el archivo para usar el texto pegado o elige un PDF con texto, DOCX o archivo de texto.':
              extraction.code==='ATTACHMENT_TEXT_LAYER_INSUFFICIENT'?'El PDF no contiene una capa de texto suficiente. Pega el instructivo o usa una versión PDF con texto seleccionable; no se ejecuta OCR automáticamente.':
              'No fue posible extraer texto suficiente del archivo. Pega el instructivo para continuar.';
            throw new Error(msg);
          }else{
            extraction=null; // El texto pegado pasa a ser la fuente cuando falla la extracción.
          }
        }
        const txt=(pasted+fileTxt).trim(),textQuality=CX.ai.attachmentQuality(txt);
        if(!textQuality.sufficient)throw new Error('El instructivo no contiene texto suficiente para generar un banco revisable. Agrega contenido del protocolo antes de continuar.');
        if(!CX.ai?.ready?.())await CX.backendAI?.load?.();
        if(!CX.ai?.ready?.())throw new Error('AI_PROVIDER_NOT_CONFIGURED');
        const textSha=async value=>{const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(String(value||'')));return Array.from(new Uint8Array(digest)).map(x=>x.toString(16).padStart(2,'0')).join('');};
        const documentSource=extraction?{mode:'attachment',name:extraction.name,format:extraction.format,mime:extraction.mime,size:extraction.size,source_sha256:extraction.source_sha256||null,parser:extraction.parser||null,extraction_quality:extraction.extraction_quality,ocrExecuted:false}:{mode:'manual_text',name:'Texto pegado',format:'text',source_sha256:await textSha(txt),extraction_quality:textQuality,ocrExecuted:false};
        const generated=await CX.ai.ask(txt,{module:'certification',questionCount:n,gate:g,periodId:p.id,certificationName,sourceSha256:documentSource.source_sha256,sourceTitle:documentSource.name,documentSource});
        if(!(generated?.providerAck===true&&Array.isArray(generated.preguntas)&&generated.preguntas.length))throw new Error('AI_PROVIDER_ACK_REQUIRED');
        if(generated.preguntas.length!==n)throw new Error('Se generaron '+generated.preguntas.length+' de '+n+'; falta material suficiente para publicar el banco completo');
        if(!(generated?.committed===true&&generated?.readbackVerified===true&&generated?.item?.bank?.estado==='pending_review'))throw new Error('CERT_BANK_DURABLE_READBACK_REQUIRED');
        if(generated.preguntas.some(q=>!q?.fuente))throw new Error('CERT_BANK_SOURCE_REFERENCE_REQUIRED');
        if(String(generated.item?.bank?.certificationName||'')!==certificationName)
          throw new Error('CERT_BANK_NAME_PROVIDER_READBACK_MISMATCH');
        await CX.backend?.refresh?.();
        close();ui.toast('Banco generado por IA real y guardado · requiere revisión autorizada antes de publicarse.','ok',5200);CX.router?.nav?.('cert');
      }catch(error){
        ui.toast('No se pudo generar el banco: '+String(error?.message||error),'warn',5600);
      }finally{
        btn.disabled=false;btn.textContent='Generar banco con IA';
      }
    });},dismissOnBackdrop:false,dismissOnEscape:false}));
    if(bank?.estado==='pending_review'){
      const edit=document.createElement('button');edit.className='btn btn-soft btn-sm';edit.id='certReviewEdit';edit.textContent='Revisar y editar preguntas';ia.insertAdjacentElement('afterend',edit);
      edit.addEventListener('click',()=>{
        if(!CX.permissions.gate('certification.publish',CX.permissions.ctx({entityType:'certification_bank',entityId:p.id}),ui))return;
        let policy;
        try{policy=CX.backendCertifications?.reviewPolicy?.(p)||String(p.certificationReviewPolicy||p.certReviewPolicy||'authorized_admin').toLowerCase();}
        catch(_){ui.toast('No se pudo validar la política de revisión del proyecto. Vuelve a cargar la configuración.','warn');return;}
        const uid=String(CX.backendCertifications?.currentUid?.()||'');
        if(!uid){ui.toast('Sesión autenticada requerida.','warn');return;}
        if(['maker_checker','distinct_reviewer','two_person'].includes(policy)&&String(bank.generadoPorUid||'')===uid){
          ui.toast('Se requiere otra persona autorizada para revisar este banco.','warn');return;
        }
        if(!CX.certStore.connected()){ui.toast('El editor requiere un proveedor durable conectado.','warn');return;}
        ui.modal('Revisión versionada del banco',`
          <div style="font-size:12px;color:var(--t2);margin-bottom:12px" id="certReviewSource"></div>
          <label class="lbl" for="certReviewName">Nombre de la certificación</label>
          <input class="inp" type="text" id="certReviewName" maxlength="120" style="margin-bottom:10px">
          <div id="certReviewQuestions" style="max-height:54vh;overflow:auto"></div>
          <div id="certReviewDiff" style="white-space:pre-wrap;font-size:12px;color:var(--t2);max-height:120px;overflow:auto;margin:12px 0"></div>
          <div class="between"><button class="btn btn-soft btn-sm" id="certReviewPreview">Comparar cambios</button>
            <button class="btn btn-pr btn-sm" id="certReviewSave" disabled>Guardar revisión sin publicar</button></div>
        `,{onMount:(ov,close)=>{
          const source=ov.querySelector('#certReviewSource'),list=ov.querySelector('#certReviewQuestions');
          const preview=ov.querySelector('#certReviewPreview'),save=ov.querySelector('#certReviewSave'),diff=ov.querySelector('#certReviewDiff'),nameField=ov.querySelector('#certReviewName');
          nameField.value=String(bank.certificationName||bank.name||'');
          source.textContent='Fuente: '+String(bank.documentSource?.name||'Instructivo no identificado')+
            ' · SHA: '+String(bank.documentSource?.source_sha256||'sin hash')+' · versión '+String(bank.__resourceVersion||'sin versión');
          const fields=[];
          bank.preguntas.forEach((q,i)=>{
            const fieldset=document.createElement('fieldset');fieldset.style.cssText='border:1px solid var(--border);border-radius:10px;padding:12px;margin:10px 0';
            const legend=document.createElement('legend');legend.textContent='Pregunta '+(i+1);fieldset.appendChild(legend);
            const field=(label,value,multi=false)=>{
              const wrap=document.createElement('label');wrap.className='lbl';wrap.style.display='block';wrap.textContent=label;
              const control=document.createElement(multi?'textarea':'input');control.className='inp';control.value=String(value||'');
              control.style.margin='4px 0 8px';if(multi)control.rows=2;
              wrap.appendChild(control);fieldset.appendChild(wrap);return control;
            };
            const question=field('Enunciado',q.q,true),options=CX.certStore.editorOptions(q.ops).map((v,j)=>field('Opción '+(j+1),v));
            const wrap=document.createElement('label');wrap.className='lbl';wrap.textContent='Respuesta correcta';
            const correct=document.createElement('select');correct.className='sel';
            for(let j=0;j<4;j++){const option=document.createElement('option');option.value=String(j);option.textContent='Opción '+(j+1);correct.appendChild(option);}
            correct.value=String((q.ops||[]).indexOf(q.correcta));wrap.appendChild(correct);fieldset.appendChild(wrap);
            const explanation=field('Explicación',q.exp,true),reference=field('Referencia a fuente',q.fuente);
            list.appendChild(fieldset);fields.push({question,options,correct,explanation,reference});
          });
          const read=()=>fields.map(f=>{const ops=f.options.map(x=>x.value.trim()),choice=Number(f.correct.value);return {q:f.question.value.trim(),ops,correcta:ops[choice]||'',exp:f.explanation.value.trim(),fuente:f.reference.value.trim()};});
          const readName=()=>CX.certStore.normalizeName(nameField.value);
          const payload=()=>JSON.stringify({name:readName(),questions:read()});
          let previewed='';
          const invalidate=()=>{previewed='';save.disabled=true;};
          list.addEventListener('input',invalidate);list.addEventListener('change',invalidate);
          nameField.addEventListener('input',invalidate);
          preview.addEventListener('click',()=>{
            try{
              const next=read(),name=readName(),changed=next.flatMap((q,i)=>{
                const before=bank.preguntas[i]||{};
                return ['q','ops','correcta','exp','fuente'].some(k=>JSON.stringify(q[k])!==JSON.stringify(before[k]))?[i+1]:[];
              });
              const nameChanged=name!==String(bank.certificationName||bank.name||'').trim();
              diff.textContent=changed.length||nameChanged?[
                nameChanged?'Nombre actualizado: '+name:'',
                changed.length?'Preguntas modificadas: '+changed.join(', '):'',
                'La revisión conservará el historial y permanecerá pendiente de publicación.'
              ].filter(Boolean).join('\n'):'No hay cambios para guardar.';
              previewed=changed.length||nameChanged?payload():'';
              save.disabled=!previewed;
            }catch(error){invalidate();ui.toast('Revisa el nombre: entre 3 y 120 caracteres, sin etiquetas HTML.','warn');}
          });
          save.addEventListener('click',async()=>{
            let current='';
            try{current=payload();}catch(error){invalidate();ui.toast('Nombre de certificación no válido.','warn');return;}
            if(!previewed||previewed!==current){invalidate();ui.toast('Compara nuevamente los cambios antes de guardar.','warn');return;}
            save.disabled=true;
            try{
              const reply=await CX.certStore.reviewDraft(p.id,bank,read(),policy,readName());
              if(!(reply?.providerAck===true&&reply?.committed===true))throw new Error('CERT_REVIEW_ACK_REQUIRED');
              close();ui.toast('Revisión guardada en servidor · publicación pendiente.','ok');CX.router?.nav?.('cert');
            }catch(error){
              const code=String(error?.message||error);
              console.warn('CXORBIA_CERT_REVIEW_SAFE_ERROR',code.slice(0,120));
              ui.toast(code.includes('CERT_REVIEW_INVALID_QUESTION')
                ?'Completa las cuatro opciones diferentes, selecciona la respuesta correcta y agrega explicación y referencia a la fuente en cada pregunta.'
                :'No se pudo guardar la revisión. Comprueba tu sesión y vuelve a cargar el banco si alguien lo modificó.','warn');
              save.disabled=false;
            }
          });
        },dismissOnBackdrop:false,dismissOnEscape:false});
      });
      const publish=document.createElement('button');publish.className='btn btn-green btn-sm';publish.id='certPublish';publish.textContent='✓ Revisar y publicar banco';ia.insertAdjacentElement('afterend',publish);
      publish.addEventListener('click',async()=>{
        if(!CX.permissions.gate('certification.publish',CX.permissions.ctx({entityType:'certification_bank',entityId:p.id}),ui))return;
        publish.disabled=true;
        try{
          await CX.certStore.lifecycle('publish',p.id,bank);
          ui.toast('Banco revisado y publicado con confirmación del servidor.','ok',4200);CX.router?.nav?.('cert');
        }catch(error){
          const code=String(error?.message||'');
          const message=code.includes('DISTINCT_REVIEWER_REQUIRED')?'Este proyecto exige una persona revisora distinta a quien generó el banco.':
            code.includes('POLICY')?'No se pudo validar la política de revisión del proyecto. Vuelve a cargar la configuración.':
            code.includes('VERSION_CONFLICT')?'El banco cambió. Vuelve a cargarlo y revisa la versión actual antes de publicar.':
            'No se pudo confirmar la publicación. Comprueba tu sesión y vuelve a cargar el banco.';
          ui.toast(message,'warn',4800);
        }finally{publish.disabled=false;}
      });
    }
    const imp=document.getElementById('certImp');
    if(imp)imp.addEventListener('click',()=>ui.modal('Importar banco de preguntas',`
      <p style="font-size:12.5px;color:var(--t2);margin-bottom:10px">Importa JSON, CSV/TXT con separador | o pega el contenido. Se guarda como <b>pendiente de revisión</b>; nunca se publica automáticamente. En la revisión podrás completar las cuatro opciones, la explicación y la referencia a la fuente.</p>
      <div class="grid g2" style="gap:10px"><div><label class="lbl">Nombre de certificación</label><input class="inp" id="ciName" placeholder="Ej. Certificación principal"></div><div><label class="lbl">% mínimo</label><input class="inp" id="ciGate" type="number" min="1" max="100" value="80"></div></div>
      <input type="file" class="inp" id="ciImportFile" accept=".json,.csv,.txt,text/plain,application/json,text/csv" style="padding:7px;margin:10px 0">
      <textarea class="inp" id="ciImportText" rows="5" placeholder="pregunta | correcta | opción B | opción C"></textarea>
      <div style="text-align:right;margin-top:10px"><button class="btn btn-pr btn-sm" id="ciImportSave">Importar y guardar</button></div>
    `,{onMount:(ov,close)=>{
      ov.querySelector('#ciImportSave').addEventListener('click',async()=>{
        const btn=ov.querySelector('#ciImportSave'),file=ov.querySelector('#ciImportFile').files[0],name=(ov.querySelector('#ciName').value||'').trim()||'Certificación principal';
        btn.disabled=true;btn.textContent='Validando…';
        try{
          let raw=(ov.querySelector('#ciImportText').value||'').trim();if(file)raw+=(raw?'\n':'')+await file.text();if(!raw)throw new Error('BANK_CONTENT_REQUIRED');
          let preguntas=CX.certStore.parse(raw);
          if(!preguntas)preguntas=raw.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(line=>{const p=line.split('|').map(x=>x.trim()).filter(Boolean);return p.length>=3?{q:p[0],correcta:p[1],ops:[p[1],...p.slice(2)].filter((x,i,a)=>a.indexOf(x)===i),exp:''}:null;}).filter(Boolean);
          preguntas=CX.certStore.importQuestions(preguntas);
          const cid=CX.certStore.safeId(name),gate=Math.max(1,Math.min(100,+ov.querySelector('#ciGate').value||80)),revision='manual-'+Date.now().toString(36)+'-'+preguntas.length;
          const saved=await CX.certStore.save(p.id,{certificationId:cid,certificationName:name,preguntas,gate,required:true,estado:'pending_review',contentRevision:revision,generatedAt:new Date().toISOString(),generadoPorUid:String(CX.backendCertifications?.currentUid?.()||''),provider:'manual_import'},cid);
          if(!(saved?.providerAck===true&&saved?.committed===true))throw new Error('CERT_BANK_DURABLE_ACK_REQUIRED');
          window.CX_CERT_SELECTED_ID=String(saved.item?.id||CX.certStore.resourceId(p.id,cid));close();ui.toast('Banco importado y guardado · pendiente de revisión.','ok',4200);CX.router.nav('cert');
        }catch(error){
          btn.disabled=false;btn.textContent='Importar y guardar';
          const code=String(error?.message||error);
          ui.toast(code.includes('CERT_IMPORT_MAX_FOUR_OPTIONS')
            ?'No se importó el banco: cada pregunta admite como máximo cuatro opciones. Corrige el archivo y vuelve a intentarlo.'
            :'No se importó el banco: '+code,'warn',4800);
        }
      });
    },dismissOnBackdrop:false,dismissOnEscape:false}));
    const recert=document.getElementById('certRecert');
    if(recert)recert.addEventListener('click',()=>{
      const shoppers=CX.certStore.recertificationCandidates(data);
      ui.modal('🔄 Solicitar re-certificación · '+p.name,`
        <p style="font-size:12.5px;color:var(--t2);margin-bottom:12px">Pide a tus evaluadores volver a certificarse (cambió el instructivo, nueva ronda, o por vencimiento). Su certificación pasa a <b>pendiente</b> y se les notifica.</p>
        <label class="lbl">Alcance</label>
        <select class="sel" id="rcScope" style="margin-bottom:10px"><option value="all">Todos los shoppers del proyecto (certificados o no)</option><option value="one">Un shopper específico</option></select>
        <div id="rcOneWrap" style="display:none;margin-bottom:10px"><label class="lbl" for="rcSearch">Buscar shopper</label><input class="inp" id="rcSearch" type="search" placeholder="Nombre, código…" style="margin-bottom:8px"><label class="lbl" for="rcOne">Shopper</label><select class="sel" id="rcOne"><option value="">Selecciona un shopper</option></select><div id="rcOneCount" style="font-size:11px;color:var(--t3);margin-top:4px"></div></div>
        <div class="grid g2" style="gap:10px 12px;margin-bottom:10px">
          <div><label class="lbl">Motivo</label><select class="sel" id="rcReason"><option>Actualización del instructivo</option><option>Nueva ronda / periodo</option><option>Vencimiento de certificación</option><option>Bajo desempeño</option></select></div>
          <div><label class="lbl">Plazo (días)</label><input class="inp" id="rcDays" type="number" value="7"></div>
        </div>
        <label class="flex" style="gap:8px;font-size:12px;color:var(--t1);margin-bottom:6px"><input type="checkbox" id="rcNotif" checked> Notificar en su panel (in-app)</label>
        <div style="font-size:10.5px;color:var(--t3);margin-bottom:14px">🔒 La solicitud queda confirmada en servidor. Para un shopper específico, la opción de aviso crea una notificación en su panel; para todos, se actualiza el requisito al consultar su certificación. WhatsApp/correo no se envían hasta su activación por tenant.</div>
        <div style="text-align:right"><button class="btn btn-pr btn-sm" id="rcOk">Solicitar re-certificación</button></div>
      `,{onMount:(ov,close)=>{
        const sc=ov.querySelector('#rcScope'),one=ov.querySelector('#rcOne'),search=ov.querySelector('#rcSearch'),count=ov.querySelector('#rcOneCount');
        const updateOptions=()=>{
          const query=String(search.value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
          const matches=shoppers.filter(shopper=>[shopper.nombre,shopper.code,shopper.id].some(value=>
            String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().includes(query)));
          const previous=one.value;
          one.replaceChildren();
          const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Selecciona un shopper';one.appendChild(placeholder);
          matches.forEach(shopper=>{
            const option=document.createElement('option');option.value=String(shopper.id);
            option.textContent=String(shopper.nombre||shopper.id)+' · '+String(shopper.code||shopper.id);one.appendChild(option);
          });
          if(previous&&matches.some(shopper=>String(shopper.id)===previous))one.value=previous;
          else one.value='';
          count.textContent=matches.length+' de '+shoppers.length+' shoppers disponibles en este proyecto';
        };
        search.addEventListener('input',updateOptions);updateOptions();
        sc.addEventListener('change',()=>{ov.querySelector('#rcOneWrap').style.display=sc.value==='one'?'':'none';});
        ov.querySelector('#rcOk').addEventListener('click',async()=>{
          let target;
          try{target=CX.certStore.recertificationTarget(sc.value,one.value,shoppers);}
          catch(_){ui.toast('Selecciona un shopper válido antes de solicitar la re-certificación.','warn');return;}
          const btn=ov.querySelector('#rcOk'),all=target.scope==='all',shopperId=target.shopperId,who=all?'todos los shoppers del proyecto':(data.getShopper(shopperId)||{}).nombre||'el shopper';
          const reason=ov.querySelector('#rcReason').value,days=+ov.querySelector('#rcDays').value||7;btn.disabled=true;btn.textContent='Guardando…';
          try{
            if(!CX.backendCertifications?.requestRecertification)throw new Error('RECERT_PROVIDER_UNAVAILABLE');
            const result=await CX.backendCertifications.requestRecertification({scope:all?'all':'one',shopperId,reason,days,periodId:p.id});
            if(!(result?.providerAck===true&&result?.committed===true))throw new Error('RECERT_ACK_REQUIRED');
            if(ov.querySelector('#rcNotif').checked&&!all){
              const recertId=String(result?.entityId||result?.item?.id||'');
              if(!recertId||!CX.notif?.pushDurable)throw new Error('RECERT_NOTIFICATION_PROVIDER_UNAVAILABLE');
              const notice=await CX.notif.pushDurable({to:'shopper',shopperId,targetShopperIds:[shopperId],tipo:'recert',icon:'🔄',tono:'a',titulo:'Re-certificación requerida',txt:p.name+' · '+reason+' · plazo '+days+' días',nav:'cert',operational:true,entityType:'recertification',entityId:recertId,eventKey:'recertification_required',idempotencyKey:'recert.notice:'+recertId+':'+shopperId});
              if(!(notice?.providerAck===true&&notice?.committed===true))throw new Error('RECERT_NOTIFICATION_ACK_REQUIRED');
            }
            CX.automations?.fire?.('recert',{proyecto:p.name,motivo:reason,plazo:days});
            close();ui.toast('Re-certificación persistida para '+who+' · plazo '+days+' días.','ok',4400);
            window.CX_SCHEDULE_PROTECTED_AUTH_HR_RECONCILE?.('recertification_committed',true);
          }catch(error){
            ui.toast('No se pudo confirmar la re-certificación: '+String(error?.message||error),'warn',5200);btn.disabled=false;btn.textContent='Solicitar re-certificación';
          }
        });
      },dismissOnBackdrop:false,dismissOnEscape:false});
    });
    const voidButton=document.getElementById('certVoidTest');
    if(voidButton)voidButton.addEventListener('click',()=>{
      const tenantId=String(data?.ctx?.()?.tenantId||CX.BACKEND?.tenantId||CX.session?.user?.tenantId||'');
      const projectId=String(data.currentProjectId||'');
      const attempts=(Array.isArray(data.__protectedCertifications)?data.__protectedCertifications:[])
        .filter(row=>row?.recordType==='certification_attempt'&&row.providerAck===true
          &&row.tenantId===tenantId&&row.projectId===projectId
          &&/^attempt-[a-f0-9]{28}$/.test(String(row.id||''))
          &&row.status!=='voided_test'&&!row.voidedAt)
        .slice().sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
      ui.modal('🧪 Anular un intento de prueba',[
        '<p style="font-size:12.5px;color:var(--t2);line-height:1.6;margin-bottom:12px">Solo para <b>intentos de prueba</b> que hayas identificado. La anulación deshabilita ese resultado, pero <b>conserva el registro histórico y su auditoría</b>. No afecta otros intentos, bancos, HR ni certificaciones de otras personas.</p>',
        '<label class="lbl" for="cvAttempt">Intento exacto</label><select class="sel" id="cvAttempt" style="margin-bottom:10px"><option value="">Selecciona un intento</option></select>',
        '<label class="lbl" for="cvReason">Motivo documentado</label><textarea class="inp" id="cvReason" maxlength="300" rows="2" placeholder="Ej. Intento realizado en la validación DEV del módulo de certificaciones" style="margin-bottom:10px"></textarea>',
        '<label class="lbl" for="cvConfirm">Para confirmar, escribe ANULAR PRUEBA</label><input class="inp" id="cvConfirm" autocomplete="off" placeholder="ANULAR PRUEBA" style="margin-bottom:12px">',
        '<div style="font-size:11px;color:var(--t3);margin-bottom:12px">No existe eliminación masiva ni borrado físico. Si un shopper tiene otra certificación válida, seguirá vigente. Para renovar una aprobación histórica válida utiliza la re-certificación individual.</div>',
        '<div style="text-align:right"><button class="btn btn-pr btn-sm" id="cvCommit">Anular intento seleccionado con ACK</button></div>'
      ].join(''),{onMount:(ov,close)=>{
        const select=ov.querySelector('#cvAttempt'),commit=ov.querySelector('#cvCommit');
        attempts.forEach(row=>{
          const shopper=data.getShopper?.(row.shopperId);
          const option=document.createElement('option');option.value=row.id;
          option.textContent=String(shopper?.nombre||row.shopperId)+' · '+String(row.createdAt||'').slice(0,16)
            +' · '+String(row.score||0)+'% · '+String(row.bankResourceId||'');
          select.appendChild(option);
        });
        if(!attempts.length){
          commit.disabled=true;
          ui.toast('No hay intentos confirmados disponibles en este proyecto; comprueba la carga protegida.','warn');
        }
        commit.addEventListener('click',async()=>{
          const selected=attempts.find(row=>row.id===select.value),reason=String(ov.querySelector('#cvReason').value||'').trim();
          if(!selected||reason.length<12||ov.querySelector('#cvConfirm').value!=='ANULAR PRUEBA'){
            ui.toast('Selecciona un intento de prueba, explica el motivo y escribe ANULAR PRUEBA.','warn');return;
          }
          if(!CX.backendCertifications?.voidTestAttempt){
            ui.toast('La anulación protegida no está disponible; no se modificó el historial.','warn');return;
          }
          commit.disabled=true;commit.textContent='Confirmando con servidor…';
          try{
            const result=await CX.backendCertifications.voidTestAttempt({attemptId:selected.id,
              shopperId:selected.shopperId,bankResourceId:selected.bankResourceId,
              expectedCreatedAt:selected.createdAt,reason,confirmation:'ANULAR PRUEBA'});
            if(result?.providerAck!==true||result?.readbackVerified!==true)throw new Error('CERT_TEST_VOID_ACK_MISSING');
            close();ui.toast('Intento de prueba anulado y verificado; historial preservado.','ok',4800);
            window.CX_SCHEDULE_PROTECTED_AUTH_HR_RECONCILE?.('cert_test_void_committed',true);
            CX.router?.nav?.('cert');
          }catch(error){
            ui.toast('No se confirmó la anulación. Revisa la sesión y el intento exacto.','warn',5200);
            commit.disabled=false;commit.textContent='Anular intento seleccionado con ACK';
          }
        });
      },dismissOnBackdrop:false,dismissOnEscape:false});
    });
    const gate=document.getElementById('certGate');
    if(gate)gate.addEventListener('click',()=>{
      if(!bank){ui.toast('Selecciona o crea una certificación primero.','warn');return;}
      ui.modal('Requisito de certificación · '+(bank.certificationName||bank.certificationId||'principal'),`
        <label class="lbl">% mínimo para aprobar</label><input class="inp" id="gtMin" type="number" min="1" max="100" value="${bank.gate||80}" style="margin-bottom:10px">
        <label class="flex" style="gap:8px;font-size:12.5px;color:var(--t1);margin-bottom:14px"><input type="checkbox" id="gtReq" ${bank.required===false?'':'checked'}> Obligatoria antes de ejecutar visitas cuando corresponda</label>
        <div class="between"><button class="btn btn-ghost btn-sm" id="gtWithdraw" style="color:var(--red)">Retirar banco</button><button class="btn btn-pr btn-sm" id="gtSave">Guardar con ACK</button></div>
          <div id="gtWithdrawConfirmation" hidden role="group" aria-label="Confirmar retiro de banco" style="margin-top:12px;padding:12px;border:1px solid var(--red);border-radius:8px">
            <p role="alert" style="font-size:12.5px;margin-bottom:10px">Este banco dejará de estar disponible. Los intentos históricos se conservan. Escribe RETIRAR para confirmar.</p>
            <label class="lbl" for="gtWithdrawPhrase">Confirmación de retiro</label>
            <input class="inp" id="gtWithdrawPhrase" type="text" autocomplete="off" placeholder="RETIRAR" style="margin-bottom:10px">
            <div class="between"><button class="btn btn-ghost btn-sm" id="gtWithdrawCancel">Cancelar</button><button class="btn btn-pr btn-sm" id="gtWithdrawConfirm" disabled>Confirmar retiro con ACK</button></div>
          </div>
      `,{onMount:(ov,close)=>{
        ov.querySelector('#gtSave').addEventListener('click',async()=>{
          const btn=ov.querySelector('#gtSave'),next=Object.assign({},bank,{gate:Math.max(1,Math.min(100,+ov.querySelector('#gtMin').value||80)),required:ov.querySelector('#gtReq').checked,updatedAt:new Date().toISOString()});delete next.__resourceId;delete next.__resourceVersion;
          btn.disabled=true;try{const saved=CX.certStore.connected()?await CX.certStore.lifecycle('configure',p.id,bank,{gate:next.gate,required:next.required}):await CX.certStore.save(p.id,next,bank.certificationId);if(!(saved?.providerAck===true&&saved?.committed===true))throw new Error('CERT_GATE_ACK_REQUIRED');close();ui.toast('Requisito guardado con ACK remoto.','ok');CX.router.nav('cert');}catch(error){btn.disabled=false;ui.toast('No se guardó el requisito.','warn');}
        });
        const withdraw=ov.querySelector('#gtWithdraw'),withdrawPanel=ov.querySelector('#gtWithdrawConfirmation'),withdrawPhrase=ov.querySelector('#gtWithdrawPhrase'),withdrawConfirm=ov.querySelector('#gtWithdrawConfirm');
        withdraw.addEventListener('click',()=>{
          withdrawPanel.hidden=false;withdraw.disabled=true;withdrawPhrase.focus();
        });
        ov.querySelector('#gtWithdrawCancel').addEventListener('click',()=>{
          withdrawPanel.hidden=true;withdraw.disabled=false;withdrawPhrase.value='';withdrawConfirm.disabled=true;withdraw.focus();
        });
        withdrawPhrase.addEventListener('input',()=>{
          withdrawConfirm.disabled=withdrawPhrase.value.trim()!=='RETIRAR';
        });
        withdrawConfirm.addEventListener('click',async()=>{
          if(withdrawPhrase.value.trim()!=='RETIRAR')return;
          withdrawConfirm.disabled=true;
          try{const removed=await CX.certStore.clear(p.id,bank.__resourceId||bank.certificationId);if(!(removed?.providerAck===true&&removed?.committed===true))throw new Error('CERT_BANK_DELETE_ACK_REQUIRED');window.CX_CERT_SELECTED_ID='';close();ui.toast('Banco retirado con ACK remoto.','ok');CX.router.nav('cert');}catch(error){withdrawConfirm.disabled=false;ui.toast('No se retiró el banco.','warn');}
        });
      },dismissOnBackdrop:false,dismissOnEscape:false});
    });
  },0);
  return html;
});
