const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {create, IDS} = require('../src/fixture-navigation.js');

function element({id, kind = 'channel', active = false, hidden = false, disabled = false, ready = true, layout = true, tagName = 'BUTTON'} = {}) {
  const attrs = new Map([['data-fixture-kind', kind], ['data-fixture-ready', String(ready)]]);
  if (id !== undefined) attrs.set('data-fixture-peer-id', id);
  return {
    attrs, active, hidden, disabled, layout, tagName, clicks:0,
    getAttribute(name) {return attrs.get(name) ?? null;},
    closest() {return this.hidden ? this : null;},
    getClientRects() {return this.layout ? [{width:80,height:20}] : [];},
    classList: {contains(name) {return name === 'active' && this.node.active;}},
    click() {this.clicks++;this.onClick?.();}
  };
}
function setup({protocol='file:',pathname='/repo/bot/fixtures/navigation.html', marker='bot-navigation-v1'} = {}) {
  const rows = IDS.map((id,i) => element({id,active:i===0}));
  rows.forEach(row => {row.classList.node = row;});
  const header = element({id:IDS[0],tagName:'DIV'});
  const panel = element({id:IDS[0],tagName:'DIV'});
  const groups = {'[data-fixture-row]':rows,'[data-fixture-header]':[header],'[data-fixture-panel]':[panel]};
  const root = {
    isConnected:true,
    ownerDocument:{location:{protocol,pathname},defaultView:{getComputedStyle(node) {return {display:node.styleDisplay||'block',visibility:node.styleVisibility||'visible'};}}},
    getAttribute(name){return name==='data-fixture-root'?marker:null;},
    querySelectorAll(selector){return groups[selector] || [];}
  };
  function open(id,{headerId=id,panelId=id,ready=true}={}) {
    rows.forEach(r => {r.active = r.getAttribute('data-fixture-peer-id')===id && !r.hidden;});
    header.attrs.set('data-fixture-peer-id',headerId);
    panel.attrs.set('data-fixture-peer-id',panelId);
    panel.attrs.set('data-fixture-ready',String(ready));
  }
  rows.forEach(r=>{r.onClick=()=>open(r.getAttribute('data-fixture-peer-id'));});
  function extraRow(options) {
    const row=element(options);row.classList.node=row;rows.push(row);return row;
  }
  return {root,rows,header,panel,groups,open,extraRow,clicks:()=>rows.reduce((n,r)=>n+r.clicks,0)};
}

function ready(f,allow=[IDS[1]]) {const n=create(f.root);assert.equal(n.setAllowed(allow).ok,true);return n;}

