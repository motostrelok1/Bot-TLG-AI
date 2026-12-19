/* One-command automatic acceptance regression. No browser, external services or production DB. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {verifyMvp,MVP_COMMIT}=require('./import-fixture-batch.cjs');
if(process.argv.length!==3){console.error('Usage: node bot/tools/check-stage8.cjs <pinned-mvp-dir>');process.exit(2);}
const mvp=path.resolve(process.argv[2]),root=path.resolve(__dirname,'..'),suites=[];
const started=performance.now();
const env=Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','HOME','USERPROFILE'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
function execute(name,args,cwd){
  const start=performance.now();
  const res=spawnSync(process.execPath,args,{cwd,env,encoding:'utf8',timeout:180000,maxBuffer:4000000,windowsHide:true});
  if(res.error||res.status!==0)throw Error(name+'_failed');
  return {stdout:res.stdout.trim(),elapsed_ms:Math.round(performance.now()-start)};
}
function unit(name,files,cwd,minimum){
  const {stdout,elapsed_ms}=execute(name,['--test','--test-reporter=tap',...files],cwd);
  const get=k=>Number(stdout.match(new RegExp('^# '+k+' (\\d+)$','m'))?.[1]);
  const tests=get('tests'),pass=get('pass'),fail=get('fail'),skipped=get('skipped'),cancelled=get('cancelled'),todo=get('todo');
  assert.ok(tests>=minimum&&pass===tests&&fail===0&&skipped===0&&cancelled===0&&todo===0,name+'_incomplete');
  suites.push({name,tests,pass,fail,elapsed_ms});
}
function integration(script,expected){
  const {stdout,elapsed_ms}=execute(script,[path.join(__dirname,script+'.cjs'),mvp],root);
  const result=JSON.parse(stdout);
  assert.equal(result.status,'PASS',script+'_not_pass');assert.equal(result.checks,expected,script+'_incomplete');
  suites.push({name:script,elapsed_ms,...result});
}
try{
  verifyMvp(mvp);
  const files=fs.readdirSync(path.join(root,'tests')).filter(n=>n.endsWith('.test.cjs')).sort().map(n=>path.join(root,'tests',n));
  unit('bot',files,root,155);
  unit('pinned-mvp',[path.join(mvp,'tests','stage1.test.ts')],mvp,15);
  integration('check-mvp-contract',7);
  integration('check-fixture-transfer',8);
  integration('check-fixture-bridge',12);
  integration('check-fixture-auto',5);
  integration('check-fixture-recovery',6);
  integration('check-fixture-acceptance',7);
  console.log(JSON.stringify({status:'PASS',node:process.version,platform:process.platform,mvp_commit:MVP_COMMIT,
    elapsed_ms:Math.round(performance.now()-started),suites,manual_browser:'not_tested'}));
}catch(e){
  console.error(JSON.stringify({status:'FAIL',passed:suites.map(s=>s.name),code:/^[a-zA-Z0-9_-]+$/.test(e.message)?e.message:'acceptance_failed'}));
  process.exitCode=1;
}
