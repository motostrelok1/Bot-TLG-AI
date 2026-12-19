const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {create,readFixture,utc,IDS}=require('../src/fixture-events.js');
const [A,B,C]=IDS;
const when='2026-12-18T12:00:00.000Z';
const row=(id='001',text='Синтетика',time='2026-12-18T15:00:00+03:00')=>({kind:'text',message_id:id,text,published_at:time});
const engine=(allowed=[A,B])=>create(allowed,{now:()=>when});
function save(e,source,rows){const r=e.scan(source,rows);assert.equal(r.ok,true);assert.equal(e.acknowledge(r.batch.id).ok,true);return r.batch;}
test('UTC normalizes explicit offset, fractional time, leap day',()=>{
  assert.equal(utc('2026-12-18T15:00:00+03:00'),when);
  assert.equal(utc('2026-12-18T07:00:00.1-05:00'),'2026-12-18T12:00:00.100Z');
  assert.equal(utc('2024-02-29T00:00:00Z'),'2024-02-29T00:00:00.000Z');
});
test('UTC rejects missing zone, impossible dates, offset and hours',()=>{
  for(const x of [null,123,'2026-12-18T12:00:00','2026-02-29T12:00:00Z','2026-02-30T12:00:00Z','2026-04-31T12:00:00Z','2026-12-18T24:00:00Z','2026-12-18T12:00:60Z','2026-12-18T12:00:00+24:00','2026-12-18T12:00:00-00:00'])assert.equal(utc(x),null,String(x));
});
test('empty allowlist denies by default; real and repeated IDs rejected',()=>{
  assert.equal(engine([]).scan(A,[row()]).code,'not_allowed');
  for(const list of [[A,A],['123'],[A,B,C,'fourth'],null])assert.throws(()=>engine(list),/invalid_allowlist/);
});
test('config snapshot does not change when caller changes allowlist',()=>{
  const list=[A],e=engine(list);list.push(B);assert.equal(e.scan(B,[row()]).code,'not_allowed');
});
test('normalization retains stable string ID and explicit nullable fields',()=>{
  const e=engine(),r=e.scan(A,[row('001','  Текст  ')]);
  assert.deepEqual(r.batch.events,[{source_id:A,message_id:'001',published_at:when,received_at:when,text:'Текст',author_id:null,author_name:null,username:null,message_url:null}]);
  assert.equal(e.state().saved_count,0);
});
test('new batch is immutable, second scan blocked until confirmation',()=>{
  const e=engine(),r=e.scan(A,[row()]);
  assert.equal(Object.isFrozen(r.batch.events[0]),true);assert.equal(Object.isFrozen(r.batch.stats),true);
  assert.equal(e.scan(B,[row()]).code,'pending_confirmation');
  assert.equal(e.acknowledge(r.batch.id+1).code,'no_matching_batch');assert.equal(e.state().saved_count,0);
  assert.equal(e.acknowledge(r.batch.id).saved_count,1);
  assert.equal(e.acknowledge(r.batch.id).code,'no_matching_batch');
});
test('discarded batch is not marked saved; stale acknowledgement cannot save replacement',()=>{
  const e=engine(),a=e.scan(A,[row()]);e.discard(a.batch.id);
  const b=e.scan(A,[row()]);assert.equal(b.batch.stats.new_count,1);
  assert.equal(e.acknowledge(a.batch.id).code,'no_matching_batch');
  assert.equal(e.acknowledge(b.batch.id).saved_count,1);
});
test('repeat after confirmation yields no new events',()=>{
  const e=engine();save(e,A,[row()]);const r=e.scan(A,[row()]);
  assert.equal(r.batch.stats.already_saved,1);assert.equal(r.batch.stats.new_count,0);assert.deepEqual(r.batch.events,[]);
});
test('same ID across sources and same text with different ID are distinct',()=>{
  const e=engine();save(e,A,[row()]);const b=save(e,B,[row()]);assert.equal(b.stats.new_count,1);
  const c=save(e,A,[row('002')]);assert.equal(c.stats.new_count,1);assert.equal(e.state().saved_count,3);
});
test('exact duplicate within snapshot is counted once; service and media skipped',()=>{
  const e=engine(),b=save(e,A,[row(),row(),{kind:'service'},{kind:'media',message_id:'004'}]);
  assert.equal(b.stats.duplicate_rows,1);assert.equal(b.stats.skipped_service,1);assert.equal(b.stats.skipped_media,1);assert.equal(b.stats.new_count,1);
});
test('conflicting duplicate rejects whole batch with no saved state or pending',()=>{
  const e=engine();assert.equal(e.scan(A,[row(),row('001','Изменён')]).code,'conflicting_duplicate');
  assert.deepEqual(e.state(),{saved_count:0,pending_id:null});
});
test('malformed message rejects whole batch, including valid first row',()=>{
  for(const bad of [row('', 'valid'),row('1',' '),row('2','ok','2026-02-30T12:00:00Z'),row(1),row('1','x'.repeat(10001)),null,{kind:'unknown'}]){
    const e=engine();assert.equal(e.scan(A,[row(),bad]).ok,false);assert.equal(e.state().saved_count,0);assert.equal(e.state().pending_id,null);
  }
});
test('invalid clock and oversize snapshot are rejected',()=>{
  assert.equal(create([A],{now:()=>123}).scan(A,[row()]).code,'invalid_clock');
  assert.equal(engine().scan(A,Array(201).fill(row())).code,'invalid_snapshot');
});
test('edit is separate, not emitted as new; requires confirmation',()=>{
  const e=engine();save(e,A,[row()]);const updated=[row('001','Правка'),row('002','Новое')];
  let r=e.scan(A,updated);assert.deepEqual(r.batch.edits,[{source_id:A,message_id:'001'}]);
  assert.equal(r.batch.stats.edited_count,1);assert.equal(r.batch.events[0].message_id,'002');
  e.discard(r.batch.id);r=e.scan(A,updated);assert.equal(r.batch.stats.edited_count,1);
  e.acknowledge(r.batch.id);r=e.scan(A,updated);assert.equal(r.batch.stats.edited_count,0);assert.equal(r.batch.stats.already_saved,2);
});
test('timestamp equivalent offsets are not edits',()=>{
  const e=engine();save(e,A,[row()]);assert.equal(e.scan(A,[row('001','Синтетика',when)]).batch.stats.edited_count,0);
});
test('partial/empty snapshot does not delete, missing count is scoped to source',()=>{
  const e=engine();save(e,A,[row(),row('002')]);save(e,B,[row()]);
  const partial=save(e,A,[row('002')]);assert.equal(partial.stats.missing_count,1);
  const empty=save(e,A,[]);assert.equal(empty.stats.missing_count,2);assert.equal(e.state().saved_count,3);
  assert.equal(e.scan(A,[row()]).batch.stats.new_count,0);
});
test('known ID visible as media does not imply absence or deletion',()=>{
  const e=engine();save(e,A,[row()]);
  assert.equal(e.scan(A,[{kind:'media',message_id:'001'}]).batch.stats.missing_count,0);
});
test('new engine (reload) has no previous saved state',()=>{
  const e=engine();save(e,A,[row()]);assert.equal(engine().scan(A,[row()]).batch.stats.new_count,1);
});
function el(attrs={},children={}){return {getAttribute:k=>attrs[k]??null,querySelectorAll:k=>children[k]??[]};}
function dom({protocol='file:',pathname='/repo/bot/fixtures/messages.html',marker='bot-messages-v1',headerId=A,panelId=A,ready='true',headers=1,panels=1,bodies=1,connected=true}={}){
  const message=el({'data-fixture-kind':'text','data-fixture-mid':'001','data-fixture-time':when},{'[data-fixture-text]':Array(bodies).fill({textContent:'Синтетика'})});
  const header=el({'data-fixture-source':headerId}),panel=el({'data-fixture-source':panelId,'data-fixture-ready':ready},{'[data-fixture-message]':[message]});
  return {...el({'data-fixture-root':marker},{'[data-fixture-header]':Array(headers).fill(header),'[data-fixture-panel]':Array(panels).fill(panel)}),isConnected:connected,ownerDocument:{location:{protocol,pathname}}};
}
test('adapter reads only the synthetic fixture and produces a normalizable snapshot',()=>{
  const r=readFixture(dom(),A);assert.equal(r.ok,true);assert.deepEqual(r.rows,[row('001','Синтетика',when)]);assert.equal(engine().scan(A,r.rows).batch.stats.new_count,1);
});
test('adapter rejects live site, other fixture, detached root and wrong marker',()=>{
  for(const opts of [{protocol:'https:'},{pathname:'/k/'},{marker:'wrong'},{connected:false}])assert.equal(readFixture(dom(opts),A).code,'fixture_only');
});
test('adapter rejects wrong source, ambiguous structure, loading and ambiguous text',()=>{
  for(const [opts,code] of [[{headerId:B},'wrong_source'],[{panelId:B},'wrong_source'],[{ready:'false'},'not_ready'],[{headers:2},'ambiguous_structure'],[{panels:0},'ambiguous_structure'],[{bodies:0},'ambiguous_body'],[{bodies:2},'ambiguous_body']])assert.equal(readFixture(dom(opts),A).code,code);
});
test('browser module is not exposed on https or other local page',()=>{
  const code=fs.readFileSync(path.join(__dirname,'../src/fixture-events.js'),'utf8');
  for(const [protocol,pathname,expected] of [['https:','/fixtures/messages.html',false],['file:','/fixtures/cycle.html',false],['file:','/fixtures/messages.html',true]]) {
    const window={location:{protocol,pathname}};vm.runInNewContext(code,{window});assert.equal(Boolean(window.FixtureEvents),expected);
  }
});
test('fixture imports local module and inline script compiles',()=>{
  const file=path.join(__dirname,'../fixtures/messages.html'),html=fs.readFileSync(file,'utf8');
  const src=html.match(/<script src="([^"]+)"><\/script>/)[1];assert.equal(src,'../src/fixture-events.js');assert.ok(fs.existsSync(path.resolve(path.dirname(file),src)));
  const inline=html.match(/<script>([\s\S]*?)<\/script>/)[1];assert.doesNotThrow(()=>new vm.Script(inline));
});
