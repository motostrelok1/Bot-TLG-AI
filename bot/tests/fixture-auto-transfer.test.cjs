'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const Monitor=require('../src/fixture-monitor.js'),Outbox=require('../src/fixture-outbox.js'),Transfer=require('../src/fixture-auto-transfer.js');
const {bootPanel,setupUI,memory,until}=require('./helpers/auto-panel-dom.cjs');
const KEY=Monitor.AUTO_KEY,WORK=randomUUID(),TOKEN='a'.repeat(64);
const settings={...Monitor.defaults(),ids:[Monitor.IDS[0]]};
const event=(id,text='Синтетика')=>({source_id:'fixture-webk-1',message_id:id,published_at:'2026-12-19T12:00:00.000Z',received_at:'2026-12-19T12:01:00.000Z',text,author_id:null,author_name:null,username:null,message_url:null});
const health=(id=WORK)=>({version:1,mode:'fixture',workspace_id:id,mvp_commit:Transfer.MVP_COMMIT,status:'ready'});
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const envelope=(body,status='verified')=>({version:1,workspace_id:body.workspace_id,status,receipt:{version:1,batch_id:body.batch_id,sha256:body.sha256,results:body.events.map((e,i)=>({source_id:e.source_id,message_id:e.message_id,status:status==='partial'&&i===0?'conflict':'verified'}))}});
const bodyOf=async(store)=>{const b=store.currentBatch();return {version:1,workspace_id:store.snapshot().workspace_id,batch_id:b.id,sha256:await Outbox.digest(b.events),events:b.events};};
function newStore(storage=memory()){const store=Monitor.createStore(storage,{auto:true});store.save(settings,[event('001'),event('002')]);return {store,storage};}
const turn=()=>new Promise(r=>setImmediate(r));
function virtual(){
  const timers=new Map();let seq=0,time=0;
  return {schedule(fn,ms){const id=++seq;timers.set(id,{fn,ms});return id;},cancelTimer(id){timers.delete(id);},now:()=>time,
    async fire(ms){const pair=[...timers].find(([,v])=>v.ms===ms);assert.ok(pair,'expected timer '+ms);timers.delete(pair[0]);time+=ms;pair[1].fn();await turn();},
    sizes:()=>[...timers.values()].map(x=>x.ms)};
}
function client(store,opts={}){
  const clock=virtual(),calls=[];let responder=opts.responder||((body)=>json(envelope(body)));
  const t=Transfer.create(store,{...clock,...opts,fetchImpl:async(url,o)=>{
    assert.equal(new URL(url).origin,Transfer.ORIGIN);assert.equal(o.credentials,'omit');assert.equal(o.redirect,'error');assert.match(o.headers.Authorization,/^Bearer [0-9a-f]{64}$/);
    calls.push({url,body:o.body?JSON.parse(o.body):null});
    return o.method==='GET'?json(health(opts.healthId?.()??WORK)):responder(JSON.parse(o.body),o);
  }});
  return {t,calls,clock,responder(fn){responder=fn;}};
}
async function idle(t){await until(()=>!t.snapshot().inFlight);}
test('separate v3 namespace, explicit bind, no automatic migration or bare receipt',async()=>{
  const {store,storage}=newStore();Monitor.createStore(storage).save(settings,[event('999')]);
  assert.equal(store.snapshot().saved.length,2);assert.equal(store.snapshot().workspace_id,null);
  const b=store.prepareBatch(randomUUID());store.bindWorkspace(WORK);
  assert.throws(()=>store.bindWorkspace(randomUUID()),/workspace_mismatch/);
  const wrapped=envelope(await bodyOf(store));await assert.rejects(store.applyReceipt(wrapped.receipt),/workspace_mismatch/);
  assert.equal(Monitor.createStore(storage,{auto:true}).currentBatch().id,b.id);
  assert.equal(Monitor.createStore(storage).snapshot().saved.length,1);
  Monitor.clearStore(storage,{auto:true});assert.equal(storage.getItem(KEY),null);assert.ok(storage.getItem(Monitor.KEY));
});
test('connect is explicit, persisted workspace not token; empty queue no POST',async()=>{
  const storage=memory(),store=Monitor.createStore(storage,{auto:true}),{t,calls,clock}=client(store);
  assert.equal(calls.length,0);assert.equal(t.start(1).ok,false);
  assert.equal((await t.connect(TOKEN)).ok,true);
  assert.equal(store.snapshot().workspace_id,WORK);assert.ok(!storage.getItem(KEY).includes(TOKEN));
  assert.equal(t.start(1).ok,true);await idle(t);assert.equal(calls.length,1);assert.deepEqual(clock.sizes(),[1000]);
  t.stop();assert.equal(clock.sizes().length,0);
});
test('new arrivals while request pending preserve first package; exact ACK then next package',async()=>{
  const {store}=newStore();let release;
  const c=client(store,{responder:body=>new Promise(r=>{release=()=>r(json(envelope(body)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!release);
  const first=store.currentBatch();store.save(settings,[event('001','Правка'),event('002'),event('003')]);
  assert.deepEqual(store.currentBatch(),first);assert.equal(store.snapshot().queued.length,3);
  release();await idle(c.t);assert.equal(store.snapshot().confirmed.length,2);assert.equal(store.snapshot().queued.length,1);
  c.responder(body=>json(envelope(body)));await c.clock.fire(1000);await idle(c.t);
  assert.equal(store.snapshot().confirmed.length,3);assert.equal(store.snapshot().queued.length,0);assert.notEqual(c.calls[1].body.batch_id,c.calls[2].body.batch_id);c.t.stop();
});
test('partial, wrong workspace, wrong SHA, stale UUID, wrong HTTP status never remove queue',async()=>{
  for(const scenario of ['partial','workspace','digest','uuid','http']){
    const {store}=newStore(),c=client(store,{responder:body=>{
      const w=envelope(body,scenario==='partial'||scenario==='http'?'partial':'verified');
      if(scenario==='workspace')w.workspace_id=randomUUID();
      if(scenario==='digest')w.receipt.sha256='0'.repeat(64);
      if(scenario==='uuid')w.receipt.batch_id=randomUUID();
      return json(w,scenario==='partial'?422:200);
    }});
    await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);assert.equal(c.t.snapshot().phase,'error',scenario);
    assert.equal(store.snapshot().queued.length,2);assert.equal(store.snapshot().confirmed.length,0);assert.ok(store.currentBatch());assert.equal(c.clock.sizes().length,0);
  }
});
test('five bounded attempts use exact active payload, then manual restart required',async()=>{
  const {store}=newStore(),c=client(store,{responder:()=>json({version:1,code:'busy'},429)});
  await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);
  for(const ms of [5000,10000,20000,40000]){await c.clock.fire(ms);await idle(c.t);}
  assert.equal(c.t.snapshot().phase,'error');assert.equal(c.t.snapshot().attempt,5);assert.equal(c.clock.sizes().length,0);
  assert.equal(c.calls.length,6);for(const call of c.calls.slice(2))assert.deepEqual(call.body,c.calls[1].body);
  assert.equal(store.snapshot().confirmed.length,0);c.responder(body=>json(envelope(body)));c.t.start(1);await idle(c.t);
  assert.equal(store.snapshot().confirmed.length,2);c.t.stop();
});
test('stop while POST pending discards late response and exact batch is restored after F5',async()=>{
  const {store,storage}=newStore();let finish;
  const c=client(store,{responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);const b=store.currentBatch();
  c.t.stop();finish();await idle(c.t);assert.equal(store.snapshot().confirmed.length,0);assert.deepEqual(store.currentBatch(),b);
  const reloaded=Monitor.createStore(storage,{auto:true}),r=client(reloaded);assert.equal(r.calls.length,0);assert.equal(r.t.start(1).ok,false);
  await r.t.connect(TOKEN);r.t.start(1);await idle(r.t);assert.equal(r.calls[1].body.batch_id,b.id);assert.equal(reloaded.snapshot().confirmed.length,2);r.t.stop();
});
test('visibility pause requires manual resume and keeps packet after abort',async()=>{
  const {store}=newStore();let visible=true,finish;
  const c=client(store,{visible:()=>visible,responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);
  visible=false;c.t.pause();finish();await idle(c.t);assert.equal(c.t.snapshot().phase,'paused');assert.equal(c.t.resume().ok,false);
  visible=true;assert.equal(c.calls.length,2);c.responder(b=>json(envelope(b)));assert.equal(c.t.resume().ok,true);await idle(c.t);
  assert.equal(store.snapshot().confirmed.length,2);c.t.stop();
});
test('workspace mismatch blocks new transport, reconnecting original workspace without clearing queue succeeds',async()=>{
  const {store}=newStore();store.bindWorkspace(WORK);let target=randomUUID();
  const c=client(store,{healthId:()=>target});assert.equal((await c.t.connect(TOKEN)).ok,false);assert.equal(c.t.snapshot().blocked,true);
  assert.equal(store.snapshot().queued.length,2);target=WORK;assert.equal((await c.t.connect(TOKEN)).ok,true);assert.equal(c.t.snapshot().blocked,false);
  c.t.start(1);await idle(c.t);assert.equal(store.snapshot().confirmed.length,2);c.t.stop();
});
test('storage commit error preserves active package and stops transport',async()=>{
  const {store,storage}=newStore();let finish;const c=client(store,{responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);
  storage.setItem=()=>{throw Error('quota');};finish();await idle(c.t);
  assert.equal(c.t.snapshot().blocked,true);assert.equal(store.snapshot().confirmed.length,0);assert.ok(Monitor.createStore(storage,{auto:true}).currentBatch());
});
test('UI lock denied or unsupported: no storage writes or network even when clicking start',async()=>{
  for(const opts of [{lock:false},{locksSupported:false}]){
    const storage=memory();let requests=0;const ui=bootPanel(storage,{...opts,fetchImpl:()=>{requests++;throw Error();}});
    setupUI(ui);assert.equal(ui.start.disabled,true);await ui.start.click();assert.equal(requests,0);assert.equal(storage.getItem(KEY),null);
  }
});
test('UI owns separate queue; connect, send, then F5 restores confirmed and stopped without saved token',async()=>{
  const storage=memory();let requests=0;
  const fetchImpl=async(_url,o)=>{requests++;return o.method==='GET'?json(health()):json(envelope(JSON.parse(o.body)));};
  const ui=bootPanel(storage,{fetchImpl});setupUI(ui,{ids:[Monitor.IDS[0]]});
  await ui.start.click();assert.equal(ui['outbox-pending'].textContent,2);assert.equal(requests,0);
  ui.token.value=TOKEN;await ui.connect.click();assert.equal(ui.token.value,'');assert.equal(ui['send-start'].disabled,false);
  ui['send-interval'].value='1';ui['send-start'].click();await until(()=>ui['outbox-confirmed'].textContent===2);
  ui['send-stop'].click();ui.window.listeners.pagehide();assert.ok(!storage.getItem(KEY).includes(TOKEN));
  const count=requests,reload=bootPanel(storage,{fetchImpl});assert.equal(reload['outbox-confirmed'].textContent,2);assert.equal(reload['send-start'].disabled,true);assert.equal(requests,count);
  reload.window.listeners.pagehide();
});
test('browser modules only expose automatic adapter on exact loopback path',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
  const code=fs.readFileSync(path.join(__dirname,'../src/fixture-auto-transfer.js'),'utf8');
  for(const location of [{origin:'https://web.telegram.org',pathname:'/fixtures/monitor-auto.html'},{origin:'http://localhost:8765',pathname:'/fixtures/monitor-auto.html'},{origin:Transfer.ORIGIN,pathname:'/other'}]){
    const window={location,FixtureOutbox:Outbox};vm.runInNewContext(code,{window});assert.equal(window.FixtureAutoTransfer,undefined);
  }
  const window={location:{origin:Transfer.ORIGIN,pathname:'/fixtures/monitor-auto.html'},FixtureOutbox:Outbox};vm.runInNewContext(code,{window});assert.ok(window.FixtureAutoTransfer);
});
test('pause during retry preserves backoff and attempts; stop cancels all timers',async()=>{
  const {store}=newStore(),c=client(store,{responder:()=>json({version:1,code:'busy'},429)});
  await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);assert.equal(c.t.snapshot().nextAt,5000);
  c.t.pause();assert.deepEqual(c.clock.sizes(),[]);assert.equal(c.t.resume().ok,true);
  assert.deepEqual(c.clock.sizes(),[5000]);assert.equal(c.calls.length,2);
  c.responder(b=>json(envelope(b)));await c.clock.fire(5000);await idle(c.t);
  assert.deepEqual(c.t.snapshot().metrics,{postAttempts:2,retryAttempts:1,verifiedBatches:1,verifiedEvents:2});
  c.t.stop();assert.deepEqual(c.clock.sizes(),[]);
});
test('missing visibility callback during response and waiting is fail-closed',async()=>{
  for(const waiting of [false,true]){
    const {store}=newStore();let visible=true,finish;
    const c=client(store,{visible:()=>visible,responder:b=>waiting?json({version:1,code:'busy'},429):new Promise(r=>{finish=()=>r(json(envelope(b)));})});
    await c.t.connect(TOKEN);c.t.start(1);
    if(waiting){await idle(c.t);visible=false;await c.clock.fire(5000);}
    else {await until(()=>!!finish);visible=false;finish();await idle(c.t);}
    assert.equal(c.t.snapshot().phase,'paused');assert.equal(c.t.snapshot().armed,false);
    assert.equal(store.snapshot().confirmed.length,0);assert.ok(store.currentBatch());assert.deepEqual(c.clock.sizes(),[]);
    visible=true;c.responder(b=>json(envelope(b)));c.t.resume();await idle(c.t);
    assert.equal(store.snapshot().confirmed.length,2);c.t.stop();
  }
});
test('lost ownership without event blocks response and all further operations',async()=>{
  const {store}=newStore();let owned=true,finish;
  const c=client(store,{owned:()=>owned,responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);owned=false;finish();await idle(c.t);
  assert.equal(c.t.snapshot().lastError,'ownership_lost');assert.equal(c.t.snapshot().canConnect,false);
  assert.equal(c.t.snapshot().connected,false);assert.equal(store.snapshot().queued.length,2);
  owned=true;assert.equal((await c.t.connect(TOKEN)).ok,false);assert.deepEqual(c.clock.sizes(),[]);
});
test('request timeout and late reply cannot confirm; retry sends exact same payload',async()=>{
  const {store}=newStore();let finish;
  const c=client(store,{responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);
  await c.clock.fire(45000);await idle(c.t);finish();await turn();
  assert.equal(store.snapshot().confirmed.length,0);assert.equal(c.t.snapshot().lastError,'request_timeout');
  c.responder(b=>json(envelope(b)));await c.clock.fire(5000);await idle(c.t);
  assert.deepEqual(c.calls[1].body,c.calls[2].body);assert.equal(store.snapshot().confirmed.length,2);c.t.stop();
});
test('duplicate escaped keys, invalid UTF-8, depth and huge JSON are not accepted as receipts',async()=>{
  for(const corrupt of [
    b=>JSON.stringify(envelope(b)).replace('"version":1','"version":1,"ver\\u0073ion":1'),
    ()=>new Uint8Array([0xff,0xfe]),()=>JSON.stringify(Array(500001).fill(0)),()=> '['.repeat(12)+'0'+']'.repeat(12)
  ]){
    const {store}=newStore(),c=client(store,{responder:b=>new Response(corrupt(b),{headers:{'Content-Type':'application/json'}})});
    await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);
    assert.equal(c.t.snapshot().lastError,'invalid_response');assert.equal(store.snapshot().confirmed.length,0);
    assert.equal(store.snapshot().queued.length,2);assert.deepEqual(c.clock.sizes(),[]);
  }
  assert.throws(()=>Transfer.decodeReply(Buffer.from('{"status":"partial","status":"verified"}')),/invalid_response/);
  assert.throws(()=>Transfer.decodeReply(Buffer.from([0xff])),/invalid_response/);
});
test('external storage change while idle is detected without a storage event',async()=>{
  const storage=memory(),store=Monitor.createStore(storage,{auto:true}),c=client(store);
  await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);
  Monitor.createStore(storage,{auto:true}).save(settings,[event('003')]);
  await c.clock.fire(1000);await idle(c.t);
  assert.equal(c.t.snapshot().lastError,'storage_conflict');assert.equal(c.t.snapshot().blocked,true);assert.equal(c.calls.length,1);
  assert.equal(Monitor.createStore(storage,{auto:true}).snapshot().queued.length,1);
});
test('after-write readback failure is not reported as verified; reopening reconciles durable state',async()=>{
  const {store,storage}=newStore();let finish;const c=client(store,{responder:b=>new Promise(r=>{finish=()=>r(json(envelope(b)));})});
  await c.t.connect(TOKEN);c.t.start(1);await until(()=>!!finish);
  const set=storage.setItem,get=storage.getItem;let written=false;
  storage.setItem=(k,v)=>{set(k,v);written=true;};storage.getItem=k=>{if(written)throw Error('readback');return get(k);};
  finish();await idle(c.t);assert.equal(c.t.snapshot().lastError,'storage_unconfirmed');assert.equal(c.t.snapshot().metrics.verifiedEvents,0);
  assert.equal(store.snapshot().queued.length,2);storage.getItem=get;storage.setItem=set;
  assert.equal(Monitor.createStore(storage,{auto:true}).snapshot().confirmed.length,2);
});
test('storage event count and serialized size limits leave previous active package intact',()=>{
  const {store,storage}=newStore();store.prepareBatch(randomUUID());
  const original=storage.getItem(KEY),batch=store.currentBatch();
  assert.throws(()=>store.save(settings,Array.from({length:601},(_,i)=>event(String(i+100)))),/storage_limit/);
  assert.throws(()=>store.save(settings,[...store.snapshot().saved,...Array.from({length:100},(_,i)=>event(String(i+100),'x'.repeat(6000)))]),/storage_limit/);
  assert.equal(storage.getItem(KEY),original);assert.deepEqual(store.currentBatch(),batch);
  store.save(settings,[...store.snapshot().saved,...Array.from({length:598},(_,i)=>event(String(i+100)))]);
  assert.equal(store.snapshot().saved.length,600);assert.deepEqual(store.currentBatch(),batch);
  assert.throws(()=>store.save(settings,[...store.snapshot().saved,event('999')]),/storage_limit/);
  assert.equal(store.snapshot().saved.length,600);
});
test('diagnostic journal is bounded and contains neither token, message text nor raw reply',async()=>{
  const {store}=newStore(),c=client(store);
  await c.t.connect(TOKEN);c.t.start(1);await idle(c.t);c.t.stop();
  for(let i=0;i<120;i++)c.t.stop();
  const s=c.t.snapshot();assert.equal(s.journal.length,100);
  assert.equal(s.metrics.verifiedEvents,2);assert.ok(!JSON.stringify(s).includes(TOKEN));assert.ok(!JSON.stringify(s).includes('Синтетика'));
  s.journal[0].code='changed';assert.notEqual(c.t.snapshot().journal[0].code,'changed');
});
