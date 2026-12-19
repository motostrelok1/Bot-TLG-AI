/* Stage 8.5: cross-layer synthetic panel/transport, actual HTTP, pinned MVP CLI and SQLite. Not Chrome. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {startBridge,ORIGIN,PORT,MAX_BODY}=require('./fixture-bridge.cjs');
const {report}=require('./report-stage8-workspace.cjs');
const Monitor=require('../src/fixture-monitor.js'),Outbox=require('../src/fixture-outbox.js'),Transfer=require('../src/fixture-auto-transfer.js');
const {bootPanel,setupUI,memory,until}=require('../tests/helpers/auto-panel-dom.cjs');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-fixture-acceptance.cjs <mvp-dir>');process.exit(2);}
const mvp=path.resolve(process.argv[2]),root=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage85-'));
const checks=[],metrics={};let bridge,dir,storage,ui,gate=null,hold=false,requests,posts,replies;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const snapshot=()=>Monitor.createStore(storage,{auto:true}).snapshot();
const batch=()=>Monitor.createStore(storage,{auto:true}).currentBatch();
const dbPath=()=>path.join(dir,'import','synthetic-stage7.sqlite');
const sorted=rows=>rows.map(x=>({...x})).sort((a,b)=>Outbox.key(a).localeCompare(Outbox.key(b)));
const event=(id)=>({source_id:'fixture-webk-1',message_id:id,published_at:'2026-12-19T12:00:00.000Z',received_at:'2026-12-19T12:01:00.000Z',text:'Синтетика',author_id:null,author_name:null,username:null,message_url:null});
const settings={...Monitor.defaults(),ids:[Monitor.IDS[0]]};
function dbRows(){
  const db=new DatabaseSync(dbPath(),{readOnly:true});
  try{return {
    events:db.prepare('select source_id,message_id,published_at,received_at,text,author_id,author_name,username,message_url from messages').all(),
    jobs:db.prepare("select count(*) n from jobs where kind='filter'").get().n,
    missing:db.prepare("select count(*) n from messages m where (select count(*) from jobs j where j.message_id=m.id and j.kind='filter')<>1").get().n,
    orphan:db.prepare('select count(*) n from jobs j left join messages m on j.message_id=m.id where m.id is null').get().n,
    blocked:db.prepare("select count(*) n from jobs where status in ('paused','blocked_permission')").get().n
  };}finally{db.close();}
}
function exactRows(expected){
  const s=dbRows();assert.deepEqual(sorted(s.events),sorted(expected));
  assert.equal(s.jobs,expected.length);assert.equal(s.missing,0);assert.equal(s.orphan,0);assert.equal(s.blocked,0);
}
async function fetchLocal(url,o){
  assert.equal(new URL(url).origin,ORIGIN);
  requests++;const post=o.method==='POST';
  if(post)posts.push(JSON.parse(o.body));
  const r=await fetch(url,{...o,headers:{...o.headers,...(post?{Origin:ORIGIN}:{})}});
  if(!post)return r;
  const text=await r.text(),body=JSON.parse(text);replies.push({status:r.status,body});
  const response=()=>new Response(text,{status:r.status,headers:r.headers});
  if(hold){hold=false;return new Promise(resolve=>{gate=()=>{gate=null;resolve(response());};});}
  return response();
}
function boot(opts={}){
  return bootPanel(storage,{fetchImpl:fetchLocal,...opts});
}
async function connect(){
  ui.token.value=bridge.token;await ui.connect.click();
  assert.equal(ui.token.value,'');assert.equal(ui['send-start'].disabled,false);
}
function send(){ui['send-interval'].value='1';ui['send-start'].click();}
async function scan(opts){setupUI(ui,{ids:Monitor.IDS,...opts});await ui.start.click();}
async function confirmed(n){
  await until(()=>ui['outbox-confirmed'].textContent===n,60000);
  assert.equal(ui['outbox-pending'].textContent,0);assert.equal(ui['outbox-batch'].textContent,0);
}
function disposeUI(){if(ui){ui.window.listeners.pagehide();ui=null;}if(gate)gate();hold=false;}
async function close(){disposeUI();if(bridge){await bridge.close();bridge=null;}}
async function fresh(name){
  await close();dir=path.join(root,name);bridge=await startBridge(mvp,dir);
  storage=memory();requests=0;posts=[];replies=[];ui=boot();
}
function check(id,detail,extra={}){checks.push({id,detail,...extra});}
async function main(){
  await fresh('edits');
  await scan({cycles:1,scenario:'normal'});assert.equal(snapshot().queued.length,6);await connect();hold=true;send();
  await until(()=>!!gate,60000);assert.equal(replies[0].status,200);const first=batch();const firstEvents=first.events;
  assert.equal(firstEvents.length,6);exactRows(firstEvents);
  await scan({cycles:1,scenario:'updated'});
  assert.equal(ui.edited_count.textContent,3);assert.equal(ui.new_count.textContent,3);
  assert.deepEqual(batch(),first);assert.equal(snapshot().queued.length,9);assert.equal(snapshot().confirmed.length,0);
  gate();await confirmed(9);ui['send-stop'].click();
  assert.equal(posts.length,2);assert.equal(posts[0].batch_id,first.id);
  assert.notEqual(posts[1].batch_id,first.id);assert.equal(posts[1].events.length,3);
  exactRows([...firstEvents,...posts[1].events]);
  const prior=posts.length;await scan({cycles:1,scenario:'updated'});assert.equal(ui.new_count.textContent,0);
  send();await wait(1200);ui['send-stop'].click();assert.equal(posts.length,prior);
  check('A8-02','actual UI edits + new arrivals while first reply held; immutable first version, new batch after ACK, repeat no POST',{first:6,additional:3,edited:3,jobs:9});

  await fresh('volume');
  await connect();send();const start=performance.now();
  await scan({cycles:20,scenario:'stream'});await confirmed(63);
  const duration=Math.round(performance.now()-start);
  assert.equal(ui.cycles.textContent,'20 / 20');assert.equal(ui.steps.textContent,60);assert.equal(ui.new_count.textContent,63);
  const exactFirst=posts.flatMap(p=>p.events);
  assert.equal(exactFirst.length,63);assert.equal(new Set(exactFirst.map(Outbox.key)).size,63);
  exactRows(exactFirst);assert.equal(snapshot().saved.length,63);assert.equal(ui.downloads.length,0);
  assert.equal(ui['send-verified-events'].textContent,63);assert.equal(ui['send-posts'].textContent,posts.length);
  assert.ok(!storage.getItem(Monitor.AUTO_KEY).includes(bridge.token));assert.ok(!ui['transfer-log'].textContent.includes(bridge.token));
  const sent=posts.length,repStart=performance.now();
  await scan({cycles:20,scenario:'stream'});assert.equal(ui.new_count.textContent,0);assert.equal(ui.steps.textContent,60);
  assert.equal(posts.length,sent);await confirmed(63);exactRows(exactFirst);ui['send-stop'].click();
  metrics.volume={cycles:20,channels:3,steps:60,unique:63,jobs:63,confirmed:63,pending:0,active:0,new_on_repeat:0,posts:sent,elapsed_ms:duration,repeat_ms:Math.round(performance.now()-repStart)};
  assert.throws(()=>report(dir,63),/workspace_locked/);
  await close();
  const checked=report(dir,63);assert.equal(checked.status,'PASS');assert.equal(checked.filter_jobs,63);assert.equal(checked.missing_or_multiple_jobs,0);assert.equal(report(dir,62).status,'FAIL');
  check('A8-14','20×3 panel scan, auto POST and exact SQLite; repeat creates no POST/jobs; stopped workspace report verified',metrics.volume);

  await fresh('lifecycle');
  await scan({ids:[Monitor.IDS[0]],cycles:1,scenario:'normal'});await connect();hold=true;send();
  await until(()=>!!gate,60000);const initial=batch();exactRows(initial.events);
  // Simulate background visibility and explicit return through real event handlers.
  ui.document.visibilityState='hidden';ui.document.listeners.visibilitychange();
  assert.equal(ui['send-resume'].disabled,true);gate();
  ui.document.visibilityState='visible';ui.document.listeners.visibilitychange();
  await until(()=>!ui['send-resume'].disabled);
  const count=posts.length;await wait(1200);assert.equal(posts.length,count);assert.deepEqual(batch(),initial);
  hold=true;ui['send-resume'].click();await until(()=>!!gate,60000);
  assert.deepEqual(posts[0],posts[1]);ui['send-stop'].click();await until(()=>!ui['send-start'].disabled);
  assert.equal(snapshot().confirmed.length,0);assert.deepEqual(batch(),initial);
  // Simulate F5 with response still held (the old session cannot apply it).
  const workspace=bridge.workspace_id,token=bridge.token;
  disposeUI();await bridge.close();bridge=await startBridge(mvp,dir);
  assert.equal(bridge.workspace_id,workspace);assert.notEqual(bridge.token,token);
  const before=requests;ui=boot();assert.equal(ui['outbox-batch'].textContent,2);assert.equal(ui['send-start'].disabled,true);
  assert.equal(ui['send-posts'].textContent,0);assert.equal(ui.token.value,'');
  await wait(1200);assert.equal(requests,before);
  ui.token.value=token;await ui.connect.click();assert.equal(ui['send-start'].disabled,true);
  await connect();send();await confirmed(2);ui['send-stop'].click();
  assert.deepEqual(posts[0],posts[2]);exactRows(initial.events);
  check('A8-05/A8-09','actual delayed committed reply, background/resume/stop/pagehide, restored same active after server restart; old token rejected, manual connect/start, no duplicates',{posts:3,confirmed:2,jobs:2});

  await fresh('missing-jobs');
  await scan({ids:[Monitor.IDS[0]],cycles:1,scenario:'normal'});await connect();hold=true;send();
  await until(()=>!!gate,60000);const old=batch();exactRows(old.events);ui['send-stop'].click();
  await close();
  // Deliberate corruption confined to disposable, stopped fixture database.
  const db=new DatabaseSync(dbPath());
  try{
    db.prepare("delete from jobs where message_id=(select id from messages where message_id='001')").run();
    db.prepare("update jobs set status='blocked_permission' where message_id=(select id from messages where message_id='002')").run();
  }finally{db.close();}
  bridge=await startBridge(mvp,dir);ui=boot();await connect();send();
  await until(()=>ui['transfer-status'].textContent.includes('partial_receipt'),60000);
  const r=replies.at(-1);assert.equal(r.status,422);assert.deepEqual(r.body.receipt.results.map(x=>x.status),['job_missing','job_blocked']);
  assert.deepEqual(batch(),old);assert.equal(snapshot().confirmed.length,0);assert.equal(snapshot().queued.length,2);
  const n=posts.length;await wait(1200);assert.equal(posts.length,n);
  const damaged=dbRows();assert.equal(damaged.events.length,2);assert.equal(damaged.jobs,1);assert.equal(damaged.missing,1);assert.equal(damaged.blocked,1);
  await close();const damageReport=report(dir,2);assert.equal(damageReport.status,'FAIL');assert.equal(damageReport.missing_or_multiple_jobs,1);assert.equal(damageReport.blocked_jobs,1);
  check('A8-08','real retry after artificial missing/blocked filter jobs; HTTP 422 and whole package retained; stopped workspace report fails',{missing:1,blocked:1,confirmed:0,pending:2});

  await fresh('offline-budget');disposeUI();
  const localStore=Monitor.createStore(storage,{auto:true});localStore.save(settings,[event('001'),event('002')]);
  let seq=0,now=0;const timers=new Map();
  const t=Transfer.create(localStore,{now:()=>now,schedule(fn,ms){const id=++seq;timers.set(id,{fn,ms});return id;},cancelTimer:id=>timers.delete(id),fetchImpl:fetchLocal});
  const idle=()=>until(()=>!t.snapshot().inFlight,60000);
  try{
    assert.equal((await t.connect(bridge.token)).ok,true);const workspace=bridge.workspace_id;
    await bridge.close();bridge=null;
    assert.equal(t.start(1).ok,true);await idle();
    const active=localStore.currentBatch();
    for(const ms of [5000,10000,20000,40000]){
      const entry=[...timers].find(([,x])=>x.ms===ms);assert.ok(entry);
      timers.delete(entry[0]);now+=ms;entry[1].fn();await idle();
    }
    assert.equal(t.snapshot().phase,'error');assert.equal(t.snapshot().metrics.postAttempts,5);
    assert.equal(t.snapshot().metrics.retryAttempts,4);assert.equal(timers.size,0);
    assert.equal(posts.length,5);for(const p of posts)assert.deepEqual(p,posts[0]);
    assert.deepEqual(localStore.currentBatch(),active);assert.equal(localStore.snapshot().confirmed.length,0);assert.equal(fs.existsSync(dbPath()),false);
    bridge=await startBridge(mvp,dir);assert.equal(bridge.workspace_id,workspace);assert.equal(posts.length,5);
    assert.equal((await t.connect(bridge.token)).ok,true);assert.equal(t.start(1).ok,true);await idle();
    assert.deepEqual(posts[5],posts[0]);assert.equal(localStore.snapshot().confirmed.length,2);exactRows(active.events);
    check('A8-04','five actual failed HTTP attempts while listener stopped, virtual retry delays, then explicit reconnect/start to same workspace',{failed_attempts:5,confirmed:2,jobs:2});
  }finally{t.stop();}

  await fresh('limits');disposeUI();
  const marker=path.join(dir,'stage8-workspace.json'),markerBefore=fs.readFileSync(marker,'utf8');
  // Streaming size guard without Content-Length (actual HTTP chunked request).
  const streamed=await new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:PORT,path:'/api/v1/batches',method:'POST',agent:false,
      headers:{Authorization:'Bearer '+bridge.token,Origin:ORIGIN,'Content-Type':'application/json','Transfer-Encoding':'chunked'}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}));
    });
    req.on('error',reject);req.setTimeout(20000,()=>req.destroy(Error('test_timeout')));
    req.end(Buffer.alloc(MAX_BODY+1,0x20));
  });
  assert.equal(streamed.status,413);assert.equal(streamed.body.code,'body_too_large');
  assert.equal(fs.readFileSync(marker,'utf8'),markerBefore);assert.equal(fs.existsSync(dbPath()),false);
  check('A8-07','actual chunked request exceeds 4,000,000 bytes without Content-Length: 413, no database or registry change');
  storage.setItem(Monitor.AUTO_KEY,'{"corrupted":');
  const corrupt=storage.getItem(Monitor.AUTO_KEY),calls=requests;ui=boot();assert.equal(ui.start.disabled,true);assert.equal(ui.connect.disabled,true);
  await scan({cycles:1});ui.token.value=bridge.token;await ui.connect.click();ui['send-start'].click();
  assert.equal(requests,calls);assert.equal(storage.getItem(Monitor.AUTO_KEY),corrupt);assert.equal(fs.existsSync(dbPath()),false);
  check('A8-10','damaged localStorage blocks synthetic UI and does not overwrite damaged bytes or make requests');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,metrics}));
}
main().catch(e=>{console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e.code||'check_failed'}));process.exitCode=1;})
.finally(async()=>{await close();fs.rmSync(root,{recursive:true,force:true});});
