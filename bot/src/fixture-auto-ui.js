(function(){
'use strict';
if(window.location.origin!=='http://127.0.0.1:8765'||window.location.pathname!=='/fixtures/monitor-auto.html')return;
const $=id=>document.getElementById(id),fixture=$('fixture'),rows=$('rows'),header=$('header'),panel=$('panel'),scenario=$('scenario');
if(fixture?.getAttribute('data-fixture-root')!=='bot-monitor-auto-v1')return;
const names={'fixture-1':'Канал А','fixture-2':'Канал Б','fixture-3':'Канал В'};
const fields=['maxCycles','intervalMs','cycleDelayMs','timeoutMs','loadMs'],checks=Array.from($('allow').querySelectorAll('input'));
const hidden=()=>document.visibilityState==='hidden';
let store=null,runner=null,transport=null,busy=false,clicks=0,logs=[],timer=null,config=FixtureMonitor.defaults(),storageBroken=false,transferBusy=false,round=0,owned=false,releaseLock=null,departed=false,manualVerified=null;
const lockName="bot-tlg-ai:synthetic-monitor-auto:owner";
function transferStatus(message,tone=''){$('transfer-status').textContent=message;$('transfer-status').dataset.tone=tone;}
function refreshTransfer(){
  const snapshot=store?.snapshot(),t=transport?.snapshot();
  $('outbox-pending').textContent=snapshot?.queued.length??'—';
  $('outbox-confirmed').textContent=snapshot?.confirmed.length??'—';
  $('outbox-batch').textContent=snapshot?.active?.keys.length??0;
  $('workspace').textContent='Тестовая БД: '+(snapshot?.workspace_id??'не привязана');
  $('send-posts').textContent=t?.metrics.postAttempts??0;
  $('send-retries').textContent=t?.metrics.retryAttempts??0;
  $('send-verified-batches').textContent=t?.metrics.verifiedBatches??0;
  $('send-verified-events').textContent=t?.metrics.verifiedEvents??0;
  $('transfer-log').textContent=t?.journal.map(e=>JSON.stringify(e)).join('\n')||'—';
  $('send-attempt').textContent=(t?.attempt??0)+' / 5';
  $('send-next').textContent=t?.nextAt?new Date(t.nextAt).toLocaleTimeString('ru-RU'):'—';
  const verified=[t?.lastVerified,manualVerified].filter(Boolean).sort().at(-1);
  $('send-last').textContent=verified?new Date(verified).toLocaleTimeString('ru-RU'):'—';
  $('export-batch').textContent=snapshot?.active?'Скачать тот же пакет':'Скачать пакет JSON';
  const inactive=!owned||departed||hidden()||storageBroken||transferBusy||!store;
  const active=t?.armed||t?.inFlight;
  $('token').disabled=inactive||active||!t?.canConnect;
  $('send-interval').disabled=inactive||active||t?.phase==='paused'||!t?.connected||t?.blocked;
  $('connect').disabled=inactive||active||!t?.canConnect;
  $('send-start').disabled=inactive||active||!t?.connected||t?.blocked||t?.phase==='paused';
  $('send-pause').disabled=!owned||departed||!t?.armed;
  $('send-resume').disabled=inactive||active||!t?.connected||t?.phase!=='paused';
  $('send-stop').disabled=!owned||departed||(!active&&t?.phase!=='paused'&&t?.phase!=='error');
  $('export-batch').disabled=inactive||busy||active||!snapshot?.queued.length;
  $('receipt-file').disabled=inactive||busy||active||!snapshot?.active||!snapshot?.workspace_id;
}
const phases={disconnected:'Не подключено.',connecting:'Проверка подключения…',ready:'Подключено. Передача остановлена.',sending:'Отправка активного пакета…',waiting:'Передача включена. Ожидание очереди или повтора.',paused:'Передача на паузе. Продолжение вручную.',error:'Передача остановлена из-за ошибки.'};
function onTransport(t){
  if(t.blocked&&busy)runner?.stop();
  if(t.blocked&&FixtureAutoTransfer.STORAGE_ERRORS.has(t.lastError))storageBroken=true;
  let msg=phases[t.phase]||t.phase;
  if(t.partial)msg+=' Частичная квитанция: '+t.partial.verified+' из '+t.partial.total+'. Весь пакет сохранён.';
  if(t.lastError)msg+=' Код: '+t.lastError+'.';
  if(t.inFlight&&!t.armed&&t.phase!=='connecting')msg+=' Ожидается завершение локальной операции.';
  transferStatus(msg,t.phase==='error'?'error':t.phase==='ready'?'ok':'');
  controls();
}
function transferError(e){
  if(FixtureAutoTransfer.STORAGE_ERRORS.has(e?.message)){
    storageBroken=true;transport?.disconnect();transferStatus('Хранилище не подтверждено. Обнови страницу и повтори проверку квитанции.','error');
  }else transferStatus('Операция не подтверждена: '+(e?.message==='receipt_digest_mismatch'?'содержимое пакета не совпадает':'файл или состояние не подходят')+'. Очередь не очищена.','error');
}
function status(message,tone=''){$('status').textContent=message;$('status').dataset.tone=tone;}
function log(e){logs.push(JSON.stringify(e));if(logs.length>300)logs.shift();$('log').textContent=logs.join('\n');$('log').scrollTop=$('log').scrollHeight;}
function stopTimer(){if(timer!==null)clearTimeout(timer);timer=null;}
function readSettings(){
  const out={ids:checks.filter(x=>x.checked).map(x=>x.value)};
  for(const key of fields){const val=$(key).value;out[key]=val.trim()===''?NaN:key==='maxCycles'?Number(val):Math.round(Number(val)*1000);}
  return FixtureMonitor.validateSettings(out);
}
function restoreFields(settings){
  config=settings;checks.forEach(c=>c.checked=settings.ids.includes(c.value));
  fields.forEach(k=>$(k).value=String(k==='maxCycles'?settings[k]:settings[k]/1000));
}
function init(){
  try {
    if(!owned||departed)return;
    store=FixtureMonitor.createStore(window.localStorage,{auto:true});
    transport=FixtureAutoTransfer.create(store,{visible:()=>!hidden(),owned:()=>owned&&!departed&&!storageBroken,onChange:onTransport});
    $('token').value='';
    const saved=store.snapshot();restoreFields(saved.settings);
    $('saved_count').textContent=saved.saved.length;
    $('storage-status').textContent='Хранилище: '+saved.saved.length+' тестовых сообщений. Очередь отдельна от file-панели.';
    storageBroken=false;$('send-interval').value=String(saved.interval);transferStatus(saved.active?'Активный пакет восстановлен. Подключи тот же MVP и начни передачу вручную.':'Не подключено.');status('Остановлено. Выбери каналы и нажми «Старт».');
  }catch(e){
    store=null;transport=null;storageBroken=true;restoreFields(FixtureMonitor.defaults());
    $('saved_count').textContent='—';$('storage-status').textContent='Хранилище не открыто.';
    status(e.message==='invalid_state'?'Локальные данные повреждены. Очисти их перед запуском.':'Локальное хранилище недоступно. Запуск заблокирован.','error');
  }
  controls();
}
function controls(){
  const state=runner?.snapshot().state??'idle';
  const t=transport?.snapshot();
  for(const el of [...checks,...fields.map($),scenario])el.disabled=busy||!owned||departed||t?.blocked;
  $('start').disabled=!owned||departed||busy||transferBusy||storageBroken||hidden()||t?.blocked;
  $('pause').disabled=!busy||state!=='running';
  $('resume').disabled=!busy||hidden()||!['paused','pausing'].includes(state);
  $('stop').disabled=!busy||!['running','paused','pausing'].includes(state);
  $('clear').disabled=!owned||departed||hidden()||busy||transferBusy||t?.armed||t?.inFlight;refreshTransfer();
}
const sample=(id,text,time='2026-12-18T15:00:00+03:00',kind='text')=>({id,text,time,kind});
function samples(id){
  if(scenario.value==='stream')return FixtureMonitor.streamRows(round).map(x=>({id:x.message_id,text:x.text,time:x.published_at,kind:x.kind}));
  const first=sample('001','Ищу мастера по ремонту стиральной машины в Москве.');
  const second=sample('002','Холодильник не охлаждает. Нужна диагностика.','2026-12-18T12:05:00Z');
  const third=sample('005','Нужен ремонт посудомоечной машины.','2026-12-18T12:15:00Z');
  const extra=[sample('003','Дата публикации',null,'service'),sample('004','Фотография без подписи',null,'media')];
  if(scenario.value==='updated')return [first,{...second,text:second.text+' Сегодня.'},third,...extra];
  if(scenario.value==='partial')return [first];
  if(id==='fixture-2'&&scenario.value==='invalid')return [first,{...second,time:'2026-02-30T00:00:00Z'}];
  if(id==='fixture-2'&&scenario.value==='conflict')return [first,{...first,text:'Противоречащий дубликат'}];
  return [first,second,{...first},...extra];
}
function showView(id,ready=true){
  for(const row of rows.querySelectorAll('[data-fixture-row]'))row.classList.toggle('active',row.getAttribute('data-fixture-peer-id')===id);
  header.textContent=names[id];header.setAttribute('data-fixture-peer-id',id);header.setAttribute('data-fixture-source',FixtureMonitor.source[id]);
  panel.setAttribute('data-fixture-peer-id',id);panel.setAttribute('data-fixture-source',FixtureMonitor.source[id]);panel.setAttribute('data-fixture-ready',String(ready));
  panel.replaceChildren();
  if(!ready){panel.textContent='Загрузка…';return;}
  for(const item of samples(id)){
    const el=document.createElement('div');el.className='post';el.setAttribute('data-fixture-message','');el.setAttribute('data-fixture-kind',item.kind);el.setAttribute('data-fixture-mid',item.id);
    if(item.time)el.setAttribute('data-fixture-time',item.time);
    const meta=document.createElement('small');meta.textContent='ID '+item.id+' · '+(item.time||item.kind);
    const body=document.createElement('div');body.textContent=item.text;if(item.kind==='text'&&!(id==='fixture-2'&&scenario.value==='dom'&&item.id==='001'))body.setAttribute('data-fixture-text','');
    el.append(meta,body);panel.append(el);
  }
}
for(const id of FixtureMonitor.IDS){
  const row=document.createElement('button');row.type='button';row.className='channel';row.textContent=names[id];
  row.setAttribute('data-fixture-row','');row.setAttribute('data-fixture-peer-id',id);row.setAttribute('data-fixture-kind','channel');
  row.addEventListener('click',e=>{
    if(e.isTrusted||!busy)return;
    stopTimer();clicks++;$('clicks').textContent=clicks;
    if(id==='fixture-2'&&scenario.value==='wrong'){showView('fixture-3');return;}
    if(id==='fixture-2'&&scenario.value==='timeout'){showView(id,false);return;}
    if(config.loadMs===0){showView(id);return;}
    showView(id,false);timer=setTimeout(()=>{timer=null;showView(id);},config.loadMs);
  });
  rows.append(row);
}
function render(s){
  $('cycles').textContent=s.cycles+' / '+s.maxCycles;$('steps').textContent=s.steps;
  for(const key of ['new_count','already_saved','saved_count','edited_count','missing_count'])$(key).textContent=s[key];
  $('events').textContent=JSON.stringify(s.lastBatch?.events??[],null,2);
  $('elapsed_ms').textContent=(s.elapsed_ms/1000).toFixed(1);
  $('step_avg_ms').textContent=s.step_avg_ms;$('step_max_ms').textContent=s.step_max_ms;
}
function onEvent(e){
  log(e);
  if(!runner)return;
  if(e.code==='cycle_completed'&&scenario.value==='stream'&&e.cycles<e.maxCycles){
    round=e.cycles;
    // Simulated arrivals occur on the next fixture snapshot, including a one-channel run.
    const current=panel.getAttribute('data-fixture-peer-id');
    if(FixtureMonitor.IDS.includes(current))showView(current);
  }
  render(runner.snapshot());controls();
  const messages={running:'Обход выполняется',paused:'Пауза: обход приостановлен',pausing:'Пауза после текущего шага',stopping:'Остановка…',stopped:'Остановлено',completed:'Все циклы завершены',error:'Обход остановлен из-за ошибки'};
  if(e.code==='step_failed'){status('Ошибка: '+e.navigationCode,'error');return;}
  if(e.code==='messages_saved'){
    $('storage-status').textContent='Хранилище: '+e.saved_count+' тестовых сообщений.';
    status('Сообщения сохранены · '+e.source_id,'ok');return;
  }
  if(e.code==='state')status(messages[e.state]||e.state,e.state==='completed'?'ok':e.state==='error'?'error':'');
}
$('start').addEventListener('click',async()=>{
  if(!owned||departed||busy||transferBusy||storageBroken||!store||hidden()||transport?.snapshot().blocked)return;
  try {config=readSettings();}catch{status('Выбери 1–3 канала и проверь интервалы.','error');return;}
  clicks=0;round=0;logs=[];$('clicks').textContent='0';$('log').textContent='—';$('events').textContent='[]';stopTimer();showView('fixture-1');
  const chosen=scenario.value;
  // Fault injection affects the simulated save of B only, not settings or A.
  const activeStore=chosen==='storage'?{
    snapshot:()=>store.snapshot(),
    save(settings,records){
      if(records.some(r=>r.source_id==='fixture-webk-2')&&!store.snapshot().saved.some(r=>r.source_id==='fixture-webk-2'))throw new Error('simulated_storage_error');
      // Also fail on repeated reads of B when B had been stored before this run.
      if(panel.getAttribute('data-fixture-source')==='fixture-webk-2')throw new Error('simulated_storage_error');
      store.save(settings,records);
    }
  }:store;
  try{runner=FixtureMonitor.createRun(fixture,activeStore,config,{onEvent});}catch{status('Не удалось подготовить обход.','error');return;}
  busy=true;controls();
  const r=runner.start();
  if(!r.ok){busy=false;status('Ошибка: '+r.code,'error');log({code:r.code});render(runner.snapshot());
    if(r.code==='storage_failed'){storageBroken=true;transport?.disconnect();$('storage-status').textContent='Запись не подтверждена. Обнови эту страницу перед повторным запуском.';}
    controls();return;}
  await runner.done();stopTimer();busy=false;
  const end=runner.snapshot();render(end);controls();
  $('storage-status').textContent='Хранилище: '+store.snapshot().saved.length+' тестовых сообщений.';
  log({code:'run_summary',state:end.state,steps:end.steps,cycles:end.cycles,new_count:end.new_count,
    already_saved:end.already_saved,edited_count:end.edited_count,missing_count:end.missing_count,
    saved_count:end.saved_count,elapsed_ms:end.elapsed_ms,measured_steps:end.measured_steps,
    step_avg_ms:end.step_avg_ms,step_max_ms:end.step_max_ms});
  if(end.state==='error'){
    status('Ошибка: '+(end.lastCode||'run_error')+'. Обход остановлен.','error');
    if(end.lastCode==='storage_failed'){
      storageBroken=true;transport?.disconnect();
      $('storage-status').textContent='Последнее подтверждённое число: '+end.saved_count+'. Обнови эту страницу для сверки хранилища перед повторным запуском.';
      controls();
    }
  }
  else status(end.state==='completed'?'Все циклы завершены.':'Остановлено.',end.state==='completed'?'ok':'');
});
$('pause').addEventListener('click',()=>runner?.pause());
$('resume').addEventListener('click',()=>{if(!hidden())runner?.resume();});
$('stop').addEventListener('click',()=>runner?.stop());
$('clear').addEventListener('click',()=>{
  if(!owned||departed||hidden()||busy||transferBusy||transport?.snapshot().armed||transport?.snapshot().inFlight||!window.confirm('Удалить все локальные тестовые сообщения, настройки, привязку к БД и очередь, включая неподтверждённые пакеты? База MVP не очищается. Для независимого теста нужен новый каталог БД.'))return;
  transport?.disconnect();
  try{FixtureMonitor.clearStore(window.localStorage,{auto:true});manualVerified=null;runner=null;logs=[];$('log').textContent='—';$('events').textContent='[]';$('cycles').textContent='0 / 0';for(const k of ['steps','clicks','new_count','already_saved','edited_count','missing_count','elapsed_ms','step_avg_ms','step_max_ms'])$(k).textContent='0';scenario.value='normal';round=0;showView('fixture-1');init();}
  catch{storageBroken=true;status('Не удалось подтвердить очистку. Обнови страницу.','error');controls();}
});
// Explicit user-controlled transport and offline fallback.
$('connect').addEventListener('click',async()=>{
  if(!owned||departed||hidden()||storageBroken||transferBusy||!transport)return;
  const token=$('token').value.trim();$('token').value='';
  if(!/^[0-9a-f]{64}$/.test(token)){transferStatus('Введи 64-символьный токен из локальной консоли.','error');return;}
  await transport.connect(token);controls();
});
$('send-start').addEventListener('click',()=>{if(!transferBusy)transport?.start(Number($('send-interval').value));});
$('send-pause').addEventListener('click',()=>transport?.pause());
$('send-resume').addEventListener('click',()=>{if(!transferBusy)transport?.resume();});
$('send-stop').addEventListener('click',()=>transport?.stop());
function manualAllowed(){
  const t=transport?.snapshot();
  return owned&&!departed&&!hidden()&&!busy&&!transferBusy&&!storageBroken&&!t?.armed&&!t?.inFlight&&!!store;
}
function confirmOffline(){
  return manualAllowed()&&window.confirm('Подтверди: сервер-посредник остановлен (Ctrl+C) и дочерний импорт завершён. Не выполняй ручной импорт при работающем сервере. Для резервного обмена используй тот же workspace.');
}
$('export-batch').addEventListener('click',()=>{
  if(!store?.snapshot().queued.length||!confirmOffline())return;
  try{
    const existing=store.currentBatch();
    const batch=store.prepareBatch(existing?.id??window.crypto.randomUUID());
    const url=window.URL.createObjectURL(new window.Blob([JSON.stringify(batch.events,null,2)],{type:'application/json'}));
    try{
      const anchor=document.createElement('a');anchor.href=url;anchor.download='bot-batch-'+batch.id+'.json';
      document.body.append(anchor);anchor.click();anchor.remove();
    }finally{setTimeout(()=>window.URL.revokeObjectURL(url),1000);}
    transferStatus('Пакет '+batch.id+' подготовлен: '+batch.events.length+' событий. Ожидается квитанция MVP.');
  }catch(e){transferError(e);}
  controls();
});
$('receipt-file').addEventListener('change',async()=>{
  const input=$('receipt-file'),file=input.files?.[0];input.value='';
  if(!file||!store?.currentBatch()||!store.snapshot().workspace_id||!confirmOffline())return;
  transferBusy=true;controls();
  try{
    if(file.size>500000)throw Error('invalid_receipt');
    const receipt=FixtureAutoTransfer.decodeReply(await file.arrayBuffer());
    const result=await FixtureAutoTransfer.applyEnvelope(store,receipt,{accept:()=>owned&&!departed&&!hidden()&&!storageBroken&&transferBusy});
    if(result.ok){manualVerified=new Date().toISOString();transferStatus('MVP подтвердил '+result.total+' событий. Пакет закрыт.','ok');}
    else transferStatus('Частичная квитанция: '+result.verified+' из '+result.total+'. Весь пакет остаётся в очереди. Повтори импорт.','error');
  }catch(e){transferError(e);}
  finally{transferBusy=false;controls();}
});
scenario.addEventListener('change',()=>{if(!busy&&owned&&!departed){round=0;stopTimer();showView('fixture-1');}});
// Local fixtures need no network; connectivity is informational only.
function networkStatus(){
  const offline=window.navigator?.onLine===false;
  $('network-status').textContent=offline?'Браузер сообщает об отключении сети. Доступность локального MVP проверяется отдельно.':'Только локальный обмен с 127.0.0.1:8765.';
  return offline;
}
window.addEventListener('offline',()=>{networkStatus();log({code:'network_offline'});});
window.addEventListener('online',()=>{networkStatus();log({code:'network_online'});});
document.addEventListener('visibilitychange',()=>{
  if(hidden())transport?.pause();
  if(busy&&hidden()&&runner?.snapshot().state==='running'){
    log({code:'background_pause'});runner.pause();
  }else if(busy&&!hidden()){log({code:'foreground_manual_resume'});}
  controls();
});
window.addEventListener('storage',e=>{
  if(owned&&(e.key===FixtureMonitor.AUTO_KEY||e.key===null)){
    storageBroken=true;transport?.disconnect();runner?.stop();status('Данные изменены другим процессом. Обнови страницу перед продолжением.','error');controls();
  }
});
window.addEventListener('pagehide',()=>{
  departed=true;owned=false;transport?.disconnect();runner?.stop();stopTimer();releaseLock?.();controls();
});
window.addEventListener('pageshow',e=>{if(e.persisted){status('Вкладка восстановлена из кеша. Обнови страницу для новой блокировки.','error');controls();}});
async function acquire(){
  if(!window.navigator?.locks?.request){status('Блокировка единственной вкладки недоступна. Запуск запрещён.','error');controls();return;}
  try{
    await window.navigator.locks.request(lockName,{mode:'exclusive',ifAvailable:true},lock=>{
      if(!lock||departed){status('Другая вкладка владеет панелью. Закрой её и обнови эту страницу.','error');controls();return;}
      owned=true;showView('fixture-1');init();networkStatus();
      return new Promise(resolve=>{releaseLock=resolve;});
    });
  }catch{owned=false;status('Не удалось получить блокировку вкладки. Запуск запрещён.','error');controls();}
}
showView('fixture-1');controls();networkStatus();acquire();
})();