test('fixture guard rejects real sites, wrong pathname, wrong root marker', () => {
  for(const opts of [{protocol:'https:'},{pathname:'/k/'},{marker:'other'}]) {
    assert.throws(()=>create(setup(opts).root),/fixture_only/);
  }
});
test('default empty allowlist blocks click and latches stop', () => {
  const f=setup(), n=create(f.root);
  assert.equal(n.move(IDS[1]).code,'not_allowed');
  assert.equal(f.clicks(),0);
  assert.equal(n.setAllowed([IDS[1]]).code,'stopped');
  assert.equal(n.move(IDS[1]).code,'stopped');
});
test('allowlist only accepts unique known synthetic IDs', () => {
  for(const ids of [null,[IDS[1],IDS[1]],['external'],[123]]) {
    const f=setup(), n=create(f.root);
    assert.equal(n.setAllowed(ids).code,'invalid_allowlist');
    assert.equal(n.move(IDS[1]).code,'stopped');
    assert.equal(f.clicks(),0);
  }
});
test('can set empty list explicitly', () => {
  const f=setup(), n=ready(f,[]);
  assert.equal(n.move(IDS[1]).code,'not_allowed');
  assert.equal(f.clicks(),0);
});
test('single approved transition verifies row, header, panel and ready flag', () => {
  const f=setup(), n=ready(f);
  assert.deepEqual(n.inspect(),{ok:true,code:'verified',activeId:IDS[0]});
  assert.deepEqual(n.move(IDS[1]),{ok:true,code:'switched',activeId:IDS[1],clicked:true});
  assert.equal(f.clicks(),1);
  assert.equal(n.inspect().activeId,IDS[1]);
});
test('already active ID does not click', () => {
  const f=setup(), n=ready(f,[IDS[0]]);
  assert.deepEqual(n.move(IDS[0]),{ok:true,code:'already_active',activeId:IDS[0],clicked:false});
  assert.equal(f.clicks(),0);
});
test('multiple approved IDs do not cause an automatic cycle', () => {
  const f=setup(), n=ready(f,[IDS[1],IDS[2]]);
  assert.equal(n.move(IDS[1]).code,'switched');
  assert.equal(f.clicks(),1);
  assert.equal(n.inspect().activeId,IDS[1]);
  assert.equal(n.move(IDS[2]).code,'switched');
  assert.equal(f.clicks(),2);
});
test('visible duplicate target rejected before click', () => {
  const f=setup();f.extraRow({id:IDS[1]});const n=ready(f);
  assert.equal(n.move(IDS[1]).code,'target_ambiguous');assert.equal(f.clicks(),0);
});
test('hidden duplicate target does not masquerade as visible target', () => {
  const f=setup();f.extraRow({id:IDS[1],hidden:true});const n=ready(f);
  assert.equal(n.move(IDS[1]).code,'switched');assert.equal(f.clicks(),1);
});
test('hidden, CSS hidden or zero-layout target does not get clicked', () => {
  for(const attr of [{hidden:true},{styleDisplay:'none'},{styleVisibility:'hidden'},{layout:false}]) {
    const f=setup();Object.assign(f.rows[1],attr);const n=ready(f);
    assert.equal(n.move(IDS[1]).code,'target_missing');assert.equal(f.clicks(),0);
  }
});
test('missing target ID rejected, no guessed positional click', () => {
  const f=setup();f.rows[1].attrs.delete('data-fixture-peer-id');const n=ready(f);
  assert.equal(n.move(IDS[1]).code,'target_missing');assert.equal(f.clicks(),0);
});
test('chat row cannot be mistaken for channel', () => {
  const f=setup();f.rows[1].attrs.set('data-fixture-kind','chat');const n=ready(f);
  assert.equal(n.move(IDS[1]).code,'target_not_channel');assert.equal(f.clicks(),0);
});
test('disabled, aria disabled or non-button rows not clickable', () => {
  for(const change of [r=>r.disabled=true,r=>r.attrs.set('aria-disabled','true'),r=>r.tagName='DIV']) {
    const f=setup();change(f.rows[1]);const n=ready(f);
    assert.equal(n.move(IDS[1]).code,'target_not_clickable');assert.equal(f.clicks(),0);
  }
});
test('no active row and multiple active rows both prevent clicks', () => {
  for(const change of [f=>f.rows[0].active=false,f=>f.rows[2].active=true]) {
    const f=setup();change(f);const n=ready(f);
    assert.deepEqual(n.move(IDS[1]),{ok:false,code:'precheck_failed',reason:'active_ambiguous',halted:true});
    assert.equal(f.clicks(),0);
  }
});
test('active row with missing ID or non-channel kind fails closed', () => {
  for(const change of [r=>r.attrs.delete('data-fixture-peer-id'),r=>r.attrs.set('data-fixture-kind','chat')]) {
    const f=setup();change(f.rows[0]);const n=ready(f);
    assert.equal(n.move(IDS[1]).reason,'active_invalid');assert.equal(f.clicks(),0);
  }
});
test('duplicate current identity prevents switching', () => {
  const f=setup();f.extraRow({id:IDS[0]});const n=ready(f);
  assert.equal(n.move(IDS[1]).reason,'active_duplicate');assert.equal(f.clicks(),0);
});
test('duplicate header or absent panel fails precheck', () => {
  for(const change of [f=>f.groups['[data-fixture-header]'].push(element({id:IDS[0]})),f=>f.groups['[data-fixture-panel]'].length=0]) {
    const f=setup();change(f);const n=ready(f);
    assert.equal(n.move(IDS[1]).reason,'view_ambiguous');assert.equal(f.clicks(),0);
  }
});
test('precheck refuses mismatching header or panel', () => {
  for(const name of ['header','panel']) {
    const f=setup();f[name].attrs.set('data-fixture-peer-id',IDS[2]);const n=ready(f);
    assert.equal(n.move(IDS[1]).reason,'identity_mismatch');assert.equal(f.clicks(),0);
  }
});
test('current area not ready prevents clicking', () => {
  const f=setup();f.panel.attrs.set('data-fixture-ready','false');const n=ready(f);
  assert.equal(n.move(IDS[1]).reason,'view_not_ready');assert.equal(f.clicks(),0);
});
test('wrong destination after click halts without retry', () => {
  const f=setup();f.rows[1].onClick=()=>f.open(IDS[2]);const n=ready(f);
  assert.deepEqual(n.move(IDS[1]),{ok:false,code:'wrong_destination',clicked:true,halted:true});
  assert.equal(n.move(IDS[1]).code,'stopped');assert.equal(f.clicks(),1);
});
test('post-click header or panel mismatch halts, no second click', () => {
  for(const params of [{headerId:IDS[2]},{panelId:IDS[2]}]) {
    const f=setup();f.rows[1].onClick=()=>f.open(IDS[1],params);const n=ready(f);
    assert.deepEqual(n.move(IDS[1]),{ok:false,code:'postcheck_failed',reason:'identity_mismatch',clicked:true,halted:true});
    assert.equal(n.move(IDS[1]).code,'stopped');assert.equal(f.clicks(),1);
  }
});
test('post-click not ready halts rather than pretending success', () => {
  const f=setup();f.rows[1].onClick=()=>f.open(IDS[1],{ready:false});const n=ready(f);
  assert.equal(n.move(IDS[1]).reason,'view_not_ready');
  assert.equal(n.move(IDS[1]).code,'stopped');assert.equal(f.clicks(),1);
});
test('detached fixture after setup prohibits move', () => {
  const f=setup(),n=ready(f);f.root.isConnected=false;
  assert.equal(n.move(IDS[1]).code,'fixture_only');assert.equal(f.clicks(),0);
});
test('reentrant navigation cannot perform second click', () => {
  const f=setup(),n=ready(f,[IDS[1],IDS[2]]);let nested;
  f.rows[1].onClick=()=>{nested=n.move(IDS[2]);f.open(IDS[1]);};
  assert.equal(n.move(IDS[1]).code,'switched');assert.equal(nested.code,'busy');assert.equal(f.clicks(),1);
});
test('DOM exception is sanitized and stops navigation', () => {
  const f=setup(),n=ready(f);f.root.querySelectorAll=()=>{throw Error('arbitrary detail');};
  assert.deepEqual(n.move(IDS[1]),{ok:false,code:'dom_error',halted:true});
  assert.equal(f.clicks(),0);
});
test('fixture references local adapter and inline JS parses', () => {
  const filename=path.join(__dirname,'../fixtures/navigation.html');
  const html=fs.readFileSync(filename,'utf8');
  assert.match(html,/data-fixture-root="bot-navigation-v1"/);
  const sources=[...html.matchAll(/<script src="([^"]+)"><\/script>/g)];
  assert.equal(sources.length,1);
  assert.equal(sources[0][1],'../src/fixture-navigation.js');
  assert.ok(fs.existsSync(path.resolve(path.dirname(filename),sources[0][1])));
  const inline=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(inline.length,1);
  assert.doesNotThrow(()=>new vm.Script(inline[0][1]));
});

