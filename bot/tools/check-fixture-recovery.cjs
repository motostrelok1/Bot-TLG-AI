/* Stage 8.4: actual loopback bridge + pinned SQLite; synthetic client/storage faults. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{DatabaseSync}=require('node:sqlite');
const {startBridge,ORIGIN,MAX_BATCHES}=require('./fixture-bridge.cjs');
const Monitor=require('../src/fixture-monitor.js'),Outbox=require('../src/fixture-outbox.js'),Transfer=require('../src/fixture-auto-transfer.js');
const {memory,until}=require('../tests/helpers/auto-panel-dom.cjs');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-fixture-recovery.cjs <mvp-dir>');process.exit(2);}
const mvp=path.resolve(process.argv[2]),root=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage84-')),dir=path.join(root,'workspace');
const storage=memory(),settings={...Monitor.defaults(),ids:[Monitor.IDS[0]]},checks=[],posts=[];
const event=(id,text='Синтетика')=>({source_id:'fixture-webk-1',message_id:id,published_at:'2026-12-19T12:00:00.000Z',received_at:'2026-12-19T12:01:00.000Z',text,author_id:null,author_name:null,username:null,message_url:null});
let bridge,store,t,clock,fault=null;
function stats(workspace=dir){
  const db=new DatabaseSync(path.join(workspace,'import','synthetic-stage7.sqlite'),{readOnly:true});
  try{return {messages:db.prepare('select count(*) n from messages').get().n,jobs:db.prepare("select count(*) n from jobs where kind='filter'").get().n,orphans:db.prepare('select count(*) n from jobs j left join messages m on j.message_id=m.id where m.id is null').get().n};}finally{db.close();}
}
function exactCounts(n,workspace=dir){assert.deepEqual(stats(workspace),{messages:n,jobs:n,orphans:0});}
function timers(){let seq=0,now=0;const m=new Map();return {now:()=>now,schedule(fn,ms){const id=++seq;m.set(id,{fn,ms});return id;},cancelTimer:id=>m.delete(id),fire(ms){const hit=[...m].find(([,v])=>v.ms===ms);assert.ok(hit,'expected timer '+ms);m.delete(hit[0]);now+=ms;hit[1].fn();},size:()=>m.size};}
async function client(){
  clock=timers();
  t=Transfer.create(store,{...clock,fetchImpl:async(url,o)=>{
    if(o.method==='POST')posts.push(JSON.parse(o.body));
    const r=await fetch(url,{...o,headers:{...o.headers,...(o.method==='POST'?{Origin:ORIGIN}:{})}});
    if(o.method==='POST'&&fault==='drop'){fault=null;assert.equal(r.status,200);assert.equal((await r.json()).status,'verified');throw Error('synthetic lost response after verified import');}
    if(o.method==='POST'&&fault==='storage'){fault=null;assert.equal(r.status,200);storage.setItem=()=>{throw Error('synthetic quota failure');};}
    return r;
  }});
  assert.equal((await t.connect(bridge.token)).ok,true);
}
const idle=()=>until(()=>!t.snapshot().inFlight,60000);
async function start(){assert.equal(t.start(1).ok,true);await idle();}
async function request(events,id=randomUUID()){
  const body={version:1,workspace_id:bridge.workspace_id,batch_id:id,sha256:await Outbox.digest(events),events};
  const r=await fetch(ORIGIN+'/api/v1/batches',{method:'POST',headers:{Authorization:'Bearer '+bridge.token,Origin:ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(body)});
  return {status:r.status,body:await r.json()};
}
async function main(){
  bridge=await startBridge(mvp,dir);const workspace=bridge.workspace_id;
  store=Monitor.createStore(storage,{auto:true});store.save(settings,[event('001'),event('002')]);await client();
  fault='drop';await start();exactCounts(2);
  assert.equal(store.snapshot().confirmed.length,0);assert.equal(store.snapshot().queued.length,2);
  assert.equal(t.snapshot().lastError,'network_error');const first=store.currentBatch();
  clock.fire(5000);await idle();assert.deepEqual(posts[0],posts[1]);assert.equal(store.snapshot().confirmed.length,2);exactCounts(2);t.stop();
  checks.push('lost verified response after SQLite commit: same UUID, digest, events; retry closes queue, no duplicates');
  store.save(settings,[...store.snapshot().saved,event('003')]);const old=bridge.token;
  await bridge.close();bridge=null;await start();assert.equal(t.snapshot().lastError,'network_error');const pending=store.currentBatch();assert.ok(pending);exactCounts(2);
  bridge=await startBridge(mvp,dir);assert.equal(bridge.workspace_id,workspace);assert.notEqual(bridge.token,old);
  clock.fire(5000);await idle();assert.equal(t.snapshot().lastError,'unauthorized');assert.deepEqual(store.currentBatch(),pending);
  assert.equal((await t.connect(bridge.token)).ok,true);await start();assert.equal(store.snapshot().confirmed.length,3);exactCounts(3);t.stop();
  checks.push('stopped server, new token, explicit reconnect to same workspace, unchanged active package');
  store.save(settings,[...store.snapshot().saved,event('004')]);const set=storage.setItem;
  fault='storage';await start();exactCounts(4);assert.equal(t.snapshot().lastError,'storage_unconfirmed');assert.equal(t.snapshot().metrics.verifiedEvents,3);
  const stored=Monitor.createStore(storage,{auto:true});assert.equal(stored.snapshot().queued.length,1);const active=stored.currentBatch();assert.ok(active);
  storage.setItem=set;t.disconnect();store=stored;await client();await start();
  assert.equal(posts.at(-1).batch_id,active.id);assert.equal(store.snapshot().confirmed.length,4);exactCounts(4);t.stop();
  checks.push('SQLite committed but local ACK write failed; F5/reopen confirms same batch, no duplicate jobs');
  const injected=await request([event('005','Исходная версия')]);assert.equal(injected.status,200);
  store.save(settings,[...store.snapshot().saved,event('005','Конфликт версии'),event('006')]);await start();
  assert.equal(t.snapshot().lastError,'partial_receipt');assert.deepEqual(t.snapshot().partial,{verified:1,total:2});
  assert.equal(store.snapshot().queued.length,2);assert.equal(store.snapshot().confirmed.length,4);exactCounts(6);t.stop();
  checks.push('actual conflicting event and valid event yield partial receipt; retain entire browser package');
  // Boundary-only fixture: populate registry entries while stopped; no fabricated DB imports.
  await bridge.close();bridge=null;const marker=path.join(dir,'stage8-workspace.json'),state=JSON.parse(fs.readFileSync(marker,'utf8'));
  while(state.batches.length<MAX_BATCHES-1)state.batches.push({id:randomUUID(),sha256:'0'.repeat(64)});
  fs.writeFileSync(marker,JSON.stringify(state));bridge=await startBridge(mvp,dir);
  const id=randomUUID(),last=await request([event('007')],id);assert.equal(last.status,200);exactCounts(7);
  const overflow=await request([event('008')]);assert.equal(overflow.status,409);assert.equal(overflow.body.code,'registry_limit');
  assert.equal((await request([event('007')],id)).status,200);exactCounts(7);
  assert.equal(JSON.parse(fs.readFileSync(marker,'utf8')).batches.length,MAX_BATCHES);
  checks.push('registry boundary: seeded marker to 599, real import 600, new 601 rejected, known batch retry still verifies');
  // Regression for Windows FlushFileBuffers/EPERM after a successful first import.
  // Only intercept the exact test receipt descriptor: one forced flush failure
  // creates the real pending workspace; subsequent read-only flushes fail as
  // on the owner's Windows. SQLite and HTTP are not mocked.
  await bridge.close();bridge=null;
  const winDir=path.join(root,'windows-flush'),winId=randomUUID(),winEvents=['001','002','003','004'].map(id=>event(id));
  const receiptPath=path.join(winDir,'import','receipt-'+winId+'.json');
  const winMarker=path.join(winDir,'stage8-workspace.json');
  const realOpen=fs.openSync,realSync=fs.fsyncSync,realClose=fs.closeSync,descriptors=new Map(),flushed=[];
  let forceFailure=true;
  fs.openSync=function(p,flags,...args){const fd=realOpen.call(fs,p,flags,...args);if(p===receiptPath)descriptors.set(fd,flags);return fd;};
  fs.closeSync=function(fd){descriptors.delete(fd);return realClose.call(fs,fd);};
  fs.fsyncSync=function(fd){
    if(descriptors.has(fd)){
      const mode=descriptors.get(fd);flushed.push(mode);
      if(forceFailure||mode==='r'){forceFailure=false;throw Object.assign(Error('test receipt flush EPERM'),{code:'EPERM'});}
    }
    return realSync.call(fs,fd);
  };
  try{
    bridge=await startBridge(mvp,winDir);const winWorkspace=bridge.workspace_id;
    const failed=await request(winEvents,winId);
    assert.equal(failed.status,503);assert.equal(failed.body.code,'import_unconfirmed');
    assert.equal(JSON.parse(fs.readFileSync(winMarker,'utf8')).database,'pending');
    const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
    assert.equal(receipt.results.filter(r=>r.status==='verified').length,4);exactCounts(4,winDir);
    await bridge.close();bridge=null;bridge=await startBridge(mvp,winDir);assert.equal(bridge.workspace_id,winWorkspace);
    const recovered=await request(winEvents,winId);assert.equal(recovered.status,200);assert.equal(recovered.body.status,'verified');
    assert.deepEqual(recovered.body.receipt,receipt);exactCounts(4,winDir);
    const saved=JSON.parse(fs.readFileSync(winMarker,'utf8'));assert.equal(saved.database,'ready');assert.equal(saved.batches.length,1);
    assert.deepEqual(flushed,['r+','r+']);
  }finally{fs.openSync=realOpen;fs.fsyncSync=realSync;fs.closeSync=realClose;}
  checks.push('Windows flush EPERM regression: real 4 committed rows, pending marker and receipt; restart/retry exact UUID, verified, ready, 4 jobs (simulated Windows descriptor restriction)');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,actual_messages:7,actual_jobs:7,windows_recovery_messages:4,windows_recovery_jobs:4,registry_boundary:'test-only seeded marker'}));
}
main().catch(e=>{console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e.code||'check_failed',diagnostic:e.message}));process.exitCode=1;})
.finally(async()=>{t?.stop();if(bridge)await bridge.close();fs.rmSync(root,{recursive:true,force:true});});
