/* Stage 8.2–8.3: loopback-only synthetic HTTP bridge. No Telegram or external services. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {randomUUID,randomBytes,timingSafeEqual}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const Outbox=require('../src/fixture-outbox.js');
const {importBatch,verifyMvp,openWorkspace,inspectWorkspace,MVP_COMMIT}=require('./import-fixture-batch.cjs');

const HOST='127.0.0.1',PORT=8765,ORIGIN='http://'+HOST+':'+PORT;
const MAX_BODY=4000000,MAX_BATCHES=600,READ_MS=10000;
const MARKER='stage8-workspace.json',LOCK='stage8.lock',IMPORT='import',RECEIPTS='receipts',TEMP=MARKER+'.tmp';
const RECEIPT_NAME=/^stage8-receipt-([0-9a-f-]{36})\.json$/;
const STATIC=new Map([
  ['/fixtures/monitor-auto.html','text/html; charset=utf-8'],
  ['/fixtures/monitor-auto.css','text/css; charset=utf-8'],
  ...['fixture-navigation','fixture-cycle','fixture-events','fixture-outbox','fixture-monitor','fixture-auto-transfer','fixture-auto-ui'].map(n=>['/src/'+n+'.js','text/javascript; charset=utf-8'])
]);
const exact=(o,keys)=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const uuid=Outbox.batchId;
class BridgeError extends Error {
  constructor(status,code){super(code);this.status=status;this.code=code;}
}
const fail=(status,code)=>{throw new BridgeError(status,code);};
const ownFile=p=>{const s=fs.lstatSync(p);if(!s.isFile()||s.nlink!==1)fail(503,'unsafe_workspace');return s;};
const exists=p=>{try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const within=(base,target)=>{const r=path.relative(base,target);return !r||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
const readOwn=(p,limit)=>{if(ownFile(p).size>limit)fail(503,'invalid_workspace');return fs.readFileSync(p);};
// Windows FlushFileBuffers needs a write-capable handle. r+ preserves the
// receipt bytes (no creation/truncation) and permits the same durable flush.
function syncFile(p){ownFile(p);const fd=fs.openSync(p,'r+');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function syncDir(p){if(process.platform==='win32')return;const fd=fs.openSync(p,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function atomicState(dir,state){
  const tmp=path.join(dir,TEMP),dst=path.join(dir,MARKER);
  const fd=fs.openSync(tmp,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(state),'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  if(exists(dst))ownFile(dst);
  fs.renameSync(tmp,dst);
  syncDir(dir);
}
function identity(p){ownFile(p);const s=fs.statSync(p,{bigint:true});return {dev:String(s.dev),ino:String(s.ino)};}
function validState(s,dir){
  if(!exact(s,['version','kind','workspace','workspace_id','mvp_commit','database','db_identity','batches'])||
    s.version!==1||s.kind!=='synthetic-stage8'||s.workspace!==dir||!uuid(s.workspace_id)||s.mvp_commit!==MVP_COMMIT||
    !['new','pending','ready'].includes(s.database)||
    (s.database==='ready'?!exact(s.db_identity,['dev','ino'])||!['dev','ino'].every(k=>typeof s.db_identity[k]==='string'&&/^\d+$/.test(s.db_identity[k])):s.db_identity!==null)||
    !Array.isArray(s.batches)||s.batches.length>MAX_BATCHES||
    !s.batches.every(b=>exact(b,['id','sha256'])&&uuid(b.id)&&hex(b.sha256))||
    new Set(s.batches.map(b=>b.id)).size!==s.batches.length||
    (s.database==='new'?s.batches.length!==0:s.batches.length===0))fail(503,'invalid_workspace');
  return s;
}
function safeMvp(mvp){try{verifyMvp(mvp);}catch{fail(503,'mvp_version_mismatch');}}
function loadState(marker,dir){try{return validState(strictJson(readOwn(marker,200000)),dir);}catch{fail(503,'invalid_workspace');}}
function openBridgeWorkspace(mvpDir,workspaceDir,{allowCreate=true}={}){
  const mvp=fs.realpathSync(mvpDir);
  safeMvp(mvp);
  const requested=path.resolve(workspaceDir),parent=fs.realpathSync(path.dirname(requested));
  const dir=path.join(parent,path.basename(requested));
  for(const root of [path.dirname(mvp),fs.realpathSync(path.resolve(__dirname,'../..'))])
    if(within(root,dir))fail(503,'workspace_inside_repo');
  if(!exists(dir)){if(!allowCreate)fail(503,'workspace_not_initialized');fs.mkdirSync(dir,{mode:0o700});}
  if(!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir)fail(503,'unsafe_workspace');
  const lock=path.join(dir,LOCK),marker=path.join(dir,MARKER),importDir=path.join(dir,IMPORT);
  try{fs.writeFileSync(lock,JSON.stringify({pid:process.pid,kind:'synthetic-stage8'}),{flag:'wx',mode:0o600});}
  catch{fail(503,'workspace_locked');}
  let state,closed=false;
  const close=()=>{if(!closed){closed=true;fs.unlinkSync(lock);}};
  function inspect(){
    if(closed)fail(503,'workspace_closed');
    if(!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir)fail(503,'unsafe_workspace');
    if(fs.readdirSync(dir).some(n=>![LOCK,MARKER,IMPORT,RECEIPTS].includes(n)))fail(503,'unexpected_workspace_file');
    const receipts=path.join(dir,RECEIPTS);
    if(exists(receipts)){
      if(!fs.lstatSync(receipts).isDirectory()||fs.realpathSync(receipts)!==receipts)fail(503,'unsafe_workspace');
      for(const name of fs.readdirSync(receipts)){const match=RECEIPT_NAME.exec(name);if(!match||!uuid(match[1]))fail(503,'unexpected_workspace_file');ownFile(path.join(receipts,name));}
    }
    ownFile(lock);
    const persisted=loadState(marker,dir);
    if(JSON.stringify(persisted)!==JSON.stringify(state))fail(503,'workspace_changed');
    if(!fs.lstatSync(importDir).isDirectory()||fs.realpathSync(importDir)!==importDir)fail(503,'unsafe_workspace');
    const db=path.join(importDir,'synthetic-stage7.sqlite'),present=exists(db);
    if((state.database==='new'&&present)||(state.database!=='new'&&!present))fail(503,'database_mismatch');
    // Check identity before even opening a previously initialized DB.
    if(present){
      const current=identity(db);
      if(state.database==='ready'&&JSON.stringify(current)!==JSON.stringify(state.db_identity))fail(503,'database_mismatch');
    }
    try{inspectWorkspace(importDir);}catch{fail(503,'invalid_import_workspace');}
    if(present){
      const sql=new DatabaseSync(db,{readOnly:true});
      try{if(sql.prepare('PRAGMA quick_check').get().quick_check!=='ok')fail(503,'database_mismatch');}
      finally{sql.close();}
    }
    safeMvp(mvp);
    return db;
  }
  function save(next){validState(next,dir);atomicState(dir,next);state=next;}
  async function accept({batch_id,sha256,events}){
    inspect();
    const prior=state.batches.find(b=>b.id===batch_id);
    if(prior&&prior.sha256!==sha256)fail(409,'batch_conflict');
    if(!prior){
      if(state.batches.length>=MAX_BATCHES)fail(409,'registry_limit');
      // Reserve before starting SQLite. If the first import dies without a
      // database, fail closed on restart rather than silently create another.
      save({...state,database:state.database==='new'?'pending':state.database,
        batches:[...state.batches,{id:batch_id,sha256}]});
    }
    let temp;
    try{
      temp=fs.mkdtempSync(path.join(os.tmpdir(),'bot-stage8-request-'));
      const batchFile=path.join(temp,'bot-batch-'+batch_id+'.json');
      fs.writeFileSync(batchFile,JSON.stringify(events),{flag:'wx',mode:0o600});
      const result=await importBatch(mvp,batchFile,importDir);
      const db=inspect();
      const receiptPath=path.join(importDir,'receipt-'+batch_id+'.json');
      const receipt=strictJson(readOwn(receiptPath,MAX_BODY));
      const all=Outbox.validateReceipt(receipt,{id:batch_id},events);
      if(receipt.sha256!==sha256||result.total!==events.length||
        result.verified!==receipt.results.filter(r=>r.status==='verified').length||
        result.status!==(all?'verified':'partial'))fail(503,'invalid_mvp_receipt');
      syncFile(receiptPath);syncDir(importDir);
      if(state.database!=='ready')save({...state,database:'ready',db_identity:identity(db)});
      return {version:1,workspace_id:state.workspace_id,status:all?'verified':'partial',receipt};
    }catch(e){if(e instanceof BridgeError)throw e;fail(503,'import_unconfirmed');}
    finally{if(temp)fs.rmSync(temp,{recursive:true,force:true});}
  }
  try{
    if(!exists(marker)){
      if(!allowCreate)fail(503,'workspace_not_initialized');
      if(fs.readdirSync(dir).some(n=>n!==LOCK))fail(503,'workspace_not_empty');
      const w=openWorkspace(importDir,mvp);w.close();
      save({version:1,kind:'synthetic-stage8',workspace:dir,workspace_id:randomUUID(),mvp_commit:MVP_COMMIT,
        database:'new',db_identity:null,batches:[]});
    }else state=loadState(marker,dir);
    inspect();
    return Object.freeze({id:state.workspace_id,dir,inspect,accept,close});
  }catch(e){close();throw e;}
}

// JSON.parse validates syntax; a second bounded-depth walk rejects repeated
// object member names (including escaped aliases) instead of last-key-wins.
function strictJson(bytes){
  let s,v;
  try{s=new TextDecoder('utf-8',{fatal:true}).decode(bytes);v=JSON.parse(s);}
  catch{fail(400,'invalid_json');}
  let i=0;
  const ws=()=>{while(i<s.length&&/[\t\n\r ]/.test(s[i]))i++;};
  function str(){const start=i++;while(i<s.length){const c=s[i++];if(c==='\\')i++;else if(c==='"')return JSON.parse(s.slice(start,i));}fail(400,'invalid_json');}
  function val(depth){
    if(depth>10)fail(400,'invalid_json');ws();
    if(s[i]==='{'){
      i++;ws();const keys=new Set();if(s[i]==='}'){i++;return;}
      while(true){ws();const k=str();if(keys.has(k))fail(400,'duplicate_json_key');keys.add(k);ws();i++;val(depth+1);ws();if(s[i++]==='}')return;}
    }else if(s[i]==='['){
      i++;ws();if(s[i]===']'){i++;return;}
      while(true){val(depth+1);ws();if(s[i++]===']')return;}
    }else if(s[i]==='"')str();
    else while(i<s.length&&!/[\t\n\r ,}\]]/.test(s[i]))i++;
  }
  val(0);return v;
}
async function validatedBatch(bytes,id){
  const body=strictJson(bytes);
  if(!exact(body,['version','workspace_id','batch_id','sha256','events'])||body.version!==1||!uuid(body.workspace_id)||!uuid(body.batch_id)||!hex(body.sha256))fail(400,'invalid_batch');
  if(body.workspace_id!==id)fail(409,'workspace_mismatch');
  let events;try{events=Outbox.validateEvents(body.events);}catch{fail(400,'invalid_batch');}
  if(await Outbox.digest(events)!==body.sha256)fail(400,'digest_mismatch');
  return {...body,events};
}
function header(req,name){
  const values=req.headersDistinct[name]||[];
  if(values.length>1)fail(400,'duplicate_header');
  return values[0];
}
function authorized(req,token){
  const auth=header(req,'authorization');
  if(typeof auth!=='string'||!/^Bearer [0-9a-f]{64}$/.test(auth)||!timingSafeEqual(Buffer.from(auth.slice(7),'hex'),token))fail(401,'unauthorized');
}
function readBody(req){
  const len=header(req,'content-length'),encoding=header(req,'content-encoding');
  if(encoding&&encoding!=='identity')fail(415,'unsupported_content_encoding');
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(header(req,'content-type')||''))fail(415,'unsupported_media_type');
  if(len!==undefined&&(!/^\d+$/.test(len)||Number(len)>MAX_BODY))fail(413,'body_too_large');
  return new Promise((resolve,reject)=>{
    let size=0,done=false;const chunks=[];
    const finish=(err,body)=>{if(done)return;done=true;clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('aborted',aborted);req.off('error',aborted);if(err){req.pause();reject(err);}else resolve(body);};
    const data=chunk=>{size+=chunk.length;if(size>MAX_BODY)finish(new BridgeError(413,'body_too_large'));else chunks.push(chunk);};
    const end=()=>finish(null,Buffer.concat(chunks,size));
    const aborted=()=>finish(new BridgeError(400,'request_aborted'));
    const timer=setTimeout(()=>finish(new BridgeError(408,'body_timeout')),READ_MS);
    req.on('data',data);req.once('end',end);req.once('aborted',aborted);req.once('error',aborted);
  });
}
function send(res,status,obj){
  if(res.destroyed||res.writableEnded)return;
  const body=JSON.stringify(obj);
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(body),
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
    'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",'Connection':'close'});
  res.end(body);
}
// Offline mode uses the same exclusive workspace lock, UUID/hash registry and
// actual SQLite verification. It cannot run against a live bridge or initialize
// a different, empty workspace.
async function offlineImport(mvpDir,workspaceDir,batchFile){
  const match=/^bot-batch-([0-9a-f-]{36})(?: \([1-9][0-9]*\))?\.json$/.exec(path.basename(batchFile));
  if(!match||!uuid(match[1]))fail(400,'invalid_batch_filename');
  if(ownFile(batchFile).size>MAX_BODY)fail(413,'body_too_large');
  let events;
  try{events=Outbox.validateEvents(strictJson(fs.readFileSync(batchFile)));}catch{fail(400,'invalid_batch');}
  const sha256=await Outbox.digest(events);
  const workspace=openBridgeWorkspace(mvpDir,workspaceDir,{allowCreate:false});
  try{
    const answer=await workspace.accept({batch_id:match[1],sha256,events});
    const dir=path.join(workspace.dir,RECEIPTS);
    if(!exists(dir))fs.mkdirSync(dir,{mode:0o700});
    const name='stage8-receipt-'+match[1]+'.json',out=path.join(dir,name),tmp=out+'.tmp';
    const fd=fs.openSync(tmp,'wx',0o600);
    try{fs.writeFileSync(fd,JSON.stringify(answer,null,2),'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    if(exists(out))ownFile(out);
    fs.renameSync(tmp,out);syncDir(dir);syncDir(workspace.dir);
    return {status:answer.status,verified:answer.receipt.results.filter(r=>r.status==='verified').length,
      total:events.length,file:RECEIPTS+'/'+name,workspace_id:workspace.id};
  }finally{workspace.close();}
}
function sendStatic(res,url){
  const type=STATIC.get(url);
  const file=path.join(__dirname,'..',url.slice(1));
  const body=readOwn(file,1000000);
  res.writeHead(200,{'Content-Type':type,'Content-Length':body.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",'Connection':'close'});
  res.end(body);
}
async function startBridge(mvpDir,workspaceDir){
  const workspace=openBridgeWorkspace(mvpDir,workspaceDir);
  const token=randomBytes(32);
  let busy=false,draining=false,closing=null;
  const pending=new Set();
  const checkLocal=req=>{
    if(req.socket.remoteAddress!==HOST||header(req,'host')!==HOST+':'+PORT)fail(403,'forbidden_host');
    const origin=header(req,'origin');
    if((origin!==undefined&&origin!==ORIGIN)||(req.method==='POST'&&origin!==ORIGIN))fail(403,'forbidden_origin');
  };
  const handler=async(req,res)=>{
    let reserved=false;
    try{
      checkLocal(req);
      if(STATIC.has(req.url)){
        if(req.method!=='GET')fail(405,'method_not_allowed');
        if(header(req,'transfer-encoding')||(header(req,'content-length')||'0')!=='0')fail(400,'unexpected_body');
        if(draining)fail(503,'shutting_down');sendStatic(res,req.url);return;
      }
      if(req.url!=='/api/v1/health'&&req.url!=='/api/v1/batches')fail(404,'not_found');
      const health=req.url==='/api/v1/health';
      if(req.method!==(health?'GET':'POST'))fail(405,'method_not_allowed');
      authorized(req,token);
      if(draining)fail(503,'shutting_down');
      if(health){
        if(header(req,'transfer-encoding')||(header(req,'content-length')||'0')!=='0')fail(400,'unexpected_body');
        if(busy)fail(503,'busy');
        workspace.inspect();
        send(res,200,{version:1,mode:'fixture',workspace_id:workspace.id,mvp_commit:MVP_COMMIT,status:'ready'});
        return;
      }
      if(busy)fail(429,'busy');
      busy=true;reserved=true;
      const body=await validatedBatch(await readBody(req),workspace.id);
      const answer=await workspace.accept(body);
      send(res,answer.status==='verified'?200:422,answer);
    }catch(e){send(res,e instanceof BridgeError?e.status:503,{version:1,code:e instanceof BridgeError?e.code:'bridge_unavailable'});}
    finally{if(reserved)busy=false;}
  };
  const server=http.createServer({headersTimeout:10000,requestTimeout:15000,connectionsCheckingInterval:1000,maxHeaderSize:8192},(req,res)=>{
    // Aborted sockets must not crash the process or turn an unknown import into an ACK.
    req.on('error',()=>{});res.on('error',()=>{});
    const task=handler(req,res);pending.add(task);
    task.then(()=>pending.delete(task),()=>{pending.delete(task);res.destroy();});
  });
  // Do not allow CONNECT, upgrade or 100-continue to bypass the handler.
  server.on('connect',(_req,socket)=>socket.destroy());server.on('upgrade',(_req,socket)=>socket.destroy());
  const rejectExpectation=(req,res)=>{try{checkLocal(req);send(res,417,{version:1,code:'expectation_failed'});}catch(e){send(res,e.status||503,{version:1,code:e.code||'bridge_unavailable'});}};
  server.on('checkContinue',rejectExpectation);
  server.on('checkExpectation',rejectExpectation);
  server.on('clientError',(_err,socket)=>socket.destroy());
  server.maxConnections=32;
  try{await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(PORT,HOST,resolve);});}
  catch(e){workspace.close();fail(503,e.code==='EADDRINUSE'?'port_in_use':'listen_failed');}
  const close=()=>closing??=(async()=>{
    draining=true;
    await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
    await Promise.allSettled([...pending]);workspace.close();
  })();
  return Object.freeze({token:token.toString('hex'),workspace_id:workspace.id,close});
}
if(require.main===module){
  if(process.argv[2]==='import'&&process.argv.length===6)offlineImport(...process.argv.slice(3)).then(r=>{console.log(JSON.stringify(r));if(r.status!=='verified')process.exitCode=1;}).catch(e=>{console.error(JSON.stringify({status:'error',code:e instanceof BridgeError?e.code:'bridge_unavailable'}));process.exitCode=1;});
  else if(process.argv[2]==='import'||process.argv.length!==4){console.error('Usage: node bot/tools/fixture-bridge.cjs <mvp-dir> <new-or-owned-stage8-dir> | import <mvp-dir> <owned-stage8-dir> <bot-batch-UUID.json>');process.exitCode=2;}
  else startBridge(...process.argv.slice(2)).then(bridge=>{
    // The only intentional token output: local startup console, never an HTTP
    // response or persisted file. Do not redirect/share this console.
    console.log('Local synthetic bridge: '+ORIGIN+'/fixtures/monitor-auto.html'+'\nWorkspace: '+bridge.workspace_id+'\nLocal session token (keep private): '+bridge.token);
    let stopping=false;
    const stop=()=>{if(stopping)return;stopping=true;bridge.close().catch(()=>{console.error('bridge_shutdown_failed');process.exitCode=1;});};
    process.on('SIGINT',stop);process.on('SIGTERM',stop);
  }).catch(e=>{console.error(JSON.stringify({status:'error',code:e instanceof BridgeError?e.code:'bridge_unavailable'}));process.exitCode=1;});
}
module.exports={startBridge,offlineImport,ORIGIN,PORT,MAX_BODY,MAX_BATCHES};