function asyncFixture({readyAfter=150, timeout=300, mode='ready', approved=[IDS[1]]}={}) {
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});let time=0;
  f.rows[1].onClick=()=>f.open(mode==='wrong'?IDS[2]:IDS[1],{ready:false,headerId:mode==='mismatch'?IDS[2]:mode==='wrong'?IDS[2]:IDS[1]});
  const n=create(f.root,{
    now:()=>time,
    sleep:async ms=>{
      time+=ms;
      if(mode==='ready'&&time>=readyAfter)f.panel.attrs.set('data-fixture-ready','true');
    }
  });
  assert.equal(n.setAllowed(approved).ok,true);
  return {f,n,time:()=>time,timeout};
}
test('async navigation is refused by stage 2 page and real host',async()=>{
  const f=setup(),n=ready(f);
  assert.equal((await n.moveAsync(IDS[1])).code,'fixture_only');assert.equal(f.clicks(),0);
  assert.throws(()=>create(setup({protocol:'https:',pathname:'/fixtures/cycle.html'}).root),/fixture_only/);
});
test('delayed readiness is awaited and exactly one click occurs',async()=>{
  const {f,n,time}=asyncFixture({readyAfter:125});
  const r=await n.moveAsync(IDS[1],{timeoutMs:300,pollMs:50});
  assert.deepEqual(r,{ok:true,code:'switched',activeId:IDS[1],clicked:true});
  assert.equal(time(),150);assert.equal(f.clicks(),1);
});
test('readiness timeout stops after one click without retry',async()=>{
  const {f,n,time}=asyncFixture({mode:'never'});
  assert.deepEqual(await n.moveAsync(IDS[1],{timeoutMs:200,pollMs:50}),{ok:false,code:'load_timeout',clicked:true,halted:true});
  assert.equal(time(),200);assert.equal(f.clicks(),1);
  assert.equal((await n.moveAsync(IDS[1])).code,'stopped');
});
test('wrong destination while not ready is not treated as pending',async()=>{
  const {f,n,time}=asyncFixture({mode:'wrong'});
  assert.equal((await n.moveAsync(IDS[1],{timeoutMs:300,pollMs:50})).code,'wrong_destination');
  assert.equal(time(),0);assert.equal(f.clicks(),1);
});
test('identity mismatch after clicking is not polled or retried',async()=>{
  const {f,n,time}=asyncFixture({mode:'mismatch'});
  assert.deepEqual(await n.moveAsync(IDS[1],{timeoutMs:300,pollMs:50}),{ok:false,code:'postcheck_failed',reason:'identity_mismatch',clicked:true,halted:true});
  assert.equal(time(),0);assert.equal(f.clicks(),1);
});
test('async move rejects visible duplicate before click',async()=>{
  const {f,n}=asyncFixture();f.extraRow({id:IDS[1]});
  assert.equal((await n.moveAsync(IDS[1])).code,'target_ambiguous');assert.equal(f.clicks(),0);
});
test('async move rejects unapproved ID and invalid timing',async()=>{
  const a=asyncFixture();assert.equal((await a.n.moveAsync(IDS[2])).code,'not_allowed');assert.equal(a.f.clicks(),0);
  const b=asyncFixture();assert.equal((await b.n.moveAsync(IDS[1],{timeoutMs:0})).code,'invalid_timing');assert.equal(b.f.clicks(),0);
});
test('async move of already active target avoids click and sleep',async()=>{
  const {f,n,time}=asyncFixture({approved:[IDS[0]]});
  assert.equal((await n.moveAsync(IDS[0])).code,'already_active');assert.equal(time(),0);assert.equal(f.clicks(),0);
});
test('abort before async move does not click',async()=>{
  const {f,n}=asyncFixture(),c=new AbortController();c.abort();
  assert.deepEqual(await n.moveAsync(IDS[1],{signal:c.signal}),{ok:false,code:'aborted',clicked:false,halted:true});assert.equal(f.clicks(),0);
});
test('abort while waiting after click cancels and prevents any second click',async()=>{
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});
  f.rows[1].onClick=()=>f.open(IDS[1],{ready:false});
  const c=new AbortController(),n=create(f.root,{now:()=>0,sleep:async()=>{c.abort();throw Error('aborted');}});
  n.setAllowed([IDS[1],IDS[2]]);
  assert.deepEqual(await n.moveAsync(IDS[1],{signal:c.signal}),{ok:false,code:'aborted',clicked:true,halted:true});
  assert.equal(f.clicks(),1);assert.equal((await n.moveAsync(IDS[2])).code,'stopped');
});
test('while async move pending concurrent moves and allowlist changes are rejected',async()=>{
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});let release,time=0;
  f.rows[1].onClick=()=>f.open(IDS[1],{ready:false});
  const n=create(f.root,{now:()=>time,sleep:ms=>new Promise(resolve=>{release=()=>{time+=ms;f.panel.attrs.set('data-fixture-ready','true');resolve();};})});
  n.setAllowed([IDS[1],IDS[2]]);
  const first=n.moveAsync(IDS[1]);
  assert.equal((await n.moveAsync(IDS[2])).code,'busy');assert.equal(n.move(IDS[2]).code,'busy');assert.equal(n.setAllowed([IDS[2]]).code,'busy');
  release();assert.equal((await first).code,'switched');assert.equal(f.clicks(),1);
});
test('fixture loss while async poll prevents further clicks',async()=>{
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});let time=0;
  f.rows[1].onClick=()=>f.open(IDS[1],{ready:false});
  const n=create(f.root,{now:()=>time,sleep:async ms=>{time+=ms;f.root.isConnected=false;}});
  n.setAllowed([IDS[1]]);
  assert.equal((await n.moveAsync(IDS[1])).code,'fixture_only');assert.equal(f.clicks(),1);
});

