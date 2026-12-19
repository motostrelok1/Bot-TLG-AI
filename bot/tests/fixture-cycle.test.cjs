const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {create} = require('../src/fixture-cycle.js');
const ids=['fixture-1','fixture-2','fixture-3'];
const options=(overrides={})=>({ids:[...ids],maxCycles:2,intervalMs:100,cycleDelayMs:200,timeoutMs:300,...overrides});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function mock({move,allow,observer,sleep}={}) {
  const calls=[],events=[],delays=[],allowed=[];
  const nav={
    setAllowed(list){allowed.push([...list]);return allow?allow(list):{ok:true};},
    async moveAsync(id,opts){calls.push({id,opts});return move?move(id,opts,calls.length):{ok:true,code:'switched',activeId:id,clicked:true};}
  };
  const runner=create(nav,{
    sleep:sleep??(async(ms,signal)=>{if(signal.aborted)throw Error('aborted');delays.push(ms);}),
    onEvent:e=>{events.push(e);observer?.(e);}
  });
  return {runner,calls,events,delays,allowed};
}
function future(signal) {
  let resolve,reject;
  const promise=new Promise((a,b)=>{resolve=a;reject=b;});
  signal?.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  return {promise,resolve,reject};
}
test('start requires 2–3 unique fixture sources, valid ranges and explicit action',()=>{
  const m=mock();
  assert.equal(m.calls.length,0);
  for(const opts of [options({ids:[]}), options({ids:[ids[0]]}), options({ids:[ids[0],ids[0]]}),options({ids:[ids[0],'external']}),options({maxCycles:0}),options({maxCycles:21}),options({intervalMs:NaN}),options({cycleDelayMs:0}),options({timeoutMs:99})]){
    assert.equal(m.runner.start(opts).code,'invalid_config');assert.equal(m.runner.snapshot().state,'idle');
  }
  assert.equal(m.calls.length,0);assert.equal(m.allowed.length,0);
});
test('two completed cycles visit only selected IDs in order, with separate delays',async()=>{
  const m=mock();
  assert.equal(m.runner.start(options()).ok,true);await m.runner.done();
  assert.deepEqual(m.calls.map(x=>x.id),[...ids,...ids]);
  assert.equal(m.runner.snapshot().cycles,2);assert.equal(m.runner.snapshot().steps,6);assert.equal(m.runner.snapshot().state,'completed');
  assert.deepEqual(m.events.filter(e=>e.code==='delay_started').map(e=>[e.phase,e.durationMs]),[['channel_delay',100],['channel_delay',100],['cycle_delay',200],['channel_delay',100],['channel_delay',100]]);
  assert.equal(m.delays.reduce((a,b)=>a+b,0),600);
  assert.equal(m.events.filter(e=>e.code==='cycle_completed').length,2);
});
test('excluded channel never entered and configuration is copied at start',async()=>{
  const m=mock(),o=options({ids:[ids[2],ids[0]],maxCycles:1});
  m.runner.start(o);o.ids[0]=ids[1];o.maxCycles=20;
  await m.runner.done();
  assert.deepEqual(m.calls.map(x=>x.id),[ids[2],ids[0]]);assert.deepEqual(m.allowed,[[ids[2],ids[0]]]);
});
test('already-open verified channel counts once even with no click',async()=>{
  const m=mock({move:async(id,opts,i)=>({ok:true,code:i===1?'already_active':'switched',activeId:id,clicked:i!==1})});
  m.runner.start(options({maxCycles:1}));await m.runner.done();
  assert.equal(m.runner.snapshot().steps,3);
  assert.deepEqual(m.events.filter(e=>e.code==='step_verified').map(e=>e.clicked),[false,true,true]);
});
test('no second launch while running or after completion without reset',async()=>{
  const m=mock();m.runner.start(options({maxCycles:1}));
  assert.equal(m.runner.start(options()).code,'reset_required');await m.runner.done();
  assert.equal(m.runner.start(options()).code,'reset_required');assert.equal(m.calls.length,3);
});
test('rejected allowlist prevents any navigation',async()=>{
  const m=mock({allow:()=>({ok:false})});
  assert.equal(m.runner.start(options()).code,'allowlist_failed');assert.equal(m.runner.snapshot().state,'error');assert.equal(m.calls.length,0);
});
test('timeout or navigation error stops immediately with no next target or retry',async()=>{
  for(const code of ['load_timeout','wrong_destination','target_ambiguous','postcheck_failed']){
    const m=mock({move:async(id,opts,i)=>i===2?{ok:false,code,clicked:code!=='target_ambiguous'}:{ok:true,code:'already_active',activeId:id,clicked:false}});
    m.runner.start(options());await m.runner.done();
    assert.deepEqual(m.calls.map(x=>x.id),ids.slice(0,2));assert.equal(m.runner.snapshot().state,'error');assert.equal(m.runner.snapshot().steps,1);assert.equal(m.runner.snapshot().cycles,0);
    assert.equal(m.events.find(e=>e.code==='step_failed').navigationCode,code);
  }
});
test('success result with incorrect ID is treated as error',async()=>{
  const m=mock({move:async()=>({ok:true,code:'switched',activeId:ids[2]})});
  m.runner.start(options());await m.runner.done();
  assert.equal(m.runner.snapshot().state,'error');assert.equal(m.calls.length,1);
  assert.equal(m.events.find(e=>e.code==='step_failed').navigationCode,'result_mismatch');
});
test('partial second cycle is not counted after failure',async()=>{
  const m=mock({move:async(id,opts,i)=>i===5?{ok:false,code:'load_timeout'}:{ok:true,code:'switched',activeId:id}});
  m.runner.start(options());await m.runner.done();
  assert.equal(m.runner.snapshot().cycles,1);assert.equal(m.runner.snapshot().steps,4);assert.equal(m.calls.length,5);
});
test('pause during loading allows only the already initiated move to finish, then resume',async()=>{
  let first;
  const m=mock({move:(id,opts,i)=>{
    if(i===1){first=future(opts.signal);return first.promise;}
    return Promise.resolve({ok:true,code:'switched',activeId:id});
  }});
  m.runner.start(options({maxCycles:1}));await tick();
  assert.equal(m.calls.length,1);assert.equal(m.runner.pause().ok,true);assert.equal(m.runner.snapshot().state,'pausing');
  first.resolve({ok:true,code:'switched',activeId:ids[0]});await tick();
  assert.equal(m.runner.snapshot().state,'paused');assert.equal(m.calls.length,1);assert.equal(m.runner.snapshot().steps,1);
  assert.equal(m.runner.resume().ok,true);await m.runner.done();assert.equal(m.runner.snapshot().state,'completed');assert.equal(m.calls.length,3);
});
test('pause during interval prevents next click and resumes same cycle',async()=>{
  let pending,first=true;
  const m=mock({sleep:(ms,signal)=>{if(!first)return Promise.resolve();first=false;pending=future(signal);return pending.promise;}});
  m.runner.start(options({maxCycles:1}));await tick();assert.equal(m.calls.length,1);assert.equal(m.runner.snapshot().phase,'channel_delay');
  assert.equal(m.runner.pause().ok,true);pending.resolve();await tick();
  assert.equal(m.runner.snapshot().state,'paused');assert.equal(m.calls.length,1);
  m.runner.resume();await m.runner.done();assert.equal(m.calls.length,3);assert.equal(m.runner.snapshot().cycles,1);
});
test('stop during pending move aborts loading and prevents all subsequent steps',async()=>{
  let signal;
  const m=mock({move:(id,opts)=>{signal=opts.signal;return future(signal).promise;}});
  m.runner.start(options());await tick();assert.equal(m.calls.length,1);
  assert.equal(m.runner.stop().ok,true);await m.runner.done();
  assert.equal(signal.aborted,true);assert.equal(m.runner.snapshot().state,'stopped');assert.equal(m.runner.snapshot().steps,0);assert.equal(m.calls.length,1);
});
test('stop while in channel interval cancels wait and preserves completed step',async()=>{
  const m=mock({sleep:(ms,signal)=>future(signal).promise});
  m.runner.start(options());await tick();assert.equal(m.calls.length,1);assert.equal(m.runner.snapshot().steps,1);
  m.runner.stop();await m.runner.done();assert.equal(m.runner.snapshot().state,'stopped');assert.equal(m.calls.length,1);
});
test('stop while paused wakes parked loop and prevents restart',async()=>{
  let release;
  const m=mock({sleep:(ms,signal)=>{const f=future(signal);release=f.resolve;return f.promise;}});
  m.runner.start(options());await tick();
  m.runner.pause();release();await tick();assert.equal(m.runner.snapshot().state,'paused');
  m.runner.stop();await m.runner.done();assert.equal(m.runner.snapshot().state,'stopped');assert.equal(m.calls.length,1);
  assert.equal(m.runner.resume().code,'not_paused');assert.equal(m.runner.start(options()).code,'reset_required');
});
test('stop during between-cycle delay retains the completed cycle',async()=>{
  let gap;
  const m=mock({sleep:(ms,signal)=>{
    if(m.runner.snapshot().phase!=='cycle_delay')return Promise.resolve();
    gap=future(signal);return gap.promise;
  }});
  m.runner.start(options());await tick();assert.ok(gap);assert.equal(m.calls.length,3);
  m.runner.stop();await m.runner.done();assert.equal(m.runner.snapshot().cycles,1);assert.equal(m.runner.snapshot().state,'stopped');
});
test('stop before first async step prohibits any move',async()=>{
  const m=mock();m.runner.start(options());m.runner.stop();await m.runner.done();assert.equal(m.calls.length,0);assert.equal(m.runner.snapshot().state,'stopped');
});
test('unexpected navigation exception stops rather than leaking details',async()=>{
  const m=mock({move:async()=>{throw Error('internal detail');}});
  m.runner.start(options());await m.runner.done();assert.equal(m.runner.snapshot().state,'error');assert.equal(m.calls.length,1);
  assert.ok(!JSON.stringify(m.events).includes('internal detail'));
});
test('local cycle UI loads both relative scripts and inline code parses',()=>{
  const filename=path.join(__dirname,'../fixtures/cycle.html'),html=fs.readFileSync(filename,'utf8');
  const sources=[...html.matchAll(/<script src="([^"]+)"><\/script>/g)];
  assert.deepEqual(sources.map(m=>m[1]),['../src/fixture-navigation.js','../src/fixture-cycle.js']);
  for(const source of sources)assert.ok(fs.existsSync(path.resolve(path.dirname(filename),source[1])));
  const inline=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(inline.length,1);assert.doesNotThrow(()=>new vm.Script(inline[0][1]));
});

test('stop during pause-requested pending load aborts rather than waiting to resume',async()=>{
  let signal;
  const m=mock({move:(id,opts)=>{signal=opts.signal;return future(signal).promise;}});
  m.runner.start(options());await tick();
  m.runner.pause();assert.equal(m.runner.snapshot().state,'pausing');
  m.runner.stop();await m.runner.done();assert.equal(signal.aborted,true);
  assert.equal(m.runner.snapshot().state,'stopped');assert.equal(m.calls.length,1);
});
