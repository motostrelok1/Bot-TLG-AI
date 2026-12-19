// Minimal synthetic DOM for wiring checks; NOT a real browser or Web Locks implementation.
'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {randomUUID}=require('node:crypto');
const Monitor=require('../../src/fixture-monitor.js'),Transfer=require('../../src/fixture-auto-transfer.js');
const [A,B]=Monitor.IDS;
function bootPanel(storage,{fetchImpl,lock=true,locksSupported=true,origin='http://127.0.0.1:8765'}={}) {
  const document={location:{protocol:'http:',origin,pathname:'/fixtures/monitor-auto.html'},defaultView:{getComputedStyle:()=>({display:'block',visibility:'visible'})},visibilityState:'visible',listeners:{},addEventListener(k,fn){this.listeners[k]=fn;}};
  function make(tag='div'){
    const el={ownerDocument:document,isConnected:true,tagName:tag.toUpperCase(),attrs:{},children:[],listeners:{},dataset:{},textContent:'',value:'',checked:false,disabled:false,scrollHeight:0,scrollTop:0,
      setAttribute(k,v){this.attrs[k]=String(v);},getAttribute(k){return this.attrs[k]??null;},
      append(...kids){this.children.push(...kids);},replaceChildren(...kids){this.children=kids;},
      querySelectorAll(selector){const attr=/^\[(.+)\]$/.exec(selector)?.[1],out=[];function visit(node){for(const c of node.children){if(attr?Object.hasOwn(c.attrs,attr):c.tagName===selector.toUpperCase())out.push(c);visit(c);}}visit(this);return out;},
      closest:()=>null,getClientRects:()=>[{width:10,height:10}],
      addEventListener(k,fn){this.listeners[k]=fn;},click(){return this.listeners.click?.({isTrusted:false});}};
    const classes=new Set();el.classList={toggle(k,v){if(v)classes.add(k);else classes.delete(k);},contains:k=>classes.has(k)};
    return el;
  }
  const nodes={};
  for(const id of ['allow','fixture','rows','header','panel','scenario','maxCycles','intervalMs','cycleDelayMs','timeoutMs','loadMs','status','storage-status','start','pause','resume','stop','clear','log','cycles','steps','clicks','new_count','already_saved','saved_count','edited_count','missing_count','events','elapsed_ms','step_avg_ms','step_max_ms','network-status','outbox-pending','outbox-confirmed','outbox-batch','export-batch','receipt-file','transfer-status','workspace','token','send-interval','connect','send-start','send-pause','send-resume','send-stop','send-attempt','send-next','send-last','send-posts','send-retries','send-verified-batches','send-verified-events','transfer-log'])nodes[id]=make();
  for(const id of Monitor.IDS){const box=make('input');box.value=id;nodes.allow.append(box);}
  nodes.fixture.setAttribute('data-fixture-root','bot-monitor-auto-v1');nodes.header.setAttribute('data-fixture-header','');nodes.panel.setAttribute('data-fixture-panel','');nodes.fixture.append(nodes.rows,nodes.header,nodes.panel);
  nodes.scenario.value='normal';
  const downloads=[];document.body=make('body');
  document.createElement=tag=>{const el=make(tag);if(tag==='a'){el.click=()=>downloads.push({name:el.download,blob:window.downloadBlob});el.remove=()=>{};}return el;};
  document.getElementById=id=>nodes[id];
  const inline=fs.readFileSync(path.resolve(__dirname,'../../src/fixture-auto-ui.js'),'utf8');
  const window={location:document.location,localStorage:storage,confirm:()=>true,navigator:{onLine:true,...(locksSupported?{locks:{request(_name,_options,callback){return Promise.resolve(callback(lock?{}:null));}}}:{})},listeners:{},crypto:{randomUUID},Blob,
    URL:{createObjectURL(blob){window.downloadBlob=blob;return 'blob:synthetic';},revokeObjectURL(){}},addEventListener(k,fn){this.listeners[k]=fn;}};
  const context={document,window,FixtureMonitor:Monitor,FixtureAutoTransfer:{...Transfer,create:(store,opts)=>Transfer.create(store,{...opts,fetchImpl})},setTimeout,clearTimeout};
  nodes.document=document;nodes.window=window;nodes.downloads=downloads;
  vm.runInNewContext(inline,context);
  return nodes;
}

function setupUI(ui,{ids=[A,B],cycles=1,scenario='normal',interval=0.1,load=0}={}){
  ui.allow.children.forEach(c=>c.checked=ids.includes(c.value));
  ui.maxCycles.value=String(cycles);ui.intervalMs.value=String(interval);ui.cycleDelayMs.value='0.1';ui.loadMs.value=String(load);ui.scenario.value=scenario;
}
function memory(){const data=new Map();return {getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};}
async function until(fn,ms=5000){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw Error('condition_timeout');await new Promise(r=>setTimeout(r,10));}}
module.exports={bootPanel,setupUI,memory,until};