test('integrated scheduler and DOM adapter run two cycles with delayed view readiness',async()=>{
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});
  const {create:createCycle}=require('../src/fixture-cycle.js');
  let time=0,pending=null,visited=[];
  f.rows.forEach((row,i)=>{row.onClick=()=>{f.open(IDS[i],{ready:false});pending=time+120;};});
  const advance=async ms=>{time+=ms;if(pending!==null&&time>=pending){f.panel.attrs.set('data-fixture-ready','true');pending=null;}};
  const nav=create(f.root,{now:()=>time,sleep:advance});
  const runner=createCycle(nav,{sleep:advance,onEvent:e=>{if(e.code==='step_verified')visited.push(e.targetId);}});
  assert.equal(runner.start({ids:[...IDS],maxCycles:2,intervalMs:100,cycleDelayMs:200,timeoutMs:300}).ok,true);
  await runner.done();
  assert.deepEqual(visited,[...IDS,...IDS]);assert.equal(runner.snapshot().cycles,2);assert.equal(f.clicks(),5);assert.equal(nav.inspect().activeId,IDS[2]);
});
test('integrated scheduler stops on actual adapter timeout before next synthetic ID',async()=>{
  const f=setup({pathname:'/repo/bot/fixtures/cycle.html'});
  const {create:createCycle}=require('../src/fixture-cycle.js');
  let time=0,failed;
  f.rows[1].onClick=()=>f.open(IDS[1],{ready:false});
  const advance=async ms=>{time+=ms;};
  const nav=create(f.root,{now:()=>time,sleep:advance});
  const runner=createCycle(nav,{sleep:advance,onEvent:e=>{if(e.code==='step_failed')failed=e;}});
  runner.start({ids:[...IDS],maxCycles:2,intervalMs:100,cycleDelayMs:200,timeoutMs:200});
  await runner.done();
  assert.equal(failed.navigationCode,'load_timeout');assert.equal(runner.snapshot().steps,1);assert.equal(runner.snapshot().cycles,0);
  assert.equal(runner.snapshot().state,'error');assert.equal(f.clicks(),1);assert.equal(f.rows[2].clicks,0);
});
