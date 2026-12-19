/* Stage 7 offline import: only the pinned MVP stage 1, isolated synthetic workspace. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto'),{execFile}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const Outbox=require('../src/fixture-outbox.js');
const Events=require('../src/fixture-events.js');
const hashes={
  'config.example.json':'d98530aebccebda2f831284cfe4e01b842c4ad7ef9a660e8a46afafa045b0df2',
  'src/config/config.ts':'1c722023d006d22d06c246a91487247b129e9cd86204308d928a007b1f120779',
  'src/main.ts':'68a06122da5f216a19379975c1cd675c52fefb74e3f6e3033f852470c32940d1',
  'src/sources/event.ts':'fe1c762a7792b3df8d1a86cd09a381d44bb6ef804e5a9d3fa889597713dd4004',
  'src/sources/fixture.ts':'cc46961514d87bedf2a5a010cc8576772abb76d74d07b31681459a0abd773299',
  'src/sources/telegram-test.ts':'17a69f9271475f141e06c301b6e645203f3f36a514a5e1f1298d433f7282236d',
  'src/storage/store.ts':'e0a89933384431ae34b1b7d2043957fdf360755e6195bb4381170a3dec118776'
};
const MVP_COMMIT='1884f8283e7de7e30507e4eae9263c006de3e4b0';
const fail=code=>{throw Error(code);};
const json=(p,v)=>fs.writeFileSync(p,JSON.stringify(v,null,2),{encoding:'utf8',flag:'wx',mode:0o600});
const regular=p=>{const s=fs.lstatSync(p);if(!s.isFile()||s.nlink!==1)fail('unsafe_file');return s;};
const receiptPattern=/^receipt-[0-9a-f-]{36}\.json$/;
function verifyMvp(mvp){
  for(const [relative,expected] of Object.entries(hashes)){
    const p=path.join(mvp,relative),content=fs.readFileSync(p,'utf8').replace(/\r\n/g,'\n');
    if(createHash('sha256').update(content).digest('hex')!==expected)fail('mvp_version_mismatch');
  }
}
function openWorkspace(dir,mvp){
  const parent=fs.realpathSync(path.dirname(dir));
  const real=path.join(parent,path.basename(dir));
  for(const root of [path.dirname(mvp),fs.realpathSync(path.resolve(__dirname,'../..'))]){
    const rel=path.relative(root,real);
    if(!rel||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel)))fail('workspace_inside_repo');
  }
  if(!fs.existsSync(real))fs.mkdirSync(real,{mode:0o700});
  if(!fs.lstatSync(real).isDirectory()||fs.realpathSync(real)!==real)fail('unsafe_workspace');
  const marker=path.join(real,'stage7-workspace.json');
  if(!fs.existsSync(marker)){
    if(fs.readdirSync(real).length)fail('workspace_not_empty');
    json(marker,{version:1,kind:'synthetic-stage7',mvp_commit:MVP_COMMIT,workspace:real});
  }
  regular(marker);
  const m=JSON.parse(fs.readFileSync(marker,'utf8'));
  if(m.version!==1||m.kind!=='synthetic-stage7'||m.mvp_commit!==MVP_COMMIT||m.workspace!==real)fail('invalid_workspace');
  const lock=path.join(real,'import.lock');
  // Exclusive for cooperative invocations. Crash leaves a lock: manual inspection required.
  try{fs.writeFileSync(lock,'synthetic import in progress\n',{flag:'wx',mode:0o600});}catch{fail('workspace_locked');}
  try{
    const dbPath=inspectWorkspace(real,{allowLock:true});
    return {dir:real,dbPath,close:()=>fs.unlinkSync(lock)};
  }catch(e){fs.unlinkSync(lock);throw e;}
}
// Shared read-only validation for stage 8. Opening the stage 7 workspace
// remains the only way to acquire an import lock or create its marker.
function inspectWorkspace(real,{allowLock=false}={}){
  if(!fs.lstatSync(real).isDirectory()||fs.realpathSync(real)!==real)fail('unsafe_workspace');
  const marker=path.join(real,'stage7-workspace.json');
  regular(marker);
  const m=JSON.parse(fs.readFileSync(marker,'utf8'));
  if(m.version!==1||m.kind!=='synthetic-stage7'||m.mvp_commit!==MVP_COMMIT||m.workspace!==real)fail('invalid_workspace');
  for(const name of fs.readdirSync(real)){
    if(name==='import.lock'&&!allowLock)fail('workspace_locked');
    if(!['stage7-workspace.json','import.lock','synthetic-stage7.sqlite','synthetic-stage7.sqlite-wal','synthetic-stage7.sqlite-shm'].includes(name)&&!receiptPattern.test(name))fail('unexpected_workspace_file');
    regular(path.join(real,name));
  }
  const dbPath=path.join(real,'synthetic-stage7.sqlite');
  if(fs.existsSync(dbPath)){
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try{
      if(db.prepare('PRAGMA user_version').get().user_version!==1||
        db.prepare('SELECT id,kind,chat_id FROM sources').all().some(r=>!Events.IDS.includes(r.id)||r.kind!=='fixture'||r.chat_id!==null))fail('unexpected_database');
    }finally{db.close();}
  }else if(fs.readdirSync(real).some(n=>n.startsWith('synthetic-stage7.sqlite-')||receiptPattern.test(n)))fail('unexpected_database');
  return dbPath;
}

function verifyRows(dbPath,events,ingestCounts){
  const rejected=['blocked_permission','paused','invalid','ignored'].some(k=>ingestCounts[k]!==0);
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try{
    const query=db.prepare('SELECT id,source_id,message_id,published_at,received_at,text,author_id,author_name,username,message_url FROM messages WHERE source_id=? AND message_id=?');
    const jobs=db.prepare("SELECT status FROM jobs WHERE message_id=? AND kind='filter'");
    return events.map(event=>{
      const row=query.get(event.source_id,event.message_id);
      let status;
      if(rejected)status='unconfirmed'; // aggregate rejects cannot be attributed to an individual event
      else if(!row)status='missing';
      else if(Object.keys(event).some(k=>event[k]!==row[k]))status='conflict';
      else{
        const task=jobs.all(row.id);
        status=task.length!==1?'job_missing':task[0].status==='blocked_permission'||task[0].status==='paused'?'job_blocked':'verified';
      }
      return {source_id:event.source_id,message_id:event.message_id,status};
    });
  }finally{db.close();}
}
async function importBatch(mvpDir,filename,workspaceDir){
  const mvp=fs.realpathSync(mvpDir);
  verifyMvp(mvp);
  const name=path.basename(filename),match=/^bot-batch-([0-9a-f-]{36})(?: \([1-9][0-9]*\))?\.json$/.exec(name);
  if(!match||!Outbox.batchId(match[1]))fail('invalid_batch_filename');
  if(regular(filename).size>4000000)fail('batch_too_large');
  const events=Outbox.validateEvents(JSON.parse(fs.readFileSync(filename,'utf8')));
  const sha256=await Outbox.digest(events);
  const workspace=openWorkspace(path.resolve(workspaceDir),mvp);
  let temp=null;
  try{
    const receiptPath=path.join(workspace.dir,'receipt-'+match[1]+'.json');
    if(fs.existsSync(receiptPath)){regular(receiptPath);fs.unlinkSync(receiptPath);}
    temp=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage7-import-'));
    const config=JSON.parse(fs.readFileSync(path.join(mvp,'config.example.json'),'utf8'));
    config.mode='fixture';config.ai.mode='mock';config.ai.monthly_limit_rub=0;config.telegram.mode='mock';config.settings.paused=false;
    // Only the three artificial source IDs; retain previous jobs between batches.
    config.sources=Events.IDS.map(id=>({id,kind:'fixture',enabled:true,permission_status:'allowed',permission_reference:null,chat_id:null,synthetic_only:true}));
    const cp=path.join(temp,'config.json'),fp=path.join(temp,'events.json');
    json(cp,config);json(fp,events);
    const env=Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
    // Async child preserves the existing CLI contract while allowing the local
    // bridge to reject concurrent HTTP requests during the real import.
    const stdout=await new Promise((resolve,reject)=>{
      execFile(process.execPath,[path.join(mvp,'src/main.ts'),'--config',cp,'--fixture',fp,'--db',workspace.dbPath],
        {cwd:temp,env,encoding:'utf8',timeout:30000,killSignal:'SIGKILL',maxBuffer:1000000,windowsHide:true},
        (error,out)=>error?reject(Error('mvp_import_unconfirmed')):resolve(out));
    });
    const result=JSON.parse(stdout.trim()),counts=result.counts;
    const fields=['inserted','duplicate','blocked_permission','paused','invalid','ignored'];
    if(result.mode!=='fixture'||!counts||!fields.every(k=>Number.isSafeInteger(counts[k])&&counts[k]>=0)||
      fields.reduce((total,k)=>total+counts[k],0)!==events.length)fail('invalid_mvp_result');
    const results=verifyRows(workspace.dbPath,events,counts);
    const receipt={version:1,batch_id:match[1],sha256,results};
    json(receiptPath,receipt); // exclusive creation; never overwrite a foreign file
    const verified=results.filter(r=>r.status==='verified').length;
    return {status:verified===events.length?'verified':'partial',verified,total:events.length,counts,receipt:path.basename(receiptPath)};
  }finally{
    if(temp)fs.rmSync(temp,{recursive:true,force:true});
    workspace.close();
  }
}
if(require.main===module){
  if(process.argv.length!==5){console.error('Usage: node bot/tools/import-fixture-batch.cjs <mvp-dir> <bot-batch-UUID.json> <new-or-owned-test-dir>');process.exitCode=2;}
  else importBatch(...process.argv.slice(2)).then(result=>{
    console.log(JSON.stringify(result));
    if(result.status!=='verified')process.exitCode=1;
  }).catch(e=>{
    const codes=['mvp_version_mismatch','invalid_batch_filename','batch_too_large','invalid_batch','workspace_inside_repo','unsafe_workspace','workspace_not_empty','invalid_workspace','workspace_locked','unexpected_workspace_file','unsafe_file','unexpected_database','mvp_import_unconfirmed','invalid_mvp_result'];
    console.error(JSON.stringify({status:'error',code:codes.includes(e.message)?e.message:'import_failed'}));
    process.exitCode=1;
  });
}
module.exports={importBatch,verifyMvp,openWorkspace,inspectWorkspace,MVP_COMMIT};
