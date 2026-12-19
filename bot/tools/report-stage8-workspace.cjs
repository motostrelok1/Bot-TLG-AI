/* Stage 8.6 manual acceptance: aggregate read-only report of a STOPPED synthetic workspace. */
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {inspectWorkspace,MVP_COMMIT}=require('./import-fixture-batch.cjs');
const Outbox=require('../src/fixture-outbox.js'),Events=require('../src/fixture-events.js');
const fail=code=>{throw Error(code);};
function exists(p){try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function regular(p){const s=fs.lstatSync(p);if(!s.isFile()||s.nlink!==1)fail('unsafe_file');return s;}
function directory(p){if(!fs.lstatSync(p).isDirectory()||fs.realpathSync(p)!==p)fail('unsafe_workspace');}
function report(dir,expected){
  const requested=path.resolve(dir),real=path.join(fs.realpathSync(path.dirname(requested)),path.basename(requested));directory(real);
  const rel=path.relative(path.resolve(__dirname,'../..'),real);
  if(!rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)))fail('workspace_inside_repo');
  const top=fs.readdirSync(real);
  if(top.includes('stage8.lock'))fail('workspace_locked');
  if(top.some(n=>!['stage8-workspace.json','import','receipts'].includes(n)))fail('unexpected_workspace_file');
  const marker=path.join(real,'stage8-workspace.json');
  if(regular(marker).size>200000)fail('invalid_workspace');
  const bytes=fs.readFileSync(marker);let m;
  try{m=JSON.parse(bytes.toString('utf8'));}catch{fail('invalid_workspace');}
  if(!m||m.version!==1||m.kind!=='synthetic-stage8'||m.workspace!==real||m.mvp_commit!==MVP_COMMIT||!Outbox.batchId(m.workspace_id)||m.database!=='ready'||!Array.isArray(m.batches)||!m.batches.length||m.batches.length>600||
    !m.batches.every(b=>b&&Outbox.batchId(b.id)&&/^[0-9a-f]{64}$/.test(b.sha256))||new Set(m.batches.map(b=>b.id)).size!==m.batches.length)fail('invalid_workspace');
  const imp=path.join(real,'import'),dbPath=path.join(imp,'synthetic-stage7.sqlite');
  directory(imp);if(exists(path.join(imp,'import.lock')))fail('workspace_locked');regular(dbPath);
  const ident=fs.statSync(dbPath,{bigint:true});
  if(m.db_identity?.dev!==String(ident.dev)||m.db_identity?.ino!==String(ident.ino))fail('database_mismatch');
  if(inspectWorkspace(imp)!==dbPath)fail('database_mismatch');
  if(exists(path.join(real,'stage8.lock'))||exists(path.join(imp,'import.lock')))fail('workspace_locked');
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try{
    const count=(sql,...args)=>db.prepare(sql).get(...args).n;
    const integrity=db.prepare('PRAGMA quick_check').get().quick_check==='ok';
    const totals={
      messages:count('SELECT count(*) n FROM messages'),
      unique_pairs:count('SELECT count(*) n FROM (SELECT source_id,message_id FROM messages GROUP BY source_id,message_id)'),
      filter_jobs:count("SELECT count(*) n FROM jobs WHERE kind='filter'"),
      missing_or_multiple_jobs:count("SELECT count(*) n FROM messages m WHERE (SELECT count(*) FROM jobs j WHERE j.message_id=m.id AND j.kind='filter')<>1"),
      orphan_jobs:count('SELECT count(*) n FROM jobs j LEFT JOIN messages m ON m.id=j.message_id WHERE m.id IS NULL'),
      blocked_jobs:count("SELECT count(*) n FROM jobs WHERE status IN ('paused','blocked_permission')"),
      other_sources:count('SELECT count(*) n FROM messages WHERE source_id NOT IN (?,?,?)',...Events.IDS)
    };
    if(exists(path.join(real,'stage8.lock'))||exists(path.join(imp,'import.lock'))||!fs.readFileSync(marker).equals(bytes))fail('workspace_changed');
    const ok=integrity&&totals.messages===expected&&totals.unique_pairs===expected&&totals.filter_jobs===expected&&
      !totals.missing_or_multiple_jobs&&!totals.orphan_jobs&&!totals.blocked_jobs&&!totals.other_sources;
    return {status:ok?'PASS':'FAIL',expected,...totals,integrity:integrity?'ok':'failed',registered_batches:m.batches.length};
  }finally{db.close();}
}
if(require.main===module){
  if(process.argv.length!==4||!/^\d+$/.test(process.argv[3])||Number(process.argv[3])<1||Number(process.argv[3])>600){
    console.error('Usage: node bot/tools/report-stage8-workspace.cjs <stopped-stage8-dir> <expected-messages:1..600>');process.exitCode=2;
  }else try{
    const r=report(process.argv[2],Number(process.argv[3]));console.log(JSON.stringify(r));if(r.status!=='PASS')process.exitCode=1;
  }catch(e){console.error(JSON.stringify({status:'error',code:['workspace_locked','workspace_changed','invalid_workspace','unsafe_workspace','unsafe_file','workspace_inside_repo','unexpected_workspace_file','database_mismatch'].includes(e.message)?e.message:'report_failed'}));process.exitCode=1;}
}
module.exports={report};
