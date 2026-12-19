/* Stage 4: local synthetic snapshots, normalization and acknowledged deduplication. */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined' && ((window.location.protocol === 'file:' &&
      /\/fixtures\/(messages|monitor)\.html$/.test(window.location.pathname))||(window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html'))) window.FixtureEvents = api;
})(function () {
  'use strict';
  const IDS = Object.freeze(['fixture-webk-1','fixture-webk-2','fixture-webk-3']);
  const result = (ok, code, extra={}) => ({ok,code,...extra});
  const validId = id => IDS.includes(id);
  const messageId = id => typeof id === 'string' && /^[0-9]{1,20}$/.test(id);
  function utc(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!m || +m[1]<1000 || +m[2]<1 || +m[2]>12 || +m[3]<1 || +m[4]>23 || +m[5]>59 || +m[6]>59) return null;
    if (+m[3]>new Date(Date.UTC(+m[1],+m[2],0)).getUTCDate()) return null;
    if (m[8]!=='Z' && (+m[8].slice(1,3)>23 || +m[8].slice(4)>59 || m[8]==='-00:00')) return null;
    const n=Date.parse(value);
    return Number.isFinite(n)?new Date(n).toISOString():null;
  }
  const keyOf = (source,id) => JSON.stringify([source,id]);
  const signature = row => JSON.stringify([row.published_at,row.text]);
  // Restore only validated synthetic records; no source settings or sessions in this list.
  function validateSaved(records) {
    if (!Array.isArray(records) || records.length>600) throw new Error('invalid_saved_state');
    const keys=new Set();
    return records.map(record=>{
      if (!record || !validId(record.source_id) || !messageId(record.message_id) ||
          utc(record.published_at)!==record.published_at || !record.published_at ||
          utc(record.received_at)!==record.received_at || !record.received_at ||
          typeof record.text!=='string' || !record.text.trim() || record.text!==record.text.trim() || record.text.length>10000 ||
          ['author_id','author_name','username','message_url'].some(k=>record[k]!==null)) throw new Error('invalid_saved_state');
      const key=keyOf(record.source_id,record.message_id);
      if(keys.has(key)) throw new Error('invalid_saved_state');
      keys.add(key);
      return Object.freeze({source_id:record.source_id,message_id:record.message_id,published_at:record.published_at,received_at:record.received_at,text:record.text,author_id:null,author_name:null,username:null,message_url:null});
    });
  }
  function create(allowed, {now=()=>new Date().toISOString(),initialSaved=[],persist=null}={}) {
    if (!Array.isArray(allowed) || allowed.length>3 || new Set(allowed).size!==allowed.length || !allowed.every(validId)) throw new Error('invalid_allowlist');
    const approved=new Set(allowed), saved=new Map(validateSaved(initialSaved).map(event=>[keyOf(event.source_id,event.message_id),event]));
    let pending=null, sequence=0;
    const state=()=>({saved_count:saved.size,pending_id:pending?.id ?? null});
    function scan(source, snapshot) {
      if (pending) return result(false,'pending_confirmation');
      if (!approved.has(source)) return result(false,'not_allowed');
      if (!Array.isArray(snapshot) || snapshot.length>200) return result(false,'invalid_snapshot');
      let received;
      try {received=utc(now());} catch {return result(false,'invalid_clock');}
      if (!received) return result(false,'invalid_clock');
      const rows=new Map(), observed=new Set(), stats={new_count:0,already_saved:0,duplicate_rows:0,edited_count:0,missing_count:0,skipped_service:0,skipped_media:0};
      for (let i=0;i<snapshot.length;i++) {
        const raw=snapshot[i];
        if (!raw || !['text','service','media'].includes(raw.kind)) return result(false,'invalid_row',{row:i+1});
        if (raw.kind==='service') {stats.skipped_service++;continue;}
        // Media-only rows are deliberately not imported. If they carry an ID,
        // record presence without interpreting missing text as deletion.
        if (raw.kind==='media') {stats.skipped_media++;if (messageId(raw.message_id)) observed.add(keyOf(source,raw.message_id));continue;}
        const published=utc(raw.published_at);
        if (!messageId(raw.message_id) || !published || typeof raw.text!=='string' || !raw.text.trim() || raw.text.length>10000)
          return result(false,'invalid_message',{row:i+1});
        const key=keyOf(source,raw.message_id);
        const event=Object.freeze({source_id:source,message_id:raw.message_id,published_at:published,received_at:received,text:raw.text.trim(),author_id:null,author_name:null,username:null,message_url:null});
        observed.add(key);
        if (rows.has(key)) {
          if(signature(rows.get(key))!==signature(event)) return result(false,'conflicting_duplicate',{row:i+1});
          stats.duplicate_rows++;continue;
        }
        rows.set(key,event);
      }
      const events=[], updates=[], edits=[];
      for (const [key,event] of rows) {
        const old=saved.get(key);
        if (!old) {events.push(event);updates.push([key,event]);stats.new_count++;}
        else if (signature(old)!==signature(event)) {
          edits.push(Object.freeze({source_id:source,message_id:event.message_id}));
          updates.push([key,event]);stats.edited_count++;
        } else stats.already_saved++;
      }
      for (const [key,event] of saved) if (event.source_id===source && !observed.has(key)) stats.missing_count++;
      // One frozen result; only a matching explicit acknowledgement mutates saved.
      const batch=Object.freeze({id:++sequence,source_id:source,events:Object.freeze(events),edits:Object.freeze(edits),stats:Object.freeze(stats)});
      pending={id:batch.id,updates};
      return result(true,'prepared',{batch});
    }
    return Object.freeze({
      scan,state,
      acknowledge(id) {
        if (!pending || id!==pending.id) return result(false,'no_matching_batch');
        if(persist) {
          const next=new Map(saved);
          for(const [key,event] of pending.updates) next.set(key,event);
          try {persist(validateSaved(Array.from(next.values())));} catch {return result(false,'storage_failed');}
        }
        for(const [key,event] of pending.updates) saved.set(key,event);
        pending=null;return result(true,'saved',state());
      },
      discard(id) {
        if (!pending || id!==pending.id) return result(false,'no_matching_batch');
        pending=null;return result(true,'discarded',state());
      }
    });
  }
  function readFixture(root, source) {
    const loc=root?.ownerDocument?.location;
    if(!root?.isConnected || !((loc?.protocol==='file:' && ((loc.pathname.endsWith('/fixtures/messages.html') && root.getAttribute('data-fixture-root')==='bot-messages-v1') || (loc.pathname.endsWith('/fixtures/monitor.html') && root.getAttribute('data-fixture-root')==='bot-monitor-v1'))) || (loc?.origin==='http://127.0.0.1:8765' && loc.pathname==='/fixtures/monitor-auto.html' && root.getAttribute('data-fixture-root')==='bot-monitor-auto-v1'))) return result(false,'fixture_only');
    if(!validId(source)) return result(false,'invalid_source');
    const headers=root.querySelectorAll('[data-fixture-header]'), panels=root.querySelectorAll('[data-fixture-panel]');
    if(headers.length!==1 || panels.length!==1) return result(false,'ambiguous_structure');
    const header=headers[0], panel=panels[0];
    if(header.getAttribute('data-fixture-source')!==source || panel.getAttribute('data-fixture-source')!==source) return result(false,'wrong_source');
    if(panel.getAttribute('data-fixture-ready')!=='true') return result(false,'not_ready');
    const elements=Array.from(panel.querySelectorAll('[data-fixture-message]'));
    if(elements.length>200) return result(false,'invalid_snapshot');
    const rows=[];
    for(const node of elements) {
      const kind=node.getAttribute('data-fixture-kind');
      const bodies=node.querySelectorAll('[data-fixture-text]');
      if(kind==='text' && bodies.length!==1) return result(false,'ambiguous_body');
      rows.push({kind,message_id:node.getAttribute('data-fixture-mid'),published_at:node.getAttribute('data-fixture-time'),text:kind==='text'?bodies[0].textContent:null});
    }
    return result(true,'snapshot',{rows});
  }
  return Object.freeze({create,readFixture,utc,validateSaved,IDS});
});
