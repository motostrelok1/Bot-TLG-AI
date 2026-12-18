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
