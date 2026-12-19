/* Stages 5–7: compose the local synthetic adapters; durable acknowledgement is a local test only. */
(function(factory){
  'use strict';
  if(typeof module==='object'&&module.exports) module.exports=factory(require('./fixture-navigation.js'),require('./fixture-cycle.js'),require('./fixture-events.js'),require('./fixture-outbox.js'));
  else if(typeof window!=='undefined'&&((window.location.protocol==='file:'&&window.location.pathname.endsWith('/fixtures/monitor.html'))||(window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html')))
    window.FixtureMonitor=factory(window.FixtureNavigation,window.FixtureCycle,window.FixtureEvents,window.FixtureOutbox);
})(function(Navigation,Cycle,Events,Outbox){
  'use strict';
  const KEY='bot-tlg-ai:synthetic-monitor:v1';
  const AUTO_KEY='bot-tlg-ai:synthetic-monitor-auto:v1';
  const IDS=Navigation.IDS;
  const source=Object.freeze(Object.fromEntries(IDS.map((id,i)=>[id,Events.IDS[i]])));
  const defaults=()=>({ids:[],maxCycles:2,intervalMs:3000,cycleDelayMs:5000,timeoutMs:3000,loadMs:500});
  const result=(ok,code,extra={})=>({ok,code,...extra});
  const bounded=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  function validateSettings(x,{allowEmpty=false}={}){
    if(!x||!Array.isArray(x.ids)||x.ids.length<(allowEmpty?0:1)||x.ids.length>3||
      !x.ids.every(id=>IDS.includes(id))||new Set(x.ids).size!==x.ids.length||
      !bounded(x.maxCycles,1,20)||!bounded(x.intervalMs,100,60000)||!bounded(x.cycleDelayMs,100,60000)||
      !bounded(x.timeoutMs,100,30000)||!bounded(x.loadMs,0,30000)) throw new Error('invalid_settings');
    return {ids:[...x.ids],maxCycles:x.maxCycles,intervalMs:x.intervalMs,cycleDelayMs:x.cycleDelayMs,timeoutMs:x.timeoutMs,loadMs:x.loadMs};
  }
  function validated(x,auto=false){
    if(!x||(auto?x.version!==3:![1,2].includes(x.version)))throw new Error('invalid_state');
    if(auto&&(!Object.hasOwn(x,'workspace_id')||(x.workspace_id!==null&&!Outbox.batchId(x.workspace_id))||!bounded(x.interval,1,60)))throw Error('invalid_state');
    const saved=Events.validateSaved(x.saved),settings=validateSettings(x.settings,{allowEmpty:true});
    const savedKeys=new Set(saved.map(Outbox.key));
    if(x.version===1)return {version:2,settings,saved,queued:[],confirmed:[],legacy:[...savedKeys],active:null};
    const queued=Events.validateSaved(x.queued),claimed=new Set();
    const claim=k=>{if(!savedKeys.has(k)||claimed.has(k))throw Error('invalid_state');claimed.add(k);};
    queued.forEach(e=>claim(Outbox.key(e)));
    if(!Array.isArray(x.confirmed)||!Array.isArray(x.legacy))throw Error('invalid_state');
    x.confirmed.forEach(claim);x.legacy.forEach(claim);
    if(claimed.size!==savedKeys.size)throw Error('invalid_state');
    let active=null;
    if(x.active!==null){
      const a=x.active,queueKeys=new Set(queued.map(Outbox.key));
      if(!a||!Outbox.batchId(a.id)||!Array.isArray(a.keys)||a.keys.length<1||
        new Set(a.keys).size!==a.keys.length||!a.keys.every(k=>queueKeys.has(k)))throw Error('invalid_state');
      active={id:a.id,keys:[...a.keys]};
    }
    if(auto&&(x.legacy.length||(x.workspace_id===null&&x.confirmed.length)))throw Error('invalid_state');
    return {version:auto?3:2,settings,saved,queued,confirmed:[...x.confirmed],legacy:[...x.legacy],active,...(auto?{workspace_id:x.workspace_id,interval:x.interval}:{})};
  }
  function createStore(storage,{auto=false}={}){
    const key=auto?AUTO_KEY:KEY;
    if(typeof storage?.getItem!=='function'||typeof storage?.setItem!=='function')throw new Error('storage_unavailable');
    let raw;
    try{raw=storage.getItem(key);}catch{throw new Error('storage_unavailable');}
    let state;
    try {
      if(raw===null)state=auto?validated({version:3,settings:defaults(),saved:[],queued:[],confirmed:[],legacy:[],active:null,workspace_id:null,interval:5},true):validated({version:1,settings:defaults(),saved:[]});
      else {if(typeof raw!=='string'||raw.length>1000000)throw new Error();state=validated(JSON.parse(raw),auto);}
    } catch{throw new Error('invalid_state');}
    function ensureCurrent(){
      let value;try{value=storage.getItem(key);}catch{throw Error('storage_unconfirmed');}
      if(value!==raw)throw Error('storage_conflict');
    }
    function commit(value){
      const next=validated(value,auto),serialized=JSON.stringify(next);
      if(serialized.length>1000000)throw new Error('storage_limit');
      // Single-tab contract; reject an observed stale snapshot rather than overwriting it.
      ensureCurrent();
      try{storage.setItem(key,serialized);if(storage.getItem(key)!==serialized)throw Error();}
      catch{throw Error('storage_unconfirmed');}
      raw=serialized;state=next;
    }
    function batch(){
      if(!state.active)return null;
      const map=new Map(state.queued.map(e=>[Outbox.key(e),e]));
      return {id:state.active.id,events:state.active.keys.map(k=>map.get(k))};
    }
    return Object.freeze({
      snapshot:()=>validated(state,auto),
      assertCurrent:ensureCurrent,
      bindWorkspace(id){
        if(!auto||!Outbox.batchId(id))throw Error('invalid_workspace');
        ensureCurrent();if(state.workspace_id!==null&&state.workspace_id!==id)throw Error('workspace_mismatch');
        if(state.workspace_id===null)commit({...state,workspace_id:id});
      },
      setTransferInterval(interval){if(!auto||!bounded(interval,1,60))throw Error('invalid_interval');commit({...state,interval});},
      save(settings,records){
        if(auto&&Array.isArray(records)&&records.length>600)throw Error('storage_limit');
        const saved=Events.validateSaved(records),keys=new Set(saved.map(Outbox.key)),previous=new Set(state.saved.map(Outbox.key));
        if([...previous].some(k=>!keys.has(k)))throw Error('saved_history_missing');
        const added=saved.filter(e=>!previous.has(Outbox.key(e)));
        // First observed version and local acknowledgement persist together; edits never alter the queue.
        commit({...state,settings,saved,queued:[...state.queued,...added]});
      },
      prepareBatch(id){
        ensureCurrent();
        if(state.active)return batch();
        if(!state.queued.length)throw Error('empty_queue');
        if(!Outbox.batchId(id))throw Error('invalid_batch_id');
        commit({...state,active:{id,keys:state.queued.map(Outbox.key)}});
        return batch();
      },
      currentBatch:batch,
      async applyReceipt(receipt,{accept=()=>true,workspace_id}={}){
        if(auto&&(!state.workspace_id||workspace_id!==state.workspace_id))throw Error('workspace_mismatch');
        const current=batch();
        if(!current)throw Error('no_active_batch');
        const all=Outbox.validateReceipt(receipt,current,current.events),sha256=receipt.sha256;
        const verified=receipt.results.filter(r=>r.status==='verified').length;
        if(sha256!==await Outbox.digest(current.events))throw Error('receipt_digest_mismatch');
        if(state.active?.id!==current.id)throw Error('batch_changed');
        if(!accept())throw Error('operation_cancelled');
        ensureCurrent();
        if(!all)return {ok:false,code:'partial_receipt',verified,total:current.events.length};
        const keys=new Set(current.events.map(Outbox.key));
        commit({...state,queued:state.queued.filter(e=>!keys.has(Outbox.key(e))),
          confirmed:[...state.confirmed,...keys],active:null});
        return {ok:true,code:'confirmed',total:keys.size};
      }
    });
  }
  function clearStore(storage,{auto=false}={}){
    const key=auto?AUTO_KEY:KEY;
    storage.removeItem(key);
    if(storage.getItem(key)!==null)throw new Error('storage_unconfirmed');
  }
  // Deterministic synthetic stream: each cycle exposes one additional message.
  function streamRows(round) {
    if(!bounded(round,0,19))throw new Error('invalid_round');
    return Array.from({length:2+round},(_,i)=>({kind:'text',message_id:String(101+i),
      published_at:new Date(Date.UTC(2026,11,18,12,i)).toISOString(),text:'Тестовая публикация № '+(i+1)}));
  }
  function createRun(root,store,options,{onEvent=()=>{},navigationOptions={},cycleOptions={},clock,monotonic=()=>performance.now()}={}){
    const settings=validateSettings(options);
    const initial=store.snapshot();
    const base=Navigation.create(root,navigationOptions);
    const counts={new_count:0,already_saved:0,edited_count:0,missing_count:0,duplicate_rows:0,skipped_service:0,skipped_media:0};
    let lastCode=null, lastBatch=null, started=false, startAt=null, endAt=null;
    let measuredSteps=0,totalStepMs=0,maxStepMs=0;
    const elapsed=(from,to)=>Math.max(0,to-from);
    const metrics=()=>({elapsed_ms:startAt===null?0:Math.round(elapsed(startAt,endAt??monotonic())),
      measured_steps:measuredSteps,step_avg_ms:measuredSteps?Math.round(totalStepMs/measuredSteps):0,step_max_ms:Math.round(maxStepMs)});
    const emit=e=>{try{onEvent(e);}catch{/* observer does not control processing */}};
    const engine=Events.create(settings.ids.map(id=>source[id]),{now:clock,initialSaved:initial.saved,persist:records=>store.save(settings,records)});
    // The scheduler counts a step only after a verified move, read and successful storage acknowledgement.
    const adapter={
      setAllowed(ids){return base.setAllowed(ids);},
      async moveAsync(id,opts){
        const stepAt=monotonic();
        const moved=await base.moveAsync(id,opts);
        if(!moved.ok)return moved;
        if(opts.signal.aborted)return result(false,'aborted',{clicked:moved.clicked});
        if(moved.activeId!==id||!settings.ids.includes(id))return result(false,'result_mismatch',{clicked:moved.clicked});
        const checked=base.inspect();
        if(!checked.ok||checked.activeId!==id)return result(false,'identity_mismatch',{clicked:moved.clicked});
        const snapshot=Events.readFixture(root,source[id]);
        if(!snapshot.ok)return result(false,snapshot.code,{clicked:moved.clicked});
        if(opts.signal.aborted)return result(false,'aborted',{clicked:moved.clicked});
        const prepared=engine.scan(source[id],snapshot.rows);
        if(!prepared.ok)return result(false,prepared.code,{clicked:moved.clicked});
        const batch=prepared.batch;
        if(opts.signal.aborted){engine.discard(batch.id);return result(false,'aborted',{clicked:moved.clicked});}
        const saved=engine.acknowledge(batch.id);
        if(!saved.ok){engine.discard(batch.id);return result(false,saved.code,{clicked:moved.clicked});}
        for(const k of Object.keys(counts))counts[k]+=batch.stats[k];
        lastBatch=batch;
        const stepMs=elapsed(stepAt,monotonic());measuredSteps++;totalStepMs+=stepMs;maxStepMs=Math.max(maxStepMs,stepMs);
        emit({code:'messages_saved',source_id:batch.source_id,...batch.stats,saved_count:saved.saved_count,step_ms:Math.round(stepMs)});
        return moved;
      }
    };
    const scheduler=Cycle.create(adapter,{...cycleOptions,minChannels:1,onEvent(e){
      if(e.code==='step_failed')lastCode=e.navigationCode;
      if(e.code==='run_error')lastCode='run_error';
      if(['completed','stopped','error'].includes(e.state)&&endAt===null)endAt=monotonic();
      emit(e);
    }});
    return Object.freeze({
      start(){
        if(started)return result(false,'reset_required');
        started=true;startAt=monotonic();
        try {store.save(settings,initial.saved);}catch{lastCode='storage_failed';endAt=monotonic();return result(false,'storage_failed');}
        return scheduler.start(settings);
      },
      pause:()=>scheduler.pause(),resume:()=>scheduler.resume(),stop:()=>scheduler.stop(),done:()=>scheduler.done(),
      snapshot:()=>({...scheduler.snapshot(),...counts,...metrics(),saved_count:engine.state().saved_count,lastCode,lastBatch})
    });
  }
  return Object.freeze({KEY,AUTO_KEY,IDS,source,defaults,validateSettings,createStore,clearStore,streamRows,createRun});
});
