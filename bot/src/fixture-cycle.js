/* Stage 3: bounded sequential scheduler for the local synthetic fixture only. */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined' && ((window.location.protocol === 'file:' &&
           /\/fixtures\/(cycle|monitor)\.html$/.test(window.location.pathname))||(window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html'))) window.FixtureCycle = api;
})(function () {
  'use strict';
  const IDS = Object.freeze(['fixture-1', 'fixture-2', 'fixture-3']);
  const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
  const result = (ok, code) => ({ok, code});
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new Error('aborted')); return; }
      let timer;
      const abort = () => {clearTimeout(timer);signal.removeEventListener('abort',abort);reject(new Error('aborted'));};
      timer = setTimeout(() => {signal.removeEventListener('abort',abort);resolve();},ms);
      signal.addEventListener('abort',abort,{once:true});
      if (signal.aborted) abort();
    });
  }

  function create(nav, {sleep = wait, onEvent = () => {}, minChannels=2} = {}) {
    if (![1,2].includes(minChannels)) throw new Error('invalid_minimum');
    if (typeof nav?.setAllowed !== 'function' || typeof nav?.moveAsync !== 'function') throw new Error('invalid_fixture_adapter');
    let state = 'idle', phase = 'idle', requestedPause = false, wakePause = null, pauseEpoch = 0;
    let aborter = null, task = Promise.resolve(), steps = 0, cycles = 0, targetId = null, config = null;
    const snapshot = () => ({state, phase, steps, cycles, targetId, maxCycles:config?.maxCycles ?? 0});
    function emit(code, details = {}) {
      try {onEvent({code, ...details, ...snapshot()});} catch { /* Observer cannot compromise the scheduler. */ }
    }
    function stateTo(next, nextPhase = phase) {state=next;phase=nextPhase;emit('state');}
    function checkAbort() {
      if (aborter.signal.aborted) throw new Error('aborted');
    }
    async function checkpoint() {
      checkAbort();
      while (requestedPause) {
        stateTo('paused', 'paused');
        // Re-read the condition after notifying the observer.
        checkAbort();
        if (!requestedPause) break;
        await new Promise(resolve => {wakePause=resolve;});
        wakePause=null;
        checkAbort();
      }
      if (state === 'paused' || state === 'pausing') stateTo('running', 'ready');
      checkAbort();
    }
    function wake() {const resolve=wakePause;wakePause=null;resolve?.();}
    async function gap(ms, kind) {
      let remaining=ms;
      phase=kind;emit('delay_started',{durationMs:ms});
      while (remaining > 0) {
        await checkpoint();
        checkAbort();
        if (requestedPause) continue;
        if (phase!==kind) {phase=kind;emit('delay_resumed');}
        // Small interruptible slices: a slice interrupted by pause is not counted.
        const epoch=pauseEpoch;
        const slice=Math.min(remaining,100);
        await sleep(slice, aborter.signal);
        checkAbort();
        if (epoch===pauseEpoch) remaining-=slice;
      }
      await checkpoint();
    }
    async function run() {
      try {
        for (let c=0;c<config.maxCycles;c++) {
          for (let i=0;i<config.ids.length;i++) {
            await checkpoint();
            checkAbort();
            if (requestedPause) await checkpoint();
            checkAbort();
            targetId=config.ids[i];phase='moving';
            emit('step_started');
            checkAbort();
            // A pause requested at this exact boundary is honoured before the click.
            if (requestedPause) {await checkpoint();checkAbort();phase='moving';}
            const r=await nav.moveAsync(targetId,{timeoutMs:config.timeoutMs,pollMs:50,signal:aborter.signal});
            checkAbort();
            if (!r?.ok || r.activeId!==targetId) {
              state='error';phase='error';
              emit('step_failed',{navigationCode:r?.ok?'result_mismatch':r?.code??'invalid_result',reason:r?.reason??null,clicked:r?.clicked??null});
              return;
            }
            steps++;
            emit('step_verified',{navigationCode:r.code,clicked:r.clicked===true});
            checkAbort();
            if (i===config.ids.length-1) {
              cycles++;
              emit('cycle_completed');
              checkAbort();
              if (c<config.maxCycles-1) await gap(config.cycleDelayMs,'cycle_delay');
            } else await gap(config.intervalMs,'channel_delay');
          }
        }
        stateTo('completed','completed');
      } catch {
        if (aborter.signal.aborted) stateTo('stopped','stopped');
        else {state='error';phase='error';emit('run_error');}
      } finally {
        requestedPause=false;wake();
      }
    }
    return Object.freeze({
      snapshot,
      start(options) {
        if (state!=='idle') return result(false,'reset_required');
        const o=options??{};
        if (!Array.isArray(o.ids) || o.ids.length<minChannels || o.ids.length>3 ||
          o.ids.some(id=>!IDS.includes(id)) || new Set(o.ids).size!==o.ids.length ||
          !isInt(o.maxCycles,1,20) || !isInt(o.intervalMs,100,60000) ||
          !isInt(o.cycleDelayMs,100,60000) || !isInt(o.timeoutMs,100,30000)) return result(false,'invalid_config');
        config={ids:Object.freeze([...o.ids]),maxCycles:o.maxCycles,intervalMs:o.intervalMs,cycleDelayMs:o.cycleDelayMs,timeoutMs:o.timeoutMs};
        let allowed;
        try {allowed=nav.setAllowed(config.ids);} catch {allowed=null;}
        if (!allowed?.ok) {stateTo('error','error');emit('allowlist_failed');return result(false,'allowlist_failed');}
        aborter=new AbortController();
        state='running';phase='ready';emit('state');
        task=run();
        return result(true,'started');
      },
      pause() {
        if (state!=='running') return result(false,'not_running');
        requestedPause=true;pauseEpoch++;
        stateTo(phase==='moving'?'pausing':'paused',phase==='moving'?'moving':'paused');
        return result(true,'pause_requested');
      },
      resume() {
        if (state!=='paused' && state!=='pausing') return result(false,'not_paused');
        requestedPause=false;
        stateTo('running',phase==='moving'?'moving':'ready');wake();
        return result(true,'resumed');
      },
      stop() {
        if (!['running','paused','pausing'].includes(state)) return result(false,'not_running');
        requestedPause=false;stateTo('stopping','stopping');
        aborter.abort();wake();
        return result(true,'stop_requested');
      },
      done() {return task;}
    });
  }
  return Object.freeze({create});
});
