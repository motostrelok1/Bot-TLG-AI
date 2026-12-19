/* Real loopback HTTP + SQLite + synthetic DOM UI wiring (not Chrome). */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const {startBridge,offlineImport,ORIGIN}=require('./fixture-bridge.cjs');
const Monitor=require('../src/fixture-monitor.js'),Outbox=require('../src/fixture-outbox.js');
const {bootPanel,setupUI,memory,until}=require('../tests/helpers/auto-panel-dom.cjs');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-fixture-auto.cjs <mvp-dir>');process.exit(2);}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage83-check-')),dir=path.join(root,'workspace'),mvp=path.resolve(process.argv[2]);
const checks=[];let bridge,ui;
const pass=name=>checks.push(name);
const storage=memory(),posts=[];let requests=0;
const fetchLocal=async(url,opts)=>{requests++;if(opts.method==='POST')posts.push(JSON.parse(opts.body));return fetch(url,{...opts,headers:{...opts.headers,...(opts.method==='POST'?{Origin:ORIGIN}:{})}});};
function stats(){
  const db=new DatabaseSync(path.join(dir,'import','synthetic-stage7.sqlite'),{readOnly:true});
  try{return {messages:db.prepare('select source_id,message_id,published_at,received_at,text,author_id,author_name,username,message_url from messages').all().map(x=>({...x})),jobs:db.prepare("select count(*) n from jobs where kind='filter'").get().n,orphans:db.prepare("select count(*) n from jobs j left join messages m on j.message_id=m.id where m.id is null").get().n};}finally{db.close();}
}
const normalized=rows=>rows.slice().sort((a,b)=>Outbox.key(a).localeCompare(Outbox.key(b)));
async function connect(b){ui.token.value=b.token;await ui.connect.click();assert.equal(ui.token.value,'');assert.equal(ui['send-start'].disabled,false);}
async function main(){
  bridge=await startBridge(mvp,dir);const workspace=bridge.workspace_id;
  const response=await fetch(ORIGIN+'/fixtures/monitor-auto.html');assert.equal(response.status,200);
  assert.match(response.headers.get('content-security-policy'),/script-src 'self'/);assert.match(response.headers.get('content-security-policy'),/connect-src 'self'/);assert.equal(response.headers.get('access-control-allow-origin'),null);
  const html=await response.text();assert.ok(html.includes('bot-monitor-auto-v1'));assert.ok(!html.includes(bridge.token));assert.ok(!/<script>/.test(html));assert.ok(!/style=/.test(html));
  const assets=[...html.matchAll(/(?:src|href)="(\/(?:src|fixtures)\/[^"]+)"/g)].map(x=>x[1]);assert.equal(assets.length,8);
  for(const asset of assets){const r=await fetch(ORIGIN+asset);assert.equal(r.status,200);assert.ok((await r.text()).length>0);}
  for(const route of ['/fixtures/monitor.html','/tools/fixture-bridge.cjs','/stage8-workspace.json','/import/synthetic-stage7.sqlite','/src/fixture-auto-ui.js?unexpected=1'])assert.equal((await fetch(ORIGIN+route)).status,404);
  assert.equal((await fetch(ORIGIN+'/fixtures/monitor-auto.html',{headers:{Origin:'https://example.test'}})).status,403);
  pass('exact HTML/CSS/JS allowlist, CSP and blocked old file/secret/path/cross-origin routes');
  ui=bootPanel(storage,{fetchImpl:fetchLocal});setupUI(ui,{ids:Monitor.IDS,cycles:3,scenario:'stream',interval:0.1});
  assert.equal(requests,0);assert.equal(ui['send-start'].disabled,true);
  await connect(bridge);assert.equal(requests,1);
  ui['send-interval'].value='1';ui['send-start'].click();const run=ui.start.click();await run;
  await until(()=>ui['outbox-confirmed'].textContent===12,15000);ui['send-stop'].click();
  assert.equal(ui['outbox-pending'].textContent,0);assert.equal(ui['outbox-batch'].textContent,0);assert.equal(ui.cycles.textContent,'3 / 3');assert.equal(ui.steps.textContent,9);
  const snapshot=Monitor.createStore(storage,{auto:true}).snapshot(),s=stats();
  assert.equal(s.jobs,12);assert.equal(s.orphans,0);assert.deepEqual(normalized(s.messages),normalized(snapshot.saved));
  assert.ok(posts.length>0);assert.ok(!storage.getItem(Monitor.AUTO_KEY).includes(bridge.token));assert.equal(ui.downloads.length,0);
  pass('3 channels × 3 cycles via UI wiring, 12 exact SQLite rows/jobs, 12 confirmed, queue 0, no manual JSON');
  const oldToken=bridge.token;ui.window.listeners.pagehide();await bridge.close();bridge=await startBridge(mvp,dir);
  ui=bootPanel(storage,{fetchImpl:fetchLocal});assert.equal(ui['outbox-confirmed'].textContent,12);assert.equal(ui['send-start'].disabled,true);
  assert.equal(bridge.workspace_id,workspace);assert.notEqual(bridge.token,oldToken);
  const before=posts.length;await connect(bridge);setupUI(ui,{ids:Monitor.IDS,cycles:3,scenario:'stream',interval:0.1});
  await ui.start.click();assert.equal(ui.new_count.textContent,0);assert.equal(ui['outbox-pending'].textContent,0);assert.equal(posts.length,before);
  pass('restored stopped, token rotates, repeated synthetic scan creates no outgoing events or DB duplicates');
  setupUI(ui,{ids:[Monitor.IDS[0]],cycles:1,scenario:'normal'});await ui.start.click();assert.equal(ui['outbox-pending'].textContent,2);
  ui['export-batch'].click();const dl=ui.downloads.at(-1),batch=Monitor.createStore(storage,{auto:true}).currentBatch();assert.equal(dl.name,'bot-batch-'+batch.id+'.json');
  const file=path.join(root,dl.name);fs.writeFileSync(file,await dl.blob.text());await assert.rejects(offlineImport(mvp,dir,file),/workspace_locked/);
  await bridge.close();bridge=null;
  const result=await offlineImport(mvp,dir,file);assert.equal(result.status,'verified');assert.equal(result.verified,2);assert.equal(result.workspace_id,workspace);
  const receipt=JSON.parse(fs.readFileSync(path.join(dir,result.file),'utf8'));
  const cli=spawnSync(process.execPath,[path.join(__dirname,'fixture-bridge.cjs'),'import',mvp,dir,file],{encoding:'utf8',timeout:60000});assert.equal(cli.status,0);const result2=JSON.parse(cli.stdout);assert.equal(result2.file,result.file);assert.equal(stats().jobs,14);
  const upload=async value=>{const raw=JSON.stringify(value);ui['receipt-file'].files=[{size:Buffer.byteLength(raw),arrayBuffer:async()=>Buffer.from(raw)}];await ui['receipt-file'].listeners.change();};
  await upload(receipt.receipt);assert.equal(ui['outbox-pending'].textContent,2);
  await upload({...receipt,workspace_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});assert.equal(ui['outbox-pending'].textContent,2);
  await upload(receipt);assert.equal(ui['outbox-pending'].textContent,0);assert.equal(ui['outbox-confirmed'].textContent,14);assert.equal(ui['outbox-batch'].textContent,0);
  pass('manual fallback uses same exclusive lock/registry, rechecks repeat, rejects bare/wrong-workspace receipt, accepts wrapped verified');
  ui.window.listeners.pagehide();bridge=await startBridge(mvp,dir);
  assert.equal(bridge.workspace_id,workspace);assert.equal(stats().messages.length,14);
  assert.equal((await fetch(ORIGIN+'/receipts/'+path.basename(result.file))).status,404);
  pass('restart recognizes own receipt directory but never serves offline receipts');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,automatic:12,manual:2,total_jobs:14}));
}
main().catch(e=>{console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e.code||'check_failed'}));process.exitCode=1;})
.finally(async()=>{if(ui)ui.window.listeners.pagehide();if(bridge)await bridge.close();fs.rmSync(root,{recursive:true,force:true});});
