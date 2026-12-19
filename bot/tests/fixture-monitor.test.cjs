const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const Monitor=require('../src/fixture-monitor.js');
const Events=require('../src/fixture-events.js');
const Outbox=require('../src/fixture-outbox.js');
const {randomUUID}=require('node:crypto');
const [A,B,C]=Monitor.IDS;
const when='2026-12-18T12:00:00.000Z';
const config=(extra={})=>({...Monitor.defaults(),ids:[A,B],intervalMs:100,cycleDelayMs:100,timeoutMs:100,...extra});
function memory(){
  const data=new Map();let writes=0;
  return {getItem:k=>data.get(k)??null,setItem(k,v){writes++;data.set(k,v);},removeItem:k=>data.delete(k),writes:()=>writes};
}
const element=(attrs={},groups={},tagName='DIV')=>{
  const el={attrs,groups,tagName,active:false,clicks:0,getAttribute:k=>attrs[k]??null,
    querySelectorAll:k=>groups[k]??[],closest:()=>null,getClientRects:()=>[{width:10,height:10}],
    classList:{contains:k=>k==='active'&&el.active},click(){el.clicks++;el.onClick?.();}};
  return el;
};
function post(id,text='Синтетика',time=when,kind='text'){
  return element({'data-fixture-kind':kind,'data-fixture-mid':id,'data-fixture-time':time},{'[data-fixture-text]':kind==='text'?[{textContent:text}]:[]});
}
function fixture({fault='',updated=false,protocol='file:',marker='bot-monitor-v1',pathname='/repo/bot/fixtures/monitor.html'}={}){
  const rows=Monitor.IDS.map(id=>element({'data-fixture-kind':'channel','data-fixture-peer-id':id},{},'BUTTON'));
  const header=element(),panel=element(),root=element({'data-fixture-root':marker},{'[data-fixture-row]':rows,'[data-fixture-header]':[header],'[data-fixture-panel]':[panel]});
  root.isConnected=true;root.ownerDocument={location:{protocol,pathname},defaultView:{getComputedStyle:()=>({display:'block',visibility:'visible'})}};
  const open=(id,{ready=true,wrongSource=false}={})=>{
    rows.forEach(row=>row.active=row.attrs['data-fixture-peer-id']===id);
    for(const el of [header,panel]){el.attrs['data-fixture-peer-id']=id;el.attrs['data-fixture-source']=Monitor.source[id];}
    if(wrongSource)panel.attrs['data-fixture-source']=Monitor.source[C];
    panel.attrs['data-fixture-ready']=String(ready);
    panel.groups['[data-fixture-message]']=updated?[post('001'),post('002','Правка'),post('005','Новое')]:[post('001'),post('002','Второе'),post('001'),post('003','',when,'service'),post('004','',when,'media')];
    if(id===B&&fault==='invalid')panel.groups['[data-fixture-message]']=[post('001'),post('002','Второе','2026-02-30T00:00:00Z')];
    if(id===B&&fault==='conflict')panel.groups['[data-fixture-message]']=[post('001'),post('001','Другое')];
  };
  for(const r of rows){const id=r.attrs['data-fixture-peer-id'];r.onClick=()=>open(id===B&&fault==='wrong'?C:id,{ready:!(id===B&&fault==='timeout'),wrongSource:id===B&&fault==='source'});}
  open(A);
  return {root,rows,panel,open,clicks:()=>rows.reduce((n,r)=>n+r.clicks,0)};
}
function run(f,storage,settings=config(),overrides={}){
  const events=[];let time=0;
  const store=Monitor.createStore(storage);
  const runner=Monitor.createRun(f.root,store,settings,{onEvent:e=>events.push(e),navigationOptions:{now:()=>time,sleep:async ms=>{time+=ms;}},cycleOptions:{sleep:async()=>{}},clock:()=>when,...overrides});
  return {runner,events,store};
}
async function complete(r){assert.equal(r.runner.start().ok,true);await r.runner.done();return r.runner.snapshot();}
test('fresh store has empty allowlist and no writes or work on restoration',()=>{
  const storage=memory(),f=fixture(),r=run(f,storage);
  assert.deepEqual(r.store.snapshot().settings.ids,[]);assert.equal(r.runner.snapshot().state,'idle');
  assert.equal(storage.writes(),0);assert.equal(f.clicks(),0);assert.equal(r.runner.snapshot().saved_count,0);
});
test('store preserves settings, validates and strips unrelated fields',()=>{
  const storage=memory(),s=Monitor.createStore(storage);s.save({...config(),secret:'not-persisted'},[]);
  const restored=Monitor.createStore(storage).snapshot();assert.deepEqual(restored.settings,config());
  assert.ok(!storage.getItem(Monitor.KEY).includes('secret'));
});
test('invalid stored JSON or schema fails closed instead of erasing data',()=>{
  for(const raw of ['broken','{"version":2}','{"version":1,"settings":{},"saved":[]}',JSON.stringify({version:1,settings:config(),saved:[{source_id:'real'}]})]){
    const storage=memory();storage.setItem(Monitor.KEY,raw);
    assert.throws(()=>Monitor.createStore(storage),/invalid_state/);assert.equal(storage.getItem(Monitor.KEY),raw);
  }
});
test('storage read errors prevent opening; no in-memory fallback',()=>{
  assert.throws(()=>Monitor.createStore({getItem(){throw Error('blocked');},setItem(){}}),/storage_unavailable/);
});
test('clear only deletes the monitor key, not unrelated data',()=>{
  const storage=memory();storage.setItem('other','keep');Monitor.createStore(storage).save(config(),[]);
  Monitor.clearStore(storage);assert.equal(storage.getItem('other'),'keep');assert.equal(storage.getItem(Monitor.KEY),null);
  assert.deepEqual(Monitor.createStore(storage).snapshot().settings.ids,[]);
});
test('store detects a stale reader before writing',()=>{
  const storage=memory(),first=Monitor.createStore(storage),stale=Monitor.createStore(storage);
  first.save(config(),[]);assert.throws(()=>stale.save(config({ids:[C]}),[]),/storage_conflict/);
  assert.deepEqual(Monitor.createStore(storage).snapshot().settings.ids,[A,B]);
});
test('invalid config is rejected; empty list cannot start',()=>{
  for(const settings of [config({ids:[]}),config({ids:[A,A]}),config({ids:['real']}),config({maxCycles:21}),config({loadMs:-1}),config({intervalMs:NaN})])assert.throws(()=>Monitor.validateSettings(settings),/invalid_settings/);
});
test('durable ack failure does not mark a message saved or lose ability to retry',()=>{
  const e=Events.create([Monitor.source[A]],{now:()=>when,persist(){throw Error('quota');}});
  const raw={message_id:'001',text:'Синтетика',published_at:when,kind:'text'};
  const batch=e.scan(Monitor.source[A],[raw]).batch;
  assert.equal(e.acknowledge(batch.id).code,'storage_failed');assert.equal(e.state().saved_count,0);
  e.discard(batch.id);assert.equal(e.scan(Monitor.source[A],[raw]).batch.stats.new_count,1);
});
test('successful integrated 2-channel and 2-cycle run saves four, repeats four',async()=>{
  const storage=memory(),f=fixture(),r=run(f,storage),s=await complete(r);
  assert.equal(s.state,'completed');assert.equal(s.steps,4);assert.equal(s.cycles,2);assert.equal(s.new_count,4);assert.equal(s.already_saved,4);assert.equal(s.saved_count,4);assert.equal(f.clicks(),3);
  assert.equal(r.events.filter(e=>e.code==='messages_saved').length,4);
  assert.equal(r.events.some(e=>JSON.stringify(e).includes('Синтетика')),false);
});
test('fresh run after reload starts idle and emits no duplicate new messages',async()=>{
  const storage=memory();await complete(run(fixture(),storage));
  const f=fixture(),r=run(f,storage,config());
  assert.equal(r.runner.snapshot().state,'idle');assert.equal(r.runner.snapshot().saved_count,4);assert.equal(f.clicks(),0);
  const s=await complete(r);assert.equal(s.new_count,0);assert.equal(s.already_saved,8);assert.equal(s.saved_count,4);
});
test('one channel can run without clicks; repeated start on same runner fails',async()=>{
  const f=fixture(),r=run(f,memory(),config({ids:[A]})),s=await complete(r);
  assert.equal(s.steps,2);assert.equal(s.saved_count,2);assert.equal(s.already_saved,2);assert.equal(f.clicks(),0);
  assert.equal(r.runner.start().code,'reset_required');
});
test('only selected sources are read and persisted',async()=>{
  const f=fixture(),r=run(f,memory(),config({ids:[A,C],maxCycles:1}));await complete(r);
  assert.deepEqual(r.store.snapshot().saved.map(x=>x.source_id),[Monitor.source[A],Monitor.source[A],Monitor.source[C],Monitor.source[C]]);
  assert.equal(f.rows[1].clicks,0);
});
test('edited events are not new and their version survives reload',async()=>{
  const storage=memory();await complete(run(fixture(),storage));
  const s=await complete(run(fixture({updated:true}),storage,config({maxCycles:1})));
  assert.equal(s.new_count,2);assert.equal(s.edited_count,2);assert.equal(s.saved_count,6);
  const next=await complete(run(fixture({updated:true}),storage,config({maxCycles:1})));
  assert.equal(next.new_count,0);assert.equal(next.edited_count,0);assert.equal(next.already_saved,6);
});
test('timeout, wrong destination, incorrect event source, invalid time, conflicting duplicate all stop after A',async()=>{
  for(const [fault,code] of [['timeout','load_timeout'],['wrong','wrong_destination'],['source','wrong_source'],['invalid','invalid_message'],['conflict','conflicting_duplicate']]){
    const f=fixture({fault}),storage=memory(),r=run(f,storage,config({ids:[A,B,C]}));const s=await complete(r);
    assert.equal(s.state,'error',fault);assert.equal(s.lastCode,code);assert.equal(s.steps,1);assert.equal(s.cycles,0);assert.equal(s.saved_count,2);assert.equal(f.rows[2].clicks,0);
    assert.equal(Monitor.createStore(storage).snapshot().saved.length,2);
  }
});
test('write failure before launch blocks all navigation',async()=>{
  const f=fixture(),storage=memory(),r=run(f,storage);storage.setItem=()=>{throw Error('quota');};
  assert.equal(r.runner.start().code,'storage_failed');await r.runner.done();assert.equal(f.clicks(),0);assert.equal(r.runner.snapshot().saved_count,0);
});
test('write failure during B leaves A persisted and blocks C',async()=>{
  const f=fixture(),storage=memory(),r=run(f,storage,config({ids:[A,B,C]})),write=storage.setItem;
  storage.setItem=(key,value)=>{if(JSON.parse(value).saved.some(x=>x.source_id===Monitor.source[B]))throw Error('quota');write(key,value);};
  const s=await complete(r);assert.equal(s.state,'error');assert.equal(s.lastCode,'storage_failed');assert.equal(s.steps,1);assert.equal(s.saved_count,2);assert.equal(f.rows[2].clicks,0);
  assert.equal(Monitor.createStore(storage).snapshot().saved.length,2);
  storage.setItem=write;const retry=await complete(run(fixture(),storage,config({maxCycles:1})));assert.equal(retry.new_count,2);assert.equal(retry.already_saved,2);
});
test('stop requested before first step prevents even an already open source read',async()=>{
  const f=fixture(),r=run(f,memory());
  assert.equal(r.runner.start().ok,true);assert.equal(r.runner.stop().ok,true);await r.runner.done();
  assert.equal(r.runner.snapshot().state,'stopped');assert.equal(r.runner.snapshot().saved_count,0);
});
test('stop after first save keeps prior acknowledgement and blocks future clicks',async()=>{
  const f=fixture(),storage=memory();let r;
  r=run(f,storage,config(),{onEvent:e=>{if(e.code==='messages_saved')r.runner.stop();}});
  const s=await complete(r);assert.equal(s.state,'stopped');assert.equal(s.saved_count,2);assert.equal(f.clicks(),0);assert.equal(Monitor.createStore(storage).snapshot().saved.length,2);
});
test('pause after first step parks scheduler, resumed run completes',async()=>{
  const r0=fixture();let r,paused=false;
  r=run(r0,memory(),config({maxCycles:1}),{onEvent:e=>{if(e.code==='step_verified'&&!paused){paused=true;r.runner.pause();}}});
  assert.equal(r.runner.start().ok,true);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.runner.snapshot().state,'paused');assert.equal(r.runner.snapshot().steps,1);assert.equal(r0.clicks(),0);
  assert.equal(r.runner.resume().ok,true);await r.runner.done();assert.equal(r.runner.snapshot().state,'completed');assert.equal(r.runner.snapshot().saved_count,4);
});
test('root guard denies non-local or wrong marker before reading',()=>{
  for(const opts of [{protocol:'https:'},{marker:'bot-navigation-v1'},{pathname:'/k/'}]){
    assert.throws(()=>run(fixture(opts),memory()),/fixture_only/);
  }
});
test('file UI uses five local scripts and inline JavaScript compiles',()=>{
  const file=path.resolve(__dirname,'../fixtures/monitor.html'),html=fs.readFileSync(file,'utf8');
  const refs=[...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m=>m[1]);
  assert.deepEqual(refs,['../src/fixture-navigation.js','../src/fixture-cycle.js','../src/fixture-events.js','../src/fixture-outbox.js','../src/fixture-monitor.js']);
  for(const ref of refs)assert.ok(fs.existsSync(path.resolve(path.dirname(file),ref)));
  assert.doesNotThrow(()=>new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});
test('monitor browser global is exposed exclusively at monitor file path',()=>{
  const code=fs.readFileSync(path.resolve(__dirname,'../src/fixture-monitor.js'),'utf8');
  for(const [protocol,pathname,ok] of [['https:','/fixtures/monitor.html',false],['file:','/fixtures/messages.html',false],['file:','/fixtures/monitor.html',true]]){
    const window={location:{protocol,pathname},FixtureNavigation:require('../src/fixture-navigation.js'),FixtureCycle:require('../src/fixture-cycle.js'),FixtureEvents:Events,FixtureOutbox:Outbox};
    vm.runInNewContext(code,{window});assert.equal(Boolean(window.FixtureMonitor),ok);
  }
});

// Execute the inline UI wiring against a tiny synthetic DOM (not a browser).
function bootPanel(storage) {
  const document={location:{protocol:'file:',pathname:'/repo/bot/fixtures/monitor.html'},defaultView:{getComputedStyle:()=>({display:'block',visibility:'visible'})},visibilityState:'visible',listeners:{},addEventListener(k,fn){this.listeners[k]=fn;}};
  function make(tag='div'){
    const el={ownerDocument:document,isConnected:true,tagName:tag.toUpperCase(),attrs:{},children:[],listeners:{},dataset:{},textContent:'',value:'',checked:false,disabled:false,scrollHeight:0,scrollTop:0,
      setAttribute(k,v){this.attrs[k]=String(v);},getAttribute(k){return this.attrs[k]??null;},
      append(...kids){this.children.push(...kids);},replaceChildren(...kids){this.children=kids;},
      querySelectorAll(selector){const attr=/^\[(.+)\]$/.exec(selector)?.[1],out=[];function visit(node){for(const c of node.children){if(attr?Object.hasOwn(c.attrs,attr):c.tagName===selector.toUpperCase())out.push(c);visit(c);}}visit(this);return out;},
      closest:()=>null,getClientRects:()=>[{width:10,height:10}],
      addEventListener(k,fn){this.listeners[k]=fn;},click(){return this.listeners.click?.({isTrusted:false});}};
    const classes=new Set();el.classList={toggle(k,v){if(v)classes.add(k);else classes.delete(k);},contains:k=>classes.has(k)};
    return el;
  }
  const nodes={};
  for(const id of ['allow','fixture','rows','header','panel','scenario','maxCycles','intervalMs','cycleDelayMs','timeoutMs','loadMs','status','storage-status','start','pause','resume','stop','clear','log','cycles','steps','clicks','new_count','already_saved','saved_count','edited_count','missing_count','events','elapsed_ms','step_avg_ms','step_max_ms','network-status','outbox-pending','outbox-confirmed','outbox-legacy','outbox-batch','export-batch','receipt-file','transfer-status'])nodes[id]=make();
  for(const id of Monitor.IDS){const box=make('input');box.value=id;nodes.allow.append(box);}
  nodes.fixture.setAttribute('data-fixture-root','bot-monitor-v1');nodes.header.setAttribute('data-fixture-header','');nodes.panel.setAttribute('data-fixture-panel','');nodes.fixture.append(nodes.rows,nodes.header,nodes.panel);
  nodes.scenario.value='normal';
  const downloads=[];document.body=make('body');
  document.createElement=tag=>{const el=make(tag);if(tag==='a'){el.click=()=>downloads.push({name:el.download,blob:window.downloadBlob});el.remove=()=>{};}return el;};
  document.getElementById=id=>nodes[id];
  const html=fs.readFileSync(path.resolve(__dirname,'../fixtures/monitor.html'),'utf8');
  const inline=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const window={localStorage:storage,confirm:()=>true,navigator:{onLine:true},listeners:{},crypto:{randomUUID},Blob,
    URL:{createObjectURL(blob){window.downloadBlob=blob;return 'blob:synthetic';},revokeObjectURL(){}},addEventListener(k,fn){this.listeners[k]=fn;}};
  const context={document,window,FixtureMonitor:Monitor,setTimeout,clearTimeout};
  nodes.document=document;nodes.window=window;nodes.downloads=downloads;
  vm.runInNewContext(inline,context);
  return nodes;
}
test('inline panel boots idle, starts and restores saved state with no second automatic run',async()=>{
  const storage=memory(),ui=bootPanel(storage);
  assert.equal(ui.saved_count.textContent,0);assert.equal(ui.start.disabled,false);assert.equal(storage.writes(),0);
  ui.allow.children[0].checked=true;ui.allow.children[1].checked=true;
  ui.maxCycles.value='2';ui.intervalMs.value='0.1';ui.cycleDelayMs.value='0.1';ui.loadMs.value='0';
  await ui.start.click();
  assert.equal(ui.status.textContent,'Все циклы завершены.');assert.equal(ui.cycles.textContent,'2 / 2');assert.equal(ui.saved_count.textContent,4);assert.equal(ui.new_count.textContent,4);
  const writes=storage.writes(),reload=bootPanel(storage);
  assert.equal(reload.saved_count.textContent,4);assert.equal(reload.allow.children[0].checked,true);assert.equal(reload.allow.children[1].checked,true);
  assert.equal(storage.writes(),writes);assert.equal(reload.status.textContent,'Остановлено. Выбери каналы и нажми «Старт».');
  await reload.start.click();assert.equal(reload.new_count.textContent,0);assert.equal(reload.already_saved.textContent,8);
});

function setupUI(ui,{ids=[A,B],cycles=1,scenario='normal',interval=0.1,load=0}={}){
  ui.allow.children.forEach(c=>c.checked=ids.includes(c.value));
  ui.maxCycles.value=String(cycles);ui.intervalMs.value=String(interval);ui.cycleDelayMs.value='0.1';ui.loadMs.value=String(load);ui.scenario.value=scenario;
}
async function until(fn,limit=1500){
  const end=Date.now()+limit;
  while(!fn()){if(Date.now()>end)throw new Error('condition_timeout');await new Promise(r=>setTimeout(r,10));}
}
test('background pause is latched until a manual resume; no auto restart or hidden resume',async()=>{
  const ui=bootPanel(memory());setupUI(ui,{interval:0.3});
  const done=ui.start.click();await until(()=>ui.steps.textContent===1);
  ui.document.visibilityState='hidden';ui.document.listeners.visibilitychange();
  assert.equal(ui.resume.disabled,true);ui.resume.click();
  await new Promise(r=>setTimeout(r,350));
  assert.match(ui['storage-status'].textContent,/Хранилище: 2 тестовых сообщений/);
  assert.equal(ui.steps.textContent,1);assert.equal(ui.clicks.textContent,'0');
  ui.document.visibilityState='visible';ui.document.listeners.visibilitychange();
  await new Promise(r=>setTimeout(r,150));assert.equal(ui.steps.textContent,1);
  assert.equal(ui.resume.disabled,false);ui.resume.click();await done;
  assert.equal(ui.steps.textContent,2);assert.match(ui.log.textContent,/background_pause/);
  assert.match(ui.log.textContent,/foreground_manual_resume/);assert.equal(ui.status.textContent,'Все циклы завершены.');
});
test('hidden idle page refuses even a simulated start',async()=>{
  const storage=memory(),ui=bootPanel(storage);setupUI(ui);
  ui.document.visibilityState='hidden';ui.document.listeners.visibilitychange();
  assert.equal(ui.start.disabled,true);await ui.start.click();assert.equal(storage.writes(),0);assert.equal(ui.saved_count.textContent,0);
});
test('offline and online events do not interrupt local-only processing',async()=>{
  const ui=bootPanel(memory());setupUI(ui,{interval:0.2});
  const done=ui.start.click();await until(()=>ui.steps.textContent===1);
  ui.window.navigator.onLine=false;ui.window.listeners.offline();assert.match(ui['network-status'].textContent,/Сеть отключена/);
  await done;assert.equal(ui.saved_count.textContent,4);assert.match(ui.log.textContent,/network_offline/);
  ui.window.navigator.onLine=true;ui.window.listeners.online();assert.match(ui.log.textContent,/network_online/);
});
test('pagehide mid-run stops clicks, then a restored panel does not auto-start and reads only unsaved events',async()=>{
  const storage=memory(),ui=bootPanel(storage);setupUI(ui,{interval:0.3});
  const done=ui.start.click();await until(()=>ui.steps.textContent===1);
  ui.window.listeners.pagehide();await done;
  assert.equal(ui.saved_count.textContent,2);assert.equal(ui.clicks.textContent,'0');assert.equal(ui.status.textContent,'Остановлено.');
  const writes=storage.writes(),reload=bootPanel(storage);assert.equal(reload.saved_count.textContent,2);
  assert.equal(storage.writes(),writes);assert.match(reload.status.textContent,/Остановлено/);
  await reload.start.click();assert.equal(reload.new_count.textContent,2);assert.equal(reload.already_saved.textContent,2);assert.equal(reload.saved_count.textContent,4);
});
test('changed synthetic message body in B interrupts cycle and preserves A',async()=>{
  const ui=bootPanel(memory());setupUI(ui,{ids:[A,B,C],scenario:'dom'});await ui.start.click();
  assert.match(ui.status.textContent,/ambiguous_body/);assert.equal(ui.steps.textContent,1);
  assert.equal(ui.saved_count.textContent,2);assert.equal(ui.clicks.textContent,1);assert.match(ui.log.textContent,/run_summary/);
});
test('stream UI sees new messages each of three cycles and reports elapsed/latency',async()=>{
  const ui=bootPanel(memory());setupUI(ui,{ids:[A,B,C],cycles:3,scenario:'stream'});
  await ui.start.click();assert.equal(ui.steps.textContent,9);assert.equal(ui.new_count.textContent,12);
  assert.equal(ui.already_saved.textContent,15);assert.equal(ui.saved_count.textContent,12);assert.equal(ui.missing_count.textContent,0);
  assert.match(ui.log.textContent,/"measured_steps":9/);assert.ok(Number(ui.elapsed_ms.textContent)>0);
});
test('stream UI refreshes even one selected channel with no switches',async()=>{
  const ui=bootPanel(memory());setupUI(ui,{ids:[A],cycles:3,scenario:'stream'});await ui.start.click();
  assert.equal(ui.steps.textContent,3);assert.equal(ui.clicks.textContent,'0');assert.equal(ui.saved_count.textContent,4);assert.equal(ui.already_saved.textContent,5);
});
test('largest configured 20-cycle stream has no missing synthetic IDs and deterministic step latency',async()=>{
  const f=fixture(),storage=memory(),store=Monitor.createStore(storage);
  let time=0,round=0,readyAt=null,pendingId=null;
  const setSnapshot=id=>{
    f.open(id);f.panel.groups['[data-fixture-message]']=Monitor.streamRows(round).map(row=>post(row.message_id,row.text,row.published_at));
  };
  setSnapshot(A);
  for(const r of f.rows){const id=r.attrs['data-fixture-peer-id'];r.onClick=()=>{f.open(id,{ready:false});readyAt=time+150;pendingId=id;};}
  const sleep=async ms=>{time+=ms;if(readyAt!==null&&time>=readyAt){setSnapshot(pendingId);readyAt=null;pendingId=null;}};
  const runner=Monitor.createRun(f.root,store,config({ids:[A,B,C],maxCycles:20,cycleDelayMs:200,timeoutMs:500}),{
    monotonic:()=>time,clock:()=>new Date(Date.parse(when)+time).toISOString(),navigationOptions:{now:()=>time,sleep},cycleOptions:{sleep},
    onEvent:e=>{if(e.code==='cycle_completed'&&e.cycles<20){round=e.cycles;setSnapshot(C);}}
  });
  const s=await complete({runner});
  assert.equal(s.cycles,20);assert.equal(s.steps,60);assert.equal(f.clicks(),59);
  assert.equal(s.saved_count,63);assert.equal(s.new_count,63);assert.equal(s.already_saved,627);assert.equal(s.missing_count,0);
  assert.equal(s.measured_steps,60);assert.equal(s.step_avg_ms,148);assert.equal(s.step_max_ms,150);assert.equal(s.elapsed_ms,16650);
  const keys=store.snapshot().saved.map(r=>r.source_id+'/'+r.message_id);
  const expected=Monitor.IDS.flatMap(id=>Monitor.streamRows(19).map(r=>Monitor.source[id]+'/'+r.message_id));
  assert.deepEqual([...keys].sort(),[...expected].sort());
  assert.equal(new Set(keys).size,63);
});
test('late readiness after a throttled timer exceeds monotonic deadline and no timestamps are saved for B',async()=>{
  const f=fixture(),storage=memory(),store=Monitor.createStore(storage);let time=0;
  f.rows[1].onClick=()=>f.open(B,{ready:false});
  const runner=Monitor.createRun(f.root,store,config({ids:[A,B,C],maxCycles:1,timeoutMs:100}),{
    monotonic:()=>time,clock:()=>when,cycleOptions:{sleep:async ms=>{time+=ms;}},
    navigationOptions:{now:()=>time,sleep:async()=>{time+=250;f.open(B);}}});
  const s=await complete({runner});
  assert.equal(s.state,'error');assert.equal(s.lastCode,'load_timeout');assert.equal(s.steps,1);
  assert.equal(s.saved_count,2);assert.equal(f.rows[2].clicks,0);assert.equal(s.measured_steps,1);
});
test('lost readback after actual write must stop, reload reconciles stored snapshot without duplicates',async()=>{
  const f=fixture(),storage=memory(),r=run(f,storage,config({ids:[A,B,C],maxCycles:1}));
  const get=storage.getItem,set=storage.setItem;let failRead=false;
  storage.getItem=k=>{if(failRead){failRead=false;throw Error('readback unavailable');}return get(k);};
  storage.setItem=(k,v)=>{set(k,v);if(JSON.parse(v).saved.some(x=>x.source_id===Monitor.source[B]))failRead=true;};
  const s=await complete(r);
  assert.equal(s.lastCode,'storage_failed');assert.equal(s.saved_count,2);assert.equal(f.rows[2].clicks,0);
  storage.getItem=get;storage.setItem=set;
  assert.equal(Monitor.createStore(storage).snapshot().saved.length,4);
  const next=await complete(run(fixture(),storage,config({ids:[A,B,C],maxCycles:1})));
  assert.equal(next.new_count,2);assert.equal(next.already_saved,4);assert.equal(next.saved_count,6);
});
test('panel write error requires reload and restores the committed subset',async()=>{
  const storage=memory(),ui=bootPanel(storage);setupUI(ui,{ids:[A,B,C],scenario:'storage'});
  await ui.start.click();assert.match(ui.status.textContent,/storage_failed/);assert.equal(ui.start.disabled,true);
  assert.match(ui['storage-status'].textContent,/Обнови/);assert.equal(ui.saved_count.textContent,2);
  const reload=bootPanel(storage);assert.equal(reload.saved_count.textContent,2);assert.equal(reload.start.disabled,false);
  setupUI(reload,{ids:[A,B,C]});await reload.start.click();assert.equal(reload.saved_count.textContent,6);assert.equal(reload.new_count.textContent,4);
});

async function receiptFor(batch,status='verified'){
  return {version:1,batch_id:batch.id,sha256:await Outbox.digest(batch.events),results:batch.events.map(e=>({source_id:e.source_id,message_id:e.message_id,status}))};
}
test('stage 7 scan saves immutable first versions and queue in the same local write',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const first=Monitor.createStore(storage).snapshot();
  assert.equal(first.queued.length,4);assert.deepEqual(first.queued,first.saved);
  await complete(run(fixture({updated:true}),storage,config({maxCycles:1})));
  const after=Monitor.createStore(storage).snapshot();
  assert.equal(after.queued.length,6);assert.deepEqual(after.queued.slice(0,4),first.queued);
  assert.ok(after.saved.some(x=>x.text==='Правка'));assert.ok(!after.queued.some(x=>x.text==='Правка'));
});
test('v1 migration preserves older snapshots but does not invent their first versions or enqueue them',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const saved=Monitor.createStore(storage).snapshot().saved;
  storage.setItem(Monitor.KEY,JSON.stringify({version:1,settings:config(),saved}));
  const count=storage.writes(),migrated=Monitor.createStore(storage);
  assert.equal(migrated.snapshot().legacy.length,4);assert.equal(migrated.snapshot().queued.length,0);assert.equal(storage.writes(),count);
  await complete(run(fixture({updated:true}),storage,config({maxCycles:1})));
  assert.equal(Monitor.createStore(storage).snapshot().queued.length,2);
});
test('active batch survives reload, repeats same ID and payload, and excludes later arrivals',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const store=Monitor.createStore(storage),batch=store.prepareBatch(randomUUID());
  assert.equal(batch.events.length,4);
  await complete(run(fixture({updated:true}),storage,config({maxCycles:1})));
  const restored=Monitor.createStore(storage);
  assert.deepEqual(restored.prepareBatch(randomUUID()),batch);assert.equal(restored.snapshot().queued.length,6);
  const result=await restored.applyReceipt(await receiptFor(batch));assert.equal(result.ok,true);
  assert.equal(restored.snapshot().confirmed.length,4);assert.equal(restored.snapshot().queued.length,2);
  assert.equal(restored.prepareBatch(randomUUID()).events.length,2);
});
test('partial receipt keeps the whole batch and permits exact repeat',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const store=Monitor.createStore(storage),batch=store.prepareBatch(randomUUID()),receipt=await receiptFor(batch);
  receipt.results[1].status='conflict';
  const before=storage.writes();
  assert.deepEqual(await store.applyReceipt(receipt),{ok:false,code:'partial_receipt',verified:3,total:4});
  assert.equal(storage.writes(),before);assert.deepEqual(Monitor.createStore(storage).currentBatch(),batch);
});
test('invalid, duplicate, mismatched, and tampered receipts fail without deleting queue',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const store=Monitor.createStore(storage),batch=store.prepareBatch(randomUUID()),r=await receiptFor(batch);
  for(const invalid of [{...r,batch_id:randomUUID()},{...r,sha256:'0'.repeat(64)},
    {...r,results:r.results.slice(1)},{...r,results:[r.results[0],r.results[0],...r.results.slice(2)]},
    {...r,results:[{...r.results[0],status:'inserted'},...r.results.slice(1)]}]){
    await assert.rejects(store.applyReceipt(invalid),/invalid_receipt|receipt_digest_mismatch/);
    assert.equal(store.snapshot().queued.length,4);
  }
  assert.equal(store.snapshot().confirmed.length,0);
});
test('storage failure when closing batch leaves it pending; reload and retry receipt',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const store=Monitor.createStore(storage),batch=store.prepareBatch(randomUUID()),receipt=await receiptFor(batch),write=storage.setItem;
  storage.setItem=()=>{throw Error('quota');};
  await assert.rejects(store.applyReceipt(receipt));
  assert.equal(store.snapshot().queued.length,4);assert.equal(Monitor.createStore(storage).snapshot().confirmed.length,0);
  storage.setItem=write;
  const restored=Monitor.createStore(storage);assert.equal((await restored.applyReceipt(receipt)).ok,true);
  assert.equal(restored.snapshot().queued.length,0);assert.equal(restored.snapshot().confirmed.length,4);
  await assert.rejects(restored.applyReceipt(receipt),/no_active_batch/);
});
test('stale transfer reader cannot overwrite a later storage write',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const old=Monitor.createStore(storage),batch=old.prepareBatch(randomUUID()),fresh=Monitor.createStore(storage);
  fresh.save(config(),fresh.snapshot().saved);
  // Change settings, ensuring a distinct serialized state.
  fresh.save(config({ids:[A]}),fresh.snapshot().saved);
  await assert.rejects(old.applyReceipt(await receiptFor(batch)),/storage_conflict/);
  assert.throws(()=>old.prepareBatch(randomUUID()),/storage_conflict/);
  assert.equal(Monitor.createStore(storage).snapshot().queued.length,4);
});
test('corrupted outbox state is rejected without falling back to empty or dropping data',async()=>{
  const storage=memory();await complete(run(fixture(),storage,config({maxCycles:1})));
  const store=Monitor.createStore(storage),batch=store.prepareBatch(randomUUID()),state=JSON.parse(storage.getItem(Monitor.KEY));
  for(const corrupt of [{...state,queued:[]},{...state,confirmed:[Outbox.key(batch.events[0])]},
    {...state,active:{id:batch.id,keys:['unknown']}},{...state,legacy:['unknown']}]){
    const raw=JSON.stringify(corrupt);storage.setItem(Monitor.KEY,raw);
    assert.throws(()=>Monitor.createStore(storage),/invalid_state/);assert.equal(storage.getItem(Monitor.KEY),raw);
  }
});
test('inline transfer UI exports only on click, restores active batch and applies receipt',async()=>{
  const storage=memory(),ui=bootPanel(storage);
  assert.equal(ui['export-batch'].disabled,true);
  setupUI(ui,{ids:[A]});await ui.start.click();
  assert.equal(ui['outbox-pending'].textContent,2);assert.equal(ui.downloads.length,0);
  ui['export-batch'].click();const batch=Monitor.createStore(storage).currentBatch();
  assert.equal(ui.downloads.length,1);assert.deepEqual(JSON.parse(await ui.downloads[0].blob.text()),batch.events);
  assert.equal(ui.downloads[0].name,'bot-batch-'+batch.id+'.json');
  const reload=bootPanel(storage);assert.equal(reload.downloads.length,0);
  reload['export-batch'].click();assert.equal(reload.downloads[0].name,ui.downloads[0].name);
  const r=await receiptFor(batch);r.results[0].status='missing';
  const file=r=>({size:JSON.stringify(r).length,text:async()=>JSON.stringify(r)});
  reload['receipt-file'].files=[file(r)];await reload['receipt-file'].listeners.change();
  assert.equal(reload['outbox-pending'].textContent,2);assert.match(reload['transfer-status'].textContent,/Частичная квитанция/);
  reload['receipt-file'].files=[file(await receiptFor(batch))];await reload['receipt-file'].listeners.change();
  assert.equal(reload['outbox-pending'].textContent,0);assert.equal(reload['outbox-confirmed'].textContent,2);
  assert.equal(reload['export-batch'].disabled,true);
});
