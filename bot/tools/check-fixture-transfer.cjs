/* Real CLI / SQLite acceptance check with generated data and disposable workspaces. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{spawnSync}=require('node:child_process'),{DatabaseSync}=require('node:sqlite');
const Monitor=require('../src/fixture-monitor.js'),Events=require('../src/fixture-events.js'),Outbox=require('../src/fixture-outbox.js');
const importer=path.join(__dirname,'import-fixture-batch.cjs');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-fixture-transfer.cjs <mvp-dir>');process.exit(2);}
const mvp=path.resolve(process.argv[2]);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage7-e2e-'));
const checks=[];
const pass=name=>checks.push(name);
function memory(){const m=new Map();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};}
function file(batch){
  const p=path.join(root,'bot-batch-'+batch.id+'.json');
  fs.writeFileSync(p,JSON.stringify(batch.events,null,2));return p;
}
function invoke(f,dir,mvpPath=mvp){
  const r=spawnSync(process.execPath,[importer,mvpPath,f,dir],{encoding:'utf8',timeout:60000});
  assert.ok(r.status!==null,'importer did not complete');
  return {exit:r.status,result:JSON.parse((r.stdout||r.stderr).trim())};
}
function readReceipt(dir,batch){return JSON.parse(fs.readFileSync(path.join(dir,'receipt-'+batch.id+'.json'),'utf8'));}
function stateOf(dir){
  const db=new DatabaseSync(path.join(dir,'synthetic-stage7.sqlite'),{readOnly:true});
  try{return {keys:db.prepare('SELECT source_id,message_id FROM messages').all().map(Outbox.key).sort(),jobs:db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='filter'").get().n};}
  finally{db.close();}
}
async function main(){
  const storage=memory(),store=Monitor.createStore(storage),settings={...Monitor.defaults(),ids:[...Monitor.IDS]};
  const engine=Events.create(Events.IDS,{now:()=> '2026-12-19T15:00:00.000Z',persist:rows=>store.save(settings,rows)});
  for(let cycle=0;cycle<20;cycle++)for(const id of Events.IDS){
    const scanned=engine.scan(id,Monitor.streamRows(cycle));assert.equal(scanned.ok,true);
    assert.equal(engine.acknowledge(scanned.batch.id).ok,true);
  }
  const batch=store.prepareBatch(randomUUID());
  assert.equal(batch.events.length,63);
  assert.equal(store.snapshot().confirmed.length,0);
  const fixture=file(batch),dir=path.join(root,'workspace');
  pass('63 unique queued events across 20 cycles / 3 sources');
  const first=invoke(fixture,dir);
  assert.equal(first.exit,0);assert.equal(first.result.counts.inserted,63);assert.equal(first.result.verified,63);
  assert.deepEqual(stateOf(dir),{keys:batch.events.map(Outbox.key).sort(),jobs:63});
  pass('real import commits exact 63 pairs and 63 jobs');
  // Simulate a lost receipt/browser reload; export the same file again.
  const reopened=Monitor.createStore(storage);
  assert.deepEqual(reopened.prepareBatch(randomUUID()),batch);
  const repeat=invoke(fixture,dir);assert.equal(repeat.exit,0);assert.equal(repeat.result.counts.inserted,0);assert.equal(repeat.result.counts.duplicate,63);
  assert.equal(stateOf(dir).jobs,63);
  pass('lost receipt / restart / exact retry creates zero duplicate jobs');
  const ack=await reopened.applyReceipt(readReceipt(dir,batch));
  assert.equal(ack.ok,true);assert.equal(reopened.snapshot().queued.length,0);assert.equal(reopened.snapshot().confirmed.length,63);
  assert.equal(Monitor.createStore(storage).snapshot().confirmed.length,63);
  pass('actual SQLite receipt closes the entire persisted queue');

  // Simulate an existing first version different from a new batch.
  const example=batch.events[0],conflict={...example,message_id:'900',text:'Синтетика: версия A.'},fresh={...example,message_id:'901'};
  const prior={id:randomUUID(),events:[conflict]};assert.equal(invoke(file(prior),dir).exit,0);
  const conflictStore=Monitor.createStore(memory());
  conflictStore.save(settings,[{...conflict,text:'Синтетика: версия B.'},fresh]);
  const pending=conflictStore.prepareBatch(randomUUID()),mixed=invoke(file(pending),dir);
  assert.equal(mixed.exit,1);assert.equal(mixed.result.status,'partial');assert.equal(mixed.result.verified,1);assert.equal(mixed.result.counts.duplicate,1);
  const receipt=readReceipt(dir,pending);assert.deepEqual(receipt.results.map(x=>x.status),['conflict','verified']);
  assert.equal((await conflictStore.applyReceipt(receipt)).ok,false);assert.equal(conflictStore.snapshot().queued.length,2);
  assert.equal(invoke(file(pending),dir).result.counts.duplicate,2);
  assert.deepEqual(conflictStore.currentBatch(),pending);
  pass('partial import with a version conflict never confirms any item in the batch');

  const altered=JSON.parse(JSON.stringify(batch));altered.events[0].text+=' Изменено.';
  const alteredResult=invoke(file(altered),dir);assert.equal(alteredResult.exit,1);
  const otherStore=Monitor.createStore(memory());otherStore.save(settings,batch.events);otherStore.prepareBatch(batch.id);
  await assert.rejects(otherStore.applyReceipt(readReceipt(dir,altered)),/receipt_digest_mismatch/);
  pass('modified payload even with the same filename cannot acknowledge the original');
  const unowned=path.join(root,'unowned');fs.mkdirSync(unowned);fs.writeFileSync(path.join(unowned,'unrelated.txt'),'keep');
  assert.equal(invoke(fixture,unowned).result.code,'workspace_not_empty');
  assert.deepEqual(fs.readdirSync(unowned),['unrelated.txt']);
  fs.writeFileSync(path.join(dir,'import.lock'),'test');
  assert.equal(invoke(fixture,dir).result.code,'workspace_locked');fs.unlinkSync(path.join(dir,'import.lock'));
  pass('unowned workspace and concurrent import rejected without modifying data');
  const badBatch={id:randomUUID(),events:[{...example,author_name:'person'}]};
  assert.equal(invoke(file(badBatch),path.join(root,'never-created')).result.code,'invalid_batch');
  const wrong=path.join(root,'wrong-mvp');fs.mkdirSync(wrong);fs.writeFileSync(path.join(wrong,'config.example.json'),'{}');
  assert.equal(invoke(fixture,path.join(root,'never-created'),wrong).result.code,'mvp_version_mismatch');
  assert.equal(fs.existsSync(path.join(root,'never-created')),false);
  pass('invalid metadata and different MVP version rejected before a workspace opens');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,verified_initial:63,duplicates_on_retry:63,partial:1}));
}
main().catch(e=>{console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e?.code||'check_failed'}));process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
