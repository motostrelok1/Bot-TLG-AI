/* Stage 8.4: explicit single-client synthetic transport. No external endpoint. */
(function(factory){
  'use strict';
  if(typeof module==='object'&&module.exports)module.exports=factory(require('./fixture-outbox.js'));
  else if(typeof window!=='undefined'&&window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html')window.FixtureAutoTransfer=factory(window.FixtureOutbox);
})(function(Outbox){
  'use strict';
  const ORIGIN='http://127.0.0.1:8765',MVP_COMMIT='1884f8283e7de7e30507e4eae9263c006de3e4b0';
  const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
  const result=(ok,code)=>({ok,code});
  const err=(code,retry=false)=>Object.assign(Error(code),{retry});
  const STORAGE_ERRORS=new Set(['storage_unconfirmed','storage_conflict','storage_limit','invalid_state','storage_unavailable']);
  const ERROR_CODES=new Set(['bad_request','invalid_batch','digest_mismatch','invalid_json','duplicate_json_key','body_too_large','unsupported_media_type','unsupported_content_encoding','unauthorized','forbidden_origin','forbidden_host','duplicate_header','not_found','method_not_allowed','body_timeout','expectation_failed','workspace_mismatch','batch_conflict','registry_limit','busy','bridge_unavailable','shutting_down','import_unconfirmed','invalid_mvp_receipt','mvp_version_mismatch','invalid_workspace','invalid_import_workspace','database_mismatch','workspace_changed','workspace_locked','unexpected_workspace_file','unsafe_workspace','workspace_closed','request_aborted']);
  function validateHealth(body){
    if(!exact(body,['version','mode','workspace_id','mvp_commit','status'])||body.version!==1||body.mode!=='fixture'||!Outbox.batchId(body.workspace_id)||body.mvp_commit!==MVP_COMMIT||body.status!=='ready')throw err('invalid_health');
    return body.workspace_id;
  }
  async function applyEnvelope(store,body,{accept=()=>true,httpStatus}={}){
    const snapshot=store.snapshot(),batch=store.currentBatch();
    if(!snapshot.workspace_id||!batch||!exact(body,['version','workspace_id','status','receipt'])||body.version!==1||body.workspace_id!==snapshot.workspace_id||!['verified','partial'].includes(body.status))throw err('invalid_envelope');
    if(httpStatus!==undefined&&httpStatus!==(body.status==='verified'?200:422))throw err('invalid_envelope');
    const all=Outbox.validateReceipt(body.receipt,batch,batch.events);
    if(all!==(body.status==='verified'))throw err('invalid_envelope');
    return store.applyReceipt(body.receipt,{accept,workspace_id:body.workspace_id});
  }
  const MAX_REPLY=500000;
  // JSON.parse alone silently accepts repeated keys, including escaped aliases.
  function parseReply(text){
    try{
      if(typeof text!=='string'||text.length>MAX_REPLY)throw Error();
      const value=JSON.parse(text);let i=0;
      const ws=()=>{while(i<text.length&&/[\t\n\r ]/.test(text[i]))i++;};
      function str(){const start=i++;while(i<text.length){const c=text[i++];if(c==='\\')i++;else if(c==='"')return JSON.parse(text.slice(start,i));}throw Error();}
      function val(depth){
        if(depth>10)throw Error();ws();
        if(text[i]==='{'){
          i++;ws();const keys=new Set();if(text[i]==='}') {i++;return;}
          while(true){ws();const k=str();if(keys.has(k))throw Error();keys.add(k);ws();i++;val(depth+1);ws();if(text[i++]==='}')return;}
        }else if(text[i]==='['){
          i++;ws();if(text[i]===']'){i++;return;}
          while(true){val(depth+1);ws();if(text[i++]===']')return;}
        }else if(text[i]==='"')str();
        else while(i<text.length&&!/[\t\n\r ,}\]]/.test(text[i]))i++;
      }
      val(0);return value;
    }catch{throw err('invalid_response');}
  }
  function decodeReply(bytes){
    try{if(bytes.byteLength>MAX_REPLY)throw Error();return parseReply(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
    catch{throw err('invalid_response');}
  }
  async function boundedJson(response){
    // The authorized local response is intentionally small; never accept an
    // arbitrarily long reply or non-JSON content as an ACK.
    const max=MAX_REPLY;
    if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')||''))throw err('invalid_response');
    const len=response.headers.get('content-length');
    if(len!==null&&(!/^\d+$/.test(len)||Number(len)>max))throw err('invalid_response');
    if(!response.body?.getReader)throw err('invalid_response');
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
    let size=0,text='';
    try{
      while(true){let item;try{item=await reader.read();}catch{throw err('network_error',true);}const {done,value}=item;if(done)break;size+=value.byteLength;if(size>max)throw err('invalid_response');text+=decoder.decode(value,{stream:true});}
      text+=decoder.decode();return parseReply(text);
    }catch(e){try{void reader.cancel().catch(()=>{});}catch{}throw e?.retry?e:err('invalid_response');}
    finally{reader.releaseLock();}
  }
  function create(store,{fetchImpl=(...args)=>fetch(...args),uuid=()=>crypto.randomUUID(),visible=()=>true,owned=()=>true,
    onChange=()=>{},schedule=(fn,ms)=>setTimeout(fn,ms),cancelTimer=id=>clearTimeout(id),now=()=>Date.now()}={}){
    let token=null,phase='disconnected',armed=false,job=null,controller=null,timer=null,generation=0;
    let attempt=0,attemptBatch=null,nextAt=null,retryAt=null,lastError=null,lastVerified=null,partial=null,blocked=false,fatal=false;
    const metrics={postAttempts:0,retryAttempts:0,verifiedBatches:0,verifiedEvents:0};
    const journal=[];
    function record(code,extra={}){journal.push({code,at:new Date(now()).toISOString(),...extra});if(journal.length>100)journal.shift();}
    const snapshot=()=>({phase,armed,inFlight:job!==null,connected:token!==null,attempt,nextAt,lastError,lastVerified,partial,blocked,canConnect:!fatal,metrics:{...metrics},journal:journal.map(e=>({...e}))});
    const emit=()=>{try{onChange(snapshot());}catch{}};
    function valid(g){
      if(g!==generation)return false;
      if(owned()&&visible())return true;
      const owner=owned();invalidate();
      if(!owner){token=null;blocked=true;fatal=true;lastError='ownership_lost';phase='error';record('ownership_lost');}
      else{phase=token?'paused':'disconnected';record('background_pause');}
      emit();return false;
    }
    const assertValid=g=>{if(!valid(g))throw err('operation_cancelled');};
    const clearTimer=()=>{if(timer!==null)cancelTimer(timer);timer=null;nextAt=null;};
    const invalidate=()=>{generation++;armed=false;clearTimer();controller?.abort();};
    function stopError(e){
      invalidate();lastError=ERROR_CODES.has(e?.message)||STORAGE_ERRORS.has(e?.message)||['request_timeout','network_error','invalid_response','invalid_health','invalid_envelope','invalid_receipt','receipt_digest_mismatch','operation_cancelled','partial_receipt','batch_changed','empty_queue','invalid_interval','no_active_batch'].includes(e?.message)?e.message:'transfer_failed';
      if(STORAGE_ERRORS.has(lastError)){blocked=true;fatal=true;token=null;}
      if(['unauthorized','forbidden_origin','forbidden_host','workspace_mismatch','invalid_health','mvp_version_mismatch'].includes(lastError))token=null;
      if(lastError==='workspace_mismatch')blocked=true;
      phase='error';record('error',{error:lastError});emit();
    }
    async function request(path,auth,body,timeout,g){
      assertValid(g);
      const ac=new AbortController();controller=ac;let expired=false,t;
      const deadline=new Promise((_,reject)=>{
        ac.signal.addEventListener('abort',()=>reject(err(expired?'request_timeout':'operation_cancelled',expired)),{once:true});
        t=schedule(()=>{expired=true;ac.abort();},timeout);
      });
      const exchange=(async()=>{
        let response;
        try{response=await fetchImpl(ORIGIN+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+auth,...(body===undefined?{}:{'Content-Type':'application/json'})},
          ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:ac.signal,cache:'no-store',credentials:'omit',redirect:'error',mode:'same-origin'});}
        catch{throw err('network_error',true);}
        if(response.redirected)throw err('invalid_response');
        const decoded=await boundedJson(response);
        return {status:response.status,body:decoded};
      })();
      try{return await Promise.race([exchange,deadline]);}
      finally{cancelTimer(t);if(!ac.signal.aborted)ac.abort();if(controller===ac)controller=null;}
    }
    function remoteError(r){
      if(!exact(r.body,['version','code'])||r.body.version!==1||!ERROR_CODES.has(r.body.code))throw err('invalid_response');
      throw err(r.body.code,[429,503,504].includes(r.status)&&['busy','bridge_unavailable','shutting_down','import_unconfirmed'].includes(r.body.code));
    }
    function track(fn){
      // A cancelled browser request can still finish on the server. No new
      // local operation until our previous promise settles.
      const promise=Promise.resolve().then(fn);job=promise;emit();
      return promise.finally(()=>{if(job===promise)job=null;emit();});
    }
    async function connect(value){
      if(job||armed||fatal||!visible()||!owned()||typeof value!=='string'||!(/^[0-9a-f]{64}$/).test(value))return result(false,'connect_not_allowed');
      invalidate();token=null;phase='connecting';lastError=null;partial=null;
      const g=generation;
      return track(async()=>{
        try{
          const r=await request('/api/v1/health',value,undefined,5000,g);assertValid(g);
          if(r.status!==200)remoteError(r);
          store.bindWorkspace(validateHealth(r.body));assertValid(g);
          token=value;blocked=false;phase='ready';record('connected');emit();return result(true,'connected');
        }catch(e){if(valid(g))stopError(e);return result(false,'connect_failed');}
      });
    }
    function plan(ms,g){
      if(!armed||!valid(g))return;
      clearTimer();phase='waiting';nextAt=now()+ms;
      timer=schedule(()=>{timer=null;nextAt=null;launch(g);},ms);emit();
    }
    async function tick(g){
      let batch;
      try{
        assertValid(g);
        store.assertCurrent();
        if(!store.snapshot().workspace_id||!token)throw err('workspace_mismatch');
        if(!store.snapshot().queued.length)return store.snapshot().interval*1000;
        batch=store.prepareBatch(store.currentBatch()?.id??uuid());
        if(batch.id!==attemptBatch){attemptBatch=batch.id;attempt=0;retryAt=null;}
        if(attempt>=5){stopError(err(lastError||'transfer_failed'));return null;}
        phase='sending';partial=null;emit();
        const sha256=await Outbox.digest(batch.events);assertValid(g);store.assertCurrent();
        retryAt=null;attempt++;metrics.postAttempts++;if(attempt>1)metrics.retryAttempts++;
        record('post_attempt',{attempt,events:batch.events.length});emit();assertValid(g);
        const r=await request('/api/v1/batches',token,{version:1,workspace_id:store.snapshot().workspace_id,batch_id:batch.id,sha256,events:batch.events},45000,g);
        assertValid(g);
        if(r.status!==200&&r.status!==422)remoteError(r);
        const ack=await applyEnvelope(store,r.body,{httpStatus:r.status,accept:()=>valid(g)&&armed});
        assertValid(g);
        if(!ack.ok){partial={verified:ack.verified,total:ack.total};stopError(err('partial_receipt'));return null;}
        lastVerified=new Date(now()).toISOString();metrics.verifiedBatches++;metrics.verifiedEvents+=ack.total;record('verified',{events:ack.total});lastError=null;attempt=0;attemptBatch=null;retryAt=null;emit();
        return store.snapshot().interval*1000;
      }catch(e){
        if(!valid(g))return null;
        if(e.retry&&batch&&attempt<5){lastError=e.message;const delay=[5000,10000,20000,40000][attempt-1];retryAt=now()+delay;record('retry_scheduled',{attempt,delay_ms:delay,error:lastError});return delay;}
        stopError(e);return null;
      }
    }
    function launch(g){
      if(!armed||job||!valid(g))return;
      track(()=>tick(g)).then(delay=>{if(delay!==null&&armed&&valid(g))plan(delay,g);},()=>{if(valid(g))stopError(err('transfer_failed'));});
    }
    function begin(interval,resume=false){
      if(job||armed||blocked||!token||!visible()||!owned()||!store.snapshot().workspace_id)return result(false,'start_not_allowed');
      if(resume&&phase!=='paused')return result(false,'resume_not_allowed');
      try{if(!resume)store.setTransferInterval(interval);}catch(e){stopError(e);return result(false,'start_failed');}
      invalidate();armed=true;phase='waiting';partial=null;
      if(!resume){attempt=0;attemptBatch=null;lastError=null;retryAt=null;}
      record(resume?'resumed':'started');
      if(resume&&retryAt!==null&&retryAt>now())plan(retryAt-now(),generation);
      else launch(generation);emit();return result(true,'started');
    }
    function pause(){if(armed||job&&phase==='connecting'){invalidate();phase=token?'paused':'disconnected';record('paused');emit();}}
    function stop(){invalidate();retryAt=null;phase=blocked?'error':token?'ready':'disconnected';record('stopped');emit();}
    function disconnect(){invalidate();retryAt=null;token=null;phase=blocked?'error':'disconnected';record('disconnected');emit();}
    return Object.freeze({connect,start:interval=>begin(interval),resume:()=>begin(store.snapshot().interval,true),pause,stop,disconnect,snapshot});
  }
  return Object.freeze({ORIGIN,MVP_COMMIT,create,validateHealth,applyEnvelope,parseReply,decodeReply,STORAGE_ERRORS});
});
