/* Stage 8.2 real loopback HTTP + pinned MVP CLI/SQLite checks. Temporary fixture data only. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{DatabaseSync}=require('node:sqlite');
const {startBridge,ORIGIN,PORT,MAX_BODY}=require('./fixture-bridge.cjs');
const Outbox=require('../src/fixture-outbox.js'),Events=require('../src/fixture-events.js'),Monitor=require('../src/fixture-monitor.js');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-fixture-bridge.cjs <mvp-dir>');process.exit(2);}
const mvp=path.resolve(process.argv[2]),root=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage8-test-'));
const dir=path.join(root,'workspace'),dbPath=path.join(dir,'import','synthetic-stage7.sqlite'),marker=path.join(dir,'stage8-workspace.json');
const checks=[];let bridge;
const pass=name=>checks.push(name);
const headers=()=>({Authorization:'Bearer '+bridge.token,Origin:ORIGIN,'Content-Type':'application/json'});
function request(route,{method='GET',body,raw,extra={},auth=true}={}){
  return new Promise((resolve,reject)=>{
    const data=raw===undefined?(body===undefined?undefined:JSON.stringify(body)):raw;
    const h={...(auth?headers():{}),...(data!==undefined?{'Content-Length':Buffer.byteLength(data)}:{}),...extra};
    const req=http.request({host:'127.0.0.1',port:PORT,path:route,method,headers:h,agent:false},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{
        try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString()),headers:res.headers});}catch(e){reject(e);}
      });
    });
    req.setTimeout(60000,()=>req.destroy(Error('test_timeout')));req.on('error',reject);req.end(data);
  });
}
const post=(body,extra={})=>request('/api/v1/batches',{method:'POST',body,...extra});
const health=(extra={})=>request('/api/v1/health',extra);
const expect=async(p,status,code)=>{const r=await p;assert.equal(r.status,status,JSON.stringify(r.body));if(code)assert.equal(r.body.code,code);assert.equal(r.headers['access-control-allow-origin'],undefined);assert.equal(r.headers['cache-control'],'no-store');return r.body;};
const event=(id,source=Events.IDS[0],text='Синтетика: тестовая заявка.')=>({source_id:source,message_id:id,published_at:'2026-12-19T12:00:00.000Z',received_at:'2026-12-19T12:01:00.000Z',text,author_id:null,author_name:null,username:null,message_url:null});
const packet=async(events,id=randomUUID(),workspace=bridge.workspace_id)=>({version:1,workspace_id:workspace,batch_id:id,sha256:await Outbox.digest(events),events});
const state=()=>JSON.parse(fs.readFileSync(marker,'utf8'));
function rows(){
  const db=new DatabaseSync(dbPath,{readOnly:true});try{return {messages:db.prepare('SELECT source_id,message_id,published_at,received_at,text,author_id,author_name,username,message_url FROM messages ORDER BY source_id,message_id').all(),jobs:db.prepare('SELECT count(*) AS n FROM jobs WHERE kind=\'filter\'').get().n,orphan:db.prepare('SELECT count(*) AS n FROM jobs j LEFT JOIN messages m ON m.id=j.message_id WHERE m.id IS NULL').get().n};}finally{db.close();}
}
const normalized=a=>a.map(e=>({...e})).sort((a,b)=>Outbox.key(a).localeCompare(Outbox.key(b)));
async function verified(body,packet){
  const events=packet.events;assert.equal(body.receipt.batch_id,packet.batch_id);
  assert.equal(body.workspace_id,bridge.workspace_id);assert.equal(body.status,'verified');
  assert.equal(body.receipt.sha256,await Outbox.digest(events));
  assert.equal(Outbox.validateReceipt(body.receipt,{id:body.receipt.batch_id},events),true);
}
async function main(){
  bridge=await startBridge(mvp,dir);
  const firstId=bridge.workspace_id,token=bridge.token;
  const h=await expect(health(),200);assert.equal(h.status,'ready');assert.equal(h.workspace_id,firstId);assert.equal(fs.existsSync(dbPath),false);
  const initial=fs.readFileSync(marker,'utf8');
  assert.equal(initial.includes(token),false);
  pass('authorized health: stable workspace ID, no database or token persisted');
  await expect(health({auth:false}),401,'unauthorized');
  await expect(health({extra:{Authorization:'Bearer '+'0'.repeat(64)}}),401,'unauthorized');
  await expect(health({extra:{Host:'example.test'}}),403,'forbidden_host');
  await expect(health({extra:{Origin:'null'}}),403,'forbidden_origin');
  await expect(health({extra:{Origin:'https://example.test'}}),403,'forbidden_origin');
  await expect(request('/api/v1/batches',{method:'OPTIONS',extra:{Origin:'https://example.test'}}),403,'forbidden_origin');
  await expect(request('/api/v1/batches',{method:'GET'}),405,'method_not_allowed');
  await expect(request('/import/synthetic-stage7.sqlite'),404,'not_found');
  await expect(request('/../../etc/passwd'),404,'not_found');
  await expect(request('/api/v1/health?token=abc'),404,'not_found');
  await expect(request('/api/v1/batches',{method:'POST',auth:false,body:{}}),403,'forbidden_origin');
  assert.equal(fs.readFileSync(marker,'utf8'),initial);
  pass('authorization, Host, Origin, file/null, preflight, methods, traversal, exact paths fail closed');

  const first=await packet([event('001'),event('001',Events.IDS[1])]);
  await expect(post(first,{extra:{Authorization:'Bearer '+'a'.repeat(64)}}),401,'unauthorized');
  await expect(post(first,{extra:{Origin:'null'}}),403,'forbidden_origin');
  await expect(post(first,{extra:{'Content-Type':'text/plain'}}),415,'unsupported_media_type');
  await expect(post(first,{extra:{'Content-Encoding':'gzip'}}),415,'unsupported_content_encoding');
  await expect(post(null,{raw:'{"x":'}),400,'invalid_json');
  await expect(post(null,{raw:Buffer.from([0xff,0xfe])}),400,'invalid_json');
  await expect(post(null,{raw:'{"version":1,"versi\\u006fn":1}'}),400,'duplicate_json_key');
  await expect(post({...first,extra:true}),400,'invalid_batch');
  await expect(post({...first,batch_id:'bad'}),400,'invalid_batch');
  await expect(post({...first,workspace_id:randomUUID()}),409,'workspace_mismatch');
  await expect(post({...first,sha256:'0'.repeat(64)}),400,'digest_mismatch');
  await expect(post({...first,events:[event('001'),event('001')]}),400,'invalid_batch');
  await expect(post({...first,events:[{...event('002'),author_name:'test-user'}]}),400,'invalid_batch');
  await expect(post({...first,events:[{...event('002'),source_id:'not-fixture'}]}),400,'invalid_batch');
  await expect(post({...first,events:Array.from({length:601},(_,i)=>event(String(i)))}),400,'invalid_batch');
  await expect(post(null,{raw:'x'.repeat(MAX_BODY+1)}),413,'body_too_large');
  assert.equal(fs.readFileSync(marker,'utf8'),initial);assert.equal(fs.existsSync(dbPath),false);
  pass('invalid UTF-8/JSON structure, duplicate members/pairs, digest, scope, limit and workspace rejected before DB'); 
  const stalled=await new Promise((resolve,reject)=>{
    const q=http.request({host:'127.0.0.1',port:PORT,path:'/api/v1/batches',method:'POST',headers:{...headers(),'Content-Length':'50'},agent:false},res=>{
      const parts=[];res.on('data',x=>parts.push(x));res.on('end',()=>{q.destroy();resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(parts).toString())});});
    });
    q.on('error',reject);q.setTimeout(20000,()=>q.destroy(Error('test_timeout')));q.write('{');
  });
  assert.equal(stalled.status,408);assert.equal(stalled.body.code,'body_timeout');
  await expect(health(),200);assert.equal(fs.readFileSync(marker,'utf8'),initial);
  pass('incomplete request body times out without import and releases request slot');


  // Reserve the request slot while a valid body arrives slowly; second POST fails.
  const payload=JSON.stringify(first);
  let held;
  const response=new Promise((resolve,reject)=>{
    held=http.request({host:'127.0.0.1',port:PORT,path:'/api/v1/batches',method:'POST',headers:{...headers(),'Content-Length':Buffer.byteLength(payload)},agent:false},res=>{
      const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}));
    });held.on('error',reject);held.write(payload.slice(0,10));
  });
  try{
    // Probe only read-only health until the initial request reserves the slot.
    let busy=false;
    for(let i=0;i<50;i++){const r=await health();if(r.status===503&&r.body.code==='busy'){busy=true;break;}await new Promise(r=>setTimeout(r,20));}
    assert.equal(busy,true);
    await expect(post(first),429,'busy');
    await assert.rejects(startBridge(mvp,dir),/workspace_locked/);
    held.end(payload.slice(10));
    const r=await response;assert.equal(r.status,200);await verified(r.body,first);
  }finally{if(!held.writableEnded)held.destroy();}
  assert.equal(rows().jobs,2);assert.equal(state().batches.length,1);
  pass('one reserved operation; concurrent HTTP and second workspace owner rejected; exact committed receipt');

  // Retry identical request and validate both rows and jobs are unchanged.
  const original=rows();const repeat=await expect(post(first),200);await verified(repeat,first);
  assert.deepEqual(rows(),original);assert.equal(state().batches.length,1);
  assert.deepEqual(normalized(rows().messages),normalized(first.events));
  const changed=await packet([{...first.events[0],text:'Синтетика: изменённый текст.'}],first.batch_id);
  await expect(post(changed),409,'batch_conflict');assert.deepEqual(rows(),original);
  pass('idempotent identical retry; same UUID with changed digest cannot import');

  const mixed=await packet([{...first.events[0],text:'Синтетика: другая версия.'},event('003')]);
  const partial=await expect(post(mixed),422);assert.equal(partial.status,'partial');
  assert.deepEqual(partial.receipt.results.map(r=>r.status),['conflict','verified']);
  assert.equal(rows().jobs,3);assert.equal(rows().orphan,0);
  assert.equal(Outbox.validateReceipt(partial.receipt,{id:mixed.batch_id},mixed.events),false);
  pass('mixed import returns partial receipt, preserves original text and creates one new job');

  await bridge.close();bridge=await startBridge(mvp,dir);
  assert.equal(bridge.workspace_id,firstId);assert.notEqual(bridge.token,token);
  await expect(health({extra:{Authorization:'Bearer '+token}}),401,'unauthorized');
  await expect(post(changed),409,'batch_conflict');
  await verified(await expect(post(first),200),first);
  assert.equal(rows().jobs,3);assert.equal(state().batches.length,2);
  pass('restart persists workspace/UUID digest registry, rotates token, retries without duplicate');

  // Stage 6/7 maximum known synthetic stream in a distinct database.
  await bridge.close();bridge=await startBridge(mvp,path.join(root,'volume'));
  const seen=new Map();
  const engine=Events.create(Events.IDS,{now:()=> '2026-12-19T15:00:00.000Z',persist:records=>{for(const e of records)if(!seen.has(Outbox.key(e)))seen.set(Outbox.key(e),e);}});
  for(let cycle=0;cycle<20;cycle++)for(const id of Events.IDS){const r=engine.scan(id,Monitor.streamRows(cycle));assert.equal(r.ok,true);assert.equal(engine.acknowledge(r.batch.id).ok,true);}
  const all=[...seen.values()];assert.equal(all.length,63);
  const volume=await packet(all);await verified(await expect(post(volume),200),volume);await verified(await expect(post(volume),200),volume);
  const volDb=new DatabaseSync(path.join(root,'volume','import','synthetic-stage7.sqlite'),{readOnly:true});
  try{assert.equal(volDb.prepare('SELECT COUNT(*) n FROM messages').get().n,63);assert.equal(volDb.prepare('SELECT COUNT(*) n FROM jobs').get().n,63);}
  finally{volDb.close();}
  pass('20×3 synthetic stream: 63 unique SQLite events and jobs; identical HTTP repeat creates no duplicates');

  // Disconnect after durable UUID reservation but before receiving the reply.
  await bridge.close();const disconnectDir=path.join(root,'disconnect');bridge=await startBridge(mvp,disconnectDir);
  const lostPacket=await packet([event('004')]),lostBody=JSON.stringify(lostPacket);
  let received=false;
  const abandoned=http.request({host:'127.0.0.1',port:PORT,path:'/api/v1/batches',method:'POST',headers:{...headers(),'Content-Length':Buffer.byteLength(lostBody)},agent:false},res=>{received=true;res.resume();});
  abandoned.on('error',()=>{});abandoned.end(lostBody);
  try{
    const statePath=path.join(disconnectDir,'stage8-workspace.json');
    let reserved=false;
    for(let i=0;i<200;i++){
      if(JSON.parse(fs.readFileSync(statePath,'utf8')).batches.some(b=>b.id===lostPacket.batch_id)){reserved=true;break;}
      await new Promise(r=>setTimeout(r,5));
    }
    assert.equal(reserved,true);assert.equal(received,false);
  }finally{abandoned.destroy();}
  let returned=false;
  for(let i=0;i<300;i++){const r=await health();if(r.status===200){returned=true;break;}await new Promise(r=>setTimeout(r,20));}
  assert.equal(returned,true);
  const lostDb=new DatabaseSync(path.join(disconnectDir,'import','synthetic-stage7.sqlite'),{readOnly:true});
  try{assert.equal(lostDb.prepare('SELECT COUNT(*) n FROM messages').get().n,1);assert.equal(lostDb.prepare('SELECT COUNT(*) n FROM jobs').get().n,1);}finally{lostDb.close();}
  await verified(await expect(post(lostPacket),200),lostPacket);
  const rechecked=new DatabaseSync(path.join(disconnectDir,'import','synthetic-stage7.sqlite'),{readOnly:true});
  try{assert.equal(rechecked.prepare('SELECT COUNT(*) n FROM jobs').get().n,1);}finally{rechecked.close();}
  pass('HTTP client disconnected before receipt; import completed, exact retry reverified one event/job');

  // Bad workspace/DB and version checks, with no server running for startup cases.
  await bridge.close();bridge=null;
  const originalMarker=fs.readFileSync(marker);
  fs.writeFileSync(marker,'{}');await assert.rejects(startBridge(mvp,dir),/invalid_workspace/);fs.writeFileSync(marker,originalMarker);
  const alien=path.join(root,'alien');fs.mkdirSync(alien);fs.writeFileSync(path.join(alien,'keep.txt'),'keep');
  await assert.rejects(startBridge(mvp,alien),/workspace_not_empty/);assert.deepEqual(fs.readdirSync(alien),['keep.txt']);
  const stale=path.join(dir,'stage8.lock');fs.writeFileSync(stale,'test');await assert.rejects(startBridge(mvp,dir),/workspace_locked/);fs.unlinkSync(stale);
  fs.writeFileSync(path.join(dir,'import','import.lock'),'test');await assert.rejects(startBridge(mvp,dir),/invalid_import_workspace/);fs.unlinkSync(path.join(dir,'import','import.lock'));
  const wrong=path.join(root,'wrong');fs.mkdirSync(wrong);fs.writeFileSync(path.join(wrong,'config.example.json'),'{}');
  await assert.rejects(startBridge(wrong,path.join(root,'never-created')),/mvp_version_mismatch/);assert.equal(fs.existsSync(path.join(root,'never-created')),false);
  await assert.rejects(startBridge(mvp,path.join(path.dirname(mvp),'forbidden')),/workspace_inside_repo/);
  const lost=path.join(root,'deleted-db');fs.renameSync(dbPath,lost);
  await assert.rejects(startBridge(mvp,dir),/invalid_import_workspace|database_mismatch/);
  assert.equal(fs.existsSync(dbPath),false);
  fs.copyFileSync(lost,dbPath);await assert.rejects(startBridge(mvp,dir),/database_mismatch/);fs.unlinkSync(dbPath);fs.renameSync(lost,dbPath);
  pass('corrupt marker, foreign files, stale locks, wrong MVP, repo path, deleted DB rejected');

  bridge=await startBridge(mvp,dir);
  const disposable=path.join(root,'occupied');
  await assert.rejects(startBridge(mvp,disposable),/port_in_use/);
  assert.equal(fs.existsSync(path.join(disposable,'stage8.lock')),false);
  await verified(await expect(post(first),200),first);
  // Detect a live marker change before reading or importing any data.
  fs.writeFileSync(marker,'{');await expect(health(),503,'invalid_workspace');
  await expect(post(first),503,'invalid_workspace');fs.writeFileSync(marker,originalMarker);
  await expect(health(),200);
  pass('occupied loopback port releases own workspace lock; original server remains functional');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,volume_events:63,volume_jobs:63}));
}
main().catch(e=>{console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e.code||'check_failed'}));process.exitCode=1;})
  .finally(async()=>{if(bridge)await bridge.close();fs.rmSync(root,{recursive:true,force:true});});
