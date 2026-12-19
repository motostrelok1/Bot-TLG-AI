/* Stages 5–6: compose the local synthetic adapters; durable acknowledgement is a local test only. */
(function(factory){
  'use strict';
  if(typeof module==='object'&&module.exports) module.exports=factory(require('./fixture-navigation.js'),require('./fixture-cycle.js'),require('./fixture-events.js'));
  else if(typeof window!=='undefined'&&window.location.protocol==='file:'&&window.location.pathname.endsWith('/fixtures/monitor.html'))
    window.FixtureMonitor=factory(window.FixtureNavigation,window.FixtureCycle,window.FixtureEvents);
})(function(Navigation,Cycle,Events){
  'use strict';
  const KEY='bot-tlg-ai:synthetic-monitor:v1';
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
  function validated(x){
    if(!x||x.version!==1)throw new Error('invalid_state');
    return {version:1,settings:validateSettings(x.settings,{allowEmpty:true}),saved:Events.validateSaved(x.saved)};
  }
  function createStore(storage){
    if(typeof storage?.getItem!=='function'||typeof storage?.setItem!=='function')throw new Error('storage_unavailable');
    let raw;
    try{raw=storage.getItem(KEY);}catch{throw new Error('storage_unavailable');}
    let state;
    try {
      if(raw===null)state={version:1,settings:defaults(),saved:[]};
      else {if(typeof raw!=='string'||raw.length>1000000)throw new Error();state=validated(JSON.parse(raw));}
    } catch{throw new Error('invalid_state');}
    return Object.freeze({
      snapshot:()=>validated(state),
      save(settings,records){
        const next=validated({version:1,settings,saved:records});
        const value=JSON.stringify(next);
        if(value.length>1000000)throw new Error('storage_limit');
        // Single-tab contract; reject an observed stale snapshot rather than overwriting it.
        if(storage.getItem(KEY)!==raw)throw new Error('storage_conflict');
        storage.setItem(KEY,value);
        if(storage.getItem(KEY)!==value)throw new Error('storage_unconfirmed');
        raw=value;state=next;
      }
    });
  }
  function clearStore(storage){
    storage.removeItem(KEY);
    if(storage.getItem(KEY)!==null)throw new Error('storage_unconfirmed');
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
  return Object.freeze({KEY,IDS,source,defaults,validateSettings,createStore,clearStore,streamRows,createRun});
});
