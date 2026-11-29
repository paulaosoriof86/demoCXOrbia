/* ============================================================
   CXOrbia · Backend bridge para Tablón/Novedades
   ------------------------------------------------------------
   No modifica módulos UI. Conecta datos vivos Firestore al store
   CX.notif cuando el preview/backend está activo.
   ============================================================ */
window.CX = window.CX || {};

(function(){
  const cfg = CX.BACKEND || {};
  const col = cfg.collections || {};
  let loaded = false;
  let readSetCache = new Set();
  let readSetUserId = '';
  let supportTicketCache = [];

  function emit(name, payload){ if(CX.bus) CX.bus.emit(name, payload || {}); }
  function tenantId(){ return cfg.tenantId || 'tya'; }
  function role(){ return (CX.session && CX.session.role) || 'admin'; }
  function uid(){ try{ return firebase.auth().currentUser && firebase.auth().currentUser.uid || ''; }catch(_){ return ''; } }
  function currentEmail(){ try{ return firebase.auth().currentUser && firebase.auth().currentUser.email || ''; }catch(_){ return ''; } }
  function currentProjectId(){ return (CX.data && CX.data.currentProjectId) || cfg.defaultProjectId || ''; }
  function shopperId(){ try{return String(CX.backendAuth?.context?.()?.shopperId||(CX.session?.user&&CX.session.user.shopperId)||(CX.session&&CX.session.shopperId)||'');}catch(_){return String((CX.session?.user&&CX.session.user.shopperId)||(CX.session&&CX.session.shopperId)||'');} }
  function country(){ return (CX.session && (CX.session.country || CX.session.pais || CX.session.scopeCountry)) || ''; }
  function db(){ return window.firebase && firebase.apps && firebase.apps.length ? firebase.firestore() : null; }
  function tenantRef(){ const d = db(); return d ? d.collection(col.tenants || 'tenants').doc(tenantId()) : null; }
  function bulletinsCol(){ const t = tenantRef(); return t ? t.collection(col.bulletins || 'bulletins') : null; }
  function readsCol(){ const t = tenantRef(); return t ? t.collection(col.bulletinReads || 'bulletinReads') : null; }

  function nowLabel(value){
    if(!value) return 'vigente';
    try{
      const d = value.toDate ? value.toDate() : new Date(value);
      if(Number.isNaN(d.getTime())) return 'vigente';
      return d.toLocaleDateString('es-419', {day:'2-digit', month:'short', year:'numeric'});
    }catch(_){ return 'vigente'; }
  }

  function canonicalDate(value){
    if(!value)return null;
    try{
      const date=value.toDate?value.toDate():new Date(typeof value==='object'&&Number.isFinite(value.seconds)?value.seconds*1000:value);
      return Number.isFinite(date.getTime())?date.toISOString():null;
    }catch(_){return null;}
  }

  function tone(priority){
    return {urgent:'r', high:'a', normal:'b', low:'g'}[priority] || 'b';
  }

  function icon(type){
    return {news:'📢', task:'📝', alert:'⚠️', request:'📌', training:'🎓', finance:'💰', certification:'🏆'}[type] || '🔔';
  }

  /* R22: Human display is independent of immutable Firestore source/audit text. */
  function noticeHumanCopy(d){
    const original=String(d.body || d.text || '').trim();
    if(!original)return '';
    const technical=/\bhr_20\d{2}[-_][a-z0-9_-]+\b|\b(?:OPS|FINANCE|BULLETIN|AUTH|CERT|HR)_[A-Z0-9_]{3,}\b|\b(?:entityId|hrRowId|shopperId|idempotencyKey)\s*[:=]/i.test(original);
    if(!technical)return original;
    const kind=String(d.type||'').toLowerCase();
    const entity=String(d.entityType||'').toLowerCase();
    if(entity==='visit'){
      const detail='Consulta Mis Visitas para verificar los detalles.';
      if(kind==='cancel'){
        if(/\brechazad[ao]\b/i.test(original))return 'Tu solicitud de cancelación no fue aprobada. '+detail;
        if(/\baprobad[ao]\b/i.test(original))return 'Tu solicitud de cancelación fue aprobada. '+detail;
        return 'Hay una actualización de tu solicitud de cancelación. '+detail;
      }
      if(kind==='reprog'){
        if(/\brechazad[ao]\b/i.test(original))return 'La solicitud de reprogramación no fue aprobada. '+detail;
        if(/\baprobad[ao]\b/i.test(original))return 'La solicitud de reprogramación fue aprobada. '+detail;
        return 'Hay una actualización de la reprogramación de tu visita. '+detail;
      }
      return 'Hay una actualización relacionada con tu visita. '+detail;
    }
    return 'Tienes una notificación nueva. Abre el detalle para consultar la información disponible.';
  }

  function normalize(doc, readSet){
    const d = Object.assign({id:doc.id}, doc.data ? doc.data() : doc);
    const firstRole = Array.isArray(d.targetRoles) && d.targetRoles.length ? d.targetRoles[0] : role();
    return {
      id: d.id,
      to: d.toRole || firstRole || 'admin',
      tipo: d.type || 'news',
      icon: d.icon || icon(d.type),
      tono: d.tone || tone(d.priority),
      titulo: d.title || 'Novedad',
      txt: d.body || d.text || '',
      displayText: noticeHumanCopy(d),
      fecha: nowLabel(d.createdAt || d.activeFrom),
      createdAt: canonicalDate(d.createdAt || d.activeFrom),
      activeFrom: canonicalDate(d.activeFrom),
      resolvedAt: canonicalDate(d.resolvedAt),
      expiredAt: canonicalDate(d.expiredAt),
      actionRequired: d.actionRequired === true,
      requestCycleId: d.requestCycleId || null,
      tenantId: d.tenantId || null,
      targetAll: d.targetAll === true,
      leida: readSet.has(d.id),
      nav: d.actionRoute || d.nav || '',
      para: d.targetLabel || '',
      priority: d.priority || 'normal',
      targetShopperIds: Array.isArray(d.targetShopperIds)?d.targetShopperIds.map(String):[],
      targetProjectIds: Array.isArray(d.targetProjectIds)?d.targetProjectIds.map(String):[],
      projectId: d.projectId || null,
      periodId: d.periodId || null,
      entityType: d.entityType || null,
      entityId: d.entityId || null,
      eventKey: d.eventKey || null,
      operational: d.operational === true,
      accion: d.action || d.accion || undefined,
      idempotencyKey: d.idempotencyKey || null,
      source: 'firestore',
    };
  }

  async function getReadSet(userId){
    const out = new Set();
    const c = readsCol();
    if(!c || !userId) return out;
    try{
      const snap = await c.where('userId', '==', userId).get();
      snap.forEach(doc=>{ const d = doc.data() || {}; if(d.bulletinId) out.add(d.bulletinId); });
    }catch(e){ console.warn('[CX.backend-bulletins] No se pudieron leer estados de lectura', e); }
    return out;
  }

  async function queryBulletinsForUser(){
    const c = bulletinsCol();
    if(!c) return [];
    const r = role();
    const userId = uid();
    const sid = shopperId();
    const projectId = currentProjectId();
    const scopeCountry = country();
    const seen = new Map();
    const queries = [];

    if(['super','admin','ops','coordinador'].includes(r)){
      queries.push(c.where('status','==','active'));
    }else{
      queries.push(c.where('targetAll','==',true));
      queries.push(c.where('targetTenants','array-contains',tenantId()));
      queries.push(c.where('targetRoles','array-contains',r));
      if(userId) queries.push(c.where('targetUserIds','array-contains',userId));
      if(sid) queries.push(c.where('targetShopperIds','array-contains',sid));
      if(projectId) queries.push(c.where('targetProjectIds','array-contains',projectId));
      if(scopeCountry) queries.push(c.where('targetCountries','array-contains',scopeCountry));
    }

    for(const q of queries){
      try{
        const snap = await q.get();
        snap.forEach(doc=>{
          const d = doc.data ? doc.data() : {};
          /* Role/project queries can return a targeted operational notice to
             everyone in that role. An explicit shopper target is authoritative. */
          if(r==='shopper'){
            const targets=Array.isArray(d.targetShopperIds)?d.targetShopperIds.map(String).filter(Boolean):[];
            if(targets.length&&(!sid||!targets.includes(String(sid))))return;
            const projects=Array.isArray(d.targetProjectIds)?d.targetProjectIds.map(String).filter(Boolean):[];
            if(projects.length&&(!projectId||!projects.includes(String(projectId))))return;
          }
          if((d.status || 'active') === 'active') seen.set(doc.id, doc);
        });
      }catch(e){ console.warn('[CX.backend-bulletins] Consulta omitida', e); }
    }
    return Array.from(seen.values());
  }

  async function load(){
    const userId = uid();
    if(!cfg.enabled || !cfg.previewMode || !window.firebase || !firebase.apps || !firebase.apps.length || !CX.notif) return [];
    const readSet = await getReadSet(userId);
    readSetCache = readSet;
    readSetUserId = userId;
    const docs = await queryBulletinsForUser();
    const items = docs.map(doc=>normalize(doc, readSet));
    /* Replace the previous authenticated Firestore feed even when the current result is empty.
       Never keep previous-session notices as if they belonged to the current principal. */
    if(uid()!==userId) return [];
    CX.notif._items = items.concat((CX.notif._items || []).filter(x=>x.source !== 'firestore'));
    emit('notif', {source:'firestore', count:items.length});
    loaded = true;
    window.CX_BACKEND_BULLETINS_STATUS = {source:'firestore', count:items.length, role:role(), email:currentEmail(), at:new Date().toISOString()};
    return items;
  }

  async function markRead(bulletinId){
    const c = readsCol();
    const userId = uid();
    if(!c || !bulletinId || !userId) throw new Error('BULLETIN_READ_PROVIDER_UNAVAILABLE');
    const id = userId + '_' + bulletinId;
    await c.doc(id).set({tenantId:tenantId(), bulletinId, userId, readAt:new Date().toISOString()}, {merge:true});
    const readback = await c.doc(id).get({source:'server'});
    const data = readback.exists ? (readback.data() || {}) : null;
    if(!data || String(data.bulletinId||'')!==String(bulletinId) || String(data.userId||'')!==String(userId)) throw new Error('BULLETIN_READ_DURABLE_READBACK_FAILED');
    if(readSetUserId!==userId){readSetCache=new Set();readSetUserId=userId;}
    readSetCache.add(String(bulletinId));
    emit('novedades',{source:'firestore',bulletinId:String(bulletinId),read:true});
    return {ok:true,status:'committed',committed:true,providerAck:true,successUiAllowed:true,bulletinId:String(bulletinId),userId:String(userId)};
  }

  function isRead(bulletinId){
    const userId=uid();
    return !!userId && readSetUserId===userId && readSetCache.has(String(bulletinId));
  }

  function readIds(){
    const userId=uid();
    return userId && readSetUserId===userId ? Array.from(readSetCache) : [];
  }

  async function refreshReads(){
    const userId=uid();
    if(!userId)throw new Error('BULLETIN_READ_AUTH_REQUIRED');
    readSetCache=await getReadSet(userId);
    readSetUserId=userId;
    emit('novedades',{source:'firestore',readCount:readSetCache.size});
    return {ok:true,providerAck:true,readCount:readSetCache.size};
  }

  async function markAllRead(items){
    const list = items || (CX.notif && CX.notif._items) || [];
    await Promise.all(list.filter(x=>x && x.id).map(x=>markRead(x.id)));
  }

  function stableBulletinId(value){
    return 'evt-'+String(value||'').trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,180);
  }

  async function createBulletin(data){
    const c = bulletinsCol();
    if(!c) throw new Error('Firestore no inicializado para bulletins');
    const payload = Object.assign({
      tenantId: tenantId(),
      status: 'active',
      type: 'news',
      priority: 'normal',
      createdAt: new Date().toISOString(),
      createdBy: uid(),
      createdByEmail: currentEmail(),
    }, data || {});
    if(!payload.id&&payload.idempotencyKey)payload.id=stableBulletinId(payload.idempotencyKey);
    const ref = payload.id ? c.doc(payload.id) : c.doc();
    await ref.set(payload, {merge:true});
    return Object.assign({id:ref.id}, payload);
  }

  function supportNormalize(doc){
    const d=Object.assign({id:doc.id},doc.data?doc.data():doc);
    return {
      id:String(d.id||''),version:d.version??d.updatedAt??'source-current',de:d.supportRequesterName||d.createdByEmail||'Usuario',rol:d.supportRequesterRole||'shopper',
      tipo:d.supportType||'Plataforma',asunto:d.supportSubject||d.title||'Solicitud de soporte',detalle:d.supportDetail||d.body||'',
      estado:d.supportStatus||'abierto',prio:d.supportPriority||'media',fecha:String(d.createdAt||'').slice(0,10)||new Date().toISOString().slice(0,10),
      nota:d.supportNote||'',responsable:d.supportOwnerName||'',requesterUserId:d.supportRequesterUserId||'',requesterShopperId:d.supportRequesterShopperId||'',
      providerAck:true,source:'firestore'
    };
  }

  async function querySupportDocs(){
    const c=bulletinsCol();
    if(!c)return [];
    const r=role(),userId=uid(),sid=shopperId(),seen=new Map(),queries=[];
    if(['super','admin','ops','coordinador'].includes(r))queries.push(c.where('status','==','active'));
    else{
      if(userId)queries.push(c.where('supportRequesterUserId','==',userId));
      if(sid)queries.push(c.where('supportRequesterShopperId','==',sid));
    }
    for(const q of queries){
      try{const snap=await q.get();snap.forEach(doc=>{const d=doc.data()||{};if(d.entityType==='support_ticket'&&(d.status||'active')==='active')seen.set(doc.id,doc);});}
      catch(e){console.warn('[CX.backend-bulletins] Consulta de soporte omitida',e);}
    }
    return Array.from(seen.values());
  }

  async function listSupportTickets(){
    const docs=await querySupportDocs();
    supportTicketCache=docs.map(supportNormalize).sort((a,b)=>String(b.fecha).localeCompare(String(a.fecha)));
    return supportTicketCache.map(x=>Object.assign({},x));
  }

  function cachedSupportTickets(){return supportTicketCache.map(x=>Object.assign({},x));}

  function clientCollaborationScope(){
    const auth=CX.backendAuth?.context?.()||{},context=CX.data?.ctx?.()||{};
    const state=window.CX_BACKEND_AUTHORIZED_STATE||{},principal=state.principal||{};
    const scope={tenantId:String(auth.tenantId||''),projectId:String(context.projectId||CX.data?.currentProjectId||''),periodId:String(context.periodId||CX.data?.period?.()?.id||CX.data?.currentPeriodId||''),actorUid:uid(),role:String(auth.role||''),generation:String(window.CX_PROTECTED_AUTH_HR_AUTHORITY?.sessionGeneration||'')};
    const client=['cliente','client'].includes(scope.role),operator=['super','admin','ops','coordinador'].includes(scope.role);
    const principalBound=String(principal.actorUid||'')===scope.actorUid&&String(state.tenantId||'')===scope.tenantId&&String(principal.tenantId||'')===scope.tenantId&&String(principal.role||'')===scope.role&&principal.authNamespace===auth.authNamespace&&JSON.stringify((principal.projectIds||[]).map(String).sort())===JSON.stringify((auth.projectIds||[]).map(String).sort());
    if(auth.authenticated!==true||!scope.actorUid||!principalBound||auth.authNamespace!=='staff'||(!client&&!operator)||!scope.tenantId||!scope.projectId||!scope.periodId||(scope.role!=='super'&&!(auth.projectIds||[]).map(String).includes(scope.projectId)))throw new Error('CLIENT_COLLABORATION_SCOPE_DENIED');
    return scope;
  }

  async function listClientCollaboration({servicesOnly=false}={}){
    const scope=clientCollaborationScope(),database=db();
    if(!database)throw new Error('CLIENT_COLLABORATION_SERVER_UNAVAILABLE');
    const c=database.collection(col.tenants||'tenants').doc(scope.tenantId).collection(col.bulletins||'bulletins');
    const client=['cliente','client'].includes(scope.role);
    const q=client?c.where('targetUserIds','array-contains',scope.actorUid):c.where('status','==','active');
    const snapshot=await q.get({source:'server'});
    if(snapshot.metadata?.fromCache===true)throw new Error('CLIENT_COLLABORATION_SERVER_READ_REQUIRED');
    if(JSON.stringify(clientCollaborationScope())!==JSON.stringify(scope))throw new Error('CLIENT_COLLABORATION_SESSION_CHANGED');
    const entries=[];
    snapshot.forEach(doc=>{
      const row=doc.data()||{};
      if(row.entityType!=='client_collaboration'||row.status!=='active'||row.tenantId!==scope.tenantId||row.projectId!==scope.projectId||row.periodId!==scope.periodId||!(servicesOnly?row.kind==='service':['nps','note','meeting'].includes(row.kind))||(client&&row.requesterUid!==scope.actorUid))return;
      const fields=['kind','tenantId','projectId','periodId','requesterUid','requesterName','createdAt','version','score','comment','subject','detail','date','time','mode','timeZone'];
      const value={id:doc.id,status:String(row.collaborationStatus||'pending')};
      fields.forEach(k=>{if(row[k]!==undefined)value[k]=row[k];});entries.push(value);
    });
    entries.sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||''))||String(a.id).localeCompare(String(b.id)));
    return {ok:true,source:'firestore_server',...scope,entries};
  }


  function patchNotifWrites(){
    if(!CX.notif || CX.notif.__backendBulletinsWrapped) return;
    const originalMarkRead = CX.notif.markRead;
    const originalMarkAllRead = CX.notif.markAllRead;
    const originalPush = CX.notif.push;

    /* R22: provider/server ACK precedes local read presentation.
       On failure the notification remains unread and can be retried safely. */
    CX.notif.markRead = function(id){
      return markRead(id).then(ack=>{
        if(!(ack?.ok===true&&ack?.providerAck===true&&ack?.successUiAllowed===true))return {ok:false,status:'blocked',providerAck:false,successUiAllowed:false};
        originalMarkRead.call(this,id);
        return ack;
      }).catch(error=>{
        console.warn('[CX.backend-bulletins] markRead no persistido',String(error?.code||'BULLETIN_READ_PROVIDER_UNCONFIRMED'));
        return {ok:false,status:'blocked',providerAck:false,successUiAllowed:false};
      });
    };

    CX.notif.markAllRead = function(roleArg){
      const before = this.for ? this.for(roleArg) : this._items;
      return markAllRead(before).then(()=>{
        originalMarkAllRead.call(this,roleArg);
        return {ok:true,status:'committed',providerAck:true,successUiAllowed:true};
      }).catch(error=>{
        console.warn('[CX.backend-bulletins] markAllRead no persistido',String(error?.code||'BULLETIN_READ_PROVIDER_UNCONFIRMED'));
        return {ok:false,status:'blocked',providerAck:false,successUiAllowed:false};
      });
    };

    CX.notif.push = function(n){
      n=n||{};
      const shopperTargets=Array.isArray(n.targetShopperIds)?n.targetShopperIds.map(String).filter(Boolean):[];
      if(n.to==='shopper'&&(!shopperTargets.length||!n.idempotencyKey||!n.entityType||!n.entityId)){
        console.warn('[CX.backend-bulletins] shopper notification blocked: exact target/entity/idempotency required');
        return false;
      }
      const result = originalPush.call(this, n);
      if(cfg.previewMode && n.source !== 'firestore'){
        createBulletin({
          title: n.titulo || n.title || 'Novedad',
          body: n.txt || n.body || '',
          type: n.tipo || n.type || 'news',
          icon: n.icon,
          tone: n.tono,
          targetRoles: n.to ? [n.to] : ['admin'],
          actionRoute: n.nav || '',
          targetShopperIds:shopperTargets,
          targetProjectIds:Array.isArray(n.targetProjectIds)&&n.targetProjectIds.length?n.targetProjectIds:(currentProjectId()?[currentProjectId()]:[]),
          entityType:n.entityType||null,entityId:n.entityId||null,eventKey:n.eventKey||null,operational:n.operational===true,action:n.accion||n.action||null,idempotencyKey:n.idempotencyKey||null
        }).catch(e=>console.warn('[CX.backend-bulletins] push no persistido', e));
      }
      return result;
    };

    CX.notif.pushDurable = async function(n){
      n=n||{};
      const sid=String(n.shopperId||(Array.isArray(n.targetShopperIds)&&n.targetShopperIds[0])||'');
      if(n.to==='shopper'&&!sid)throw new Error('SHOPPER_NOTIFICATION_TARGET_REQUIRED');
      if(!n.idempotencyKey)throw new Error('NOTIFICATION_IDEMPOTENCY_REQUIRED');
      const saved=await createBulletin({
        title:n.titulo||n.title||'Novedad',body:n.txt||n.body||'',type:n.tipo||n.type||'request',icon:n.icon,tone:n.tono,
        targetRoles:n.to?[n.to]:['shopper'],targetShopperIds:sid?[sid]:[],targetProjectIds:currentProjectId()?[currentProjectId()]:[],
        actionRoute:n.nav||'',action:n.accion||n.action||null,entityType:n.entityType||null,entityId:n.entityId||null,eventKey:n.eventKey||null,
        operational:n.operational===true,idempotencyKey:n.idempotencyKey,targetLabel:n.targetLabel||''
      });
      /* Firestore set() is not by itself recipient-delivery proof. Require an independent
         server readback of the exact tenant/project/target before reporting confirmation. */
      const bulletinRef=bulletinsCol()?.doc(saved.id);
      if(!bulletinRef)throw new Error('NOTIFICATION_DURABLE_READBACK_UNAVAILABLE');
      const verified=await bulletinRef.get({source:'server'});
      const persisted=verified.exists?(verified.data()||{}):null;
      if(!persisted||
         String(persisted.tenantId||'')!==String(tenantId())||
         String(persisted.idempotencyKey||'')!==String(n.idempotencyKey)||
         String(persisted.entityType||'')!==String(n.entityType||'')||
         String(persisted.entityId||'')!==String(n.entityId||'')||
         (sid&&!Array.isArray(persisted.targetShopperIds))||
         (sid&&!persisted.targetShopperIds.map(String).includes(sid))||
         (currentProjectId()&&!Array.isArray(persisted.targetProjectIds))||
         (currentProjectId()&&!persisted.targetProjectIds.map(String).includes(String(currentProjectId())))){
        throw new Error('NOTIFICATION_DURABLE_READBACK_SCOPE_MISMATCH');
      }
      const item=normalize(verified,new Set());
      originalPush.call(this,item);
      return {ok:true,status:'committed',committed:true,providerAck:true,readback:true,successUiAllowed:true,entityId:saved.id,item};
    };

    CX.notif.__backendBulletinsWrapped = true;
  }

  function start(){
    if(!cfg.previewMode) return;
    patchNotifWrites();
    if(CX.bus && typeof CX.bus.on === 'function'){
      CX.bus.on('backend-ready', ()=>load().catch(e=>console.warn('[CX.backend-bulletins] load falló', e)));
      CX.bus.on('backend-auth-ready', ()=>setTimeout(()=>load().catch(()=>{}), 800));
    }
    /* The role-scoped notification feed must be refreshed after exact HR/Shopper identity
       hydration; an early auth-only read must not be the last read of the session. */
    window.addEventListener('cx:protected-auth-hr-authority-ready',()=>load().catch(e=>console.warn('[CX.backend-bulletins] authority readback failed',e)));
    window.addEventListener('focus',()=>{if(uid())load().catch(e=>console.warn('[CX.backend-bulletins] resume readback failed',e));});
    setTimeout(()=>{ if(!loaded) load().catch(()=>{}); }, 2500);
  }

  CX.backendBulletins = {load, markRead, markAllRead, isRead, readIds, refreshReads, createBulletin, listSupportTickets, cachedSupportTickets, clientCollaborationScope, listClientCollaboration, pushDurable:(n)=>CX.notif?.pushDurable?.(n)};

  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
