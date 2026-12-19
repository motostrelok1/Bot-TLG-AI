/* Stage 7: synthetic offline transfer only. Shared batch/receipt validation. */
(function(factory){
  'use strict';
  if(typeof module==='object'&&module.exports)module.exports=factory(require('./fixture-events.js'));
  else if(typeof window!=='undefined'&&((window.location.protocol==='file:'&&window.location.pathname.endsWith('/fixtures/monitor.html'))||(window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html')))
    window.FixtureOutbox=factory(window.FixtureEvents);
})(function(Events){
  'use strict';
  const VERSION=1;
  const key=e=>JSON.stringify([e.source_id,e.message_id]);
  const batchId=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
  const fields=['source_id','message_id','published_at','received_at','text','author_id','author_name','username','message_url'];
  const exact=(obj,keys)=>!!obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
  function validateEvents(events){
    if(!Array.isArray(events)||events.length<1||!events.every(e=>exact(e,fields)))throw Error('invalid_batch');
    try{return Events.validateSaved(events);}catch{throw Error('invalid_batch');}
  }
  async function digest(events){
    const bytes=new TextEncoder().encode(JSON.stringify(validateEvents(events)));
    const hash=await globalThis.crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
  }
  function validateReceipt(receipt,active,events){
    if(!exact(receipt,['version','batch_id','sha256','results'])||receipt.version!==VERSION||
      !batchId(receipt.batch_id)||receipt.batch_id!==active.id||
      typeof receipt.sha256!=='string'||!/^[0-9a-f]{64}$/.test(receipt.sha256)||
      !Array.isArray(receipt.results)||receipt.results.length!==events.length)throw Error('invalid_receipt');
    const expected=new Set(events.map(key)),seen=new Set();
    for(const r of receipt.results){
      if(!exact(r,['source_id','message_id','status'])||!['verified','missing','conflict','job_missing','job_blocked','unconfirmed'].includes(r.status))throw Error('invalid_receipt');
      const k=key(r);
      if(!expected.has(k)||seen.has(k))throw Error('invalid_receipt');
      seen.add(k);
    }
    return receipt.results.every(r=>r.status==='verified');
  }
  return Object.freeze({VERSION,key,batchId,validateEvents,digest,validateReceipt});
});
