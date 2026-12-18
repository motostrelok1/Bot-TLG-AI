import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateConfig, type Config } from '../src/config/config.ts';
import { Store } from '../src/storage/store.ts';
import { normalizeEvent } from '../src/sources/event.ts';
import { ingestFixture } from '../src/sources/fixture.ts';
import { TelegramTestSource, botApi, TEST_PREFIX, type BotCall } from '../src/sources/telegram-test.ts';

const raw = () => JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
const fixtureConfig = () => validateConfig(raw());
const event = (source_id='fixture-1', message_id='1', text='Москва, стиралка не сливает воду') => ({
  source_id, message_id, text, published_at:'2026-12-18T10:00:00Z', received_at:'2026-12-18T10:00:03Z'
});
const telegramConfig = (): Config => {
  const x = raw();
  x.mode = 'telegram_test';
  x.settings.retention_days = 7;
  x.sources = [
    {id:'test-1',kind:'telegram_test',enabled:true,permission_status:'allowed',permission_reference:'local-synthetic-test',chat_id:'-1001234567890',synthetic_only:true},
    {id:'test-2',kind:'telegram_test',enabled:true,permission_status:'allowed',permission_reference:'local-synthetic-test',chat_id:'-1001234567891',synthetic_only:true}
  ];
  return validateConfig(x);
};
function tempDB() {
  const dir = mkdtempSync(join(tmpdir(),'mvp-stage1-'));
  return { path: join(dir,'test.sqlite'), cleanup: () => rmSync(dir,{recursive:true,force:true}) };
}
function inspect(path:string, query:string) {
  const db=new DatabaseSync(path);
  try { return db.prepare(query).all(); } finally { db.close(); }
}
function mockTelegram(batch: unknown[], calls: Array<{method:string;body:Record<string,unknown>}>, errorMethod?: string): BotCall {
  return async (method, body) => {
    calls.push({method,body});
    if(method===errorMethod) throw new Error('simulated failure');
    if(method==='getMe') return {id:42,is_bot:true};
    if(method==='getChat') return {id:Number(body.chat_id),type:'channel'};
    if(method==='getChatMember') return {status:'administrator',user:{id:42,is_bot:true}};
    return structuredClone(batch);
  };
}
const post = (update_id:number, chat_id:number, message_id:number, text:string) => ({
  update_id, channel_post:{message_id,chat:{id:chat_id,type:'channel'},date:1766052000,text,author_signature:'not collected',from:{id:77,first_name:'synthetic'}}
});

test('stage 1 config: 280 markers, mock and zero budget, at most 3 sources', () => {
  const c=fixtureConfig();
  assert.equal(c.profile.markers.length,280); assert.equal(c.profile.stop_words.length,6);
  assert.equal(c.ai.mode,'mock'); assert.equal(c.ai.monthly_limit_rub,0);
  for(const field of ['live','api']) {const x=raw();x.ai.mode=field;assert.throws(()=>validateConfig(x));}
  const x=raw();x.ai.monthly_limit_rub=-1;assert.throws(()=>validateConfig(x));
  x.ai.monthly_limit_rub=500;assert.throws(()=>validateConfig(x));
  const y=raw();y.sources=[...Array(4)].map((_,i)=>({id:'fixture-'+i,kind:'fixture',enabled:true}));assert.throws(()=>validateConfig(y));
});
test('T02: duplicate within source yields exactly one original and one job', () => {
  const db=tempDB(); const store=new Store(db.path,fixtureConfig());
  try {
    assert.equal(store.ingest(event()),'inserted');
    assert.equal(store.ingest(event('fixture-1','1','changed text')),'duplicate');
    assert.deepEqual(store.stats(),{messages:1,jobs:{pending:1}});
    assert.equal(inspect(db.path,'SELECT text,profile_version FROM messages')[0].text,event().text);
    assert.equal(inspect(db.path,'SELECT profile_version FROM messages')[0].profile_version,fixtureConfig().profile.version);
  } finally {store.close();db.cleanup();}
});
test('T03: identical message ID from two sources is independent', () => {
  const x=raw(); x.sources.push({id:'fixture-2',kind:'fixture',enabled:true});
  const s=new Store(':memory:',validateConfig(x));
  try { assert.equal(s.ingest(event('fixture-1')),'inserted');assert.equal(s.ingest(event('fixture-2')),'inserted');assert.deepEqual(s.stats(),{messages:2,jobs:{pending:2}}); } finally {s.close();}
});
test('T04: committed event and interrupted local job recovered across reopen', () => {
  const db=tempDB(); let s=new Store(db.path,fixtureConfig());
  try {
    assert.equal(s.ingest(event()),'inserted');
    const job=s.claimNext(); assert.ok(job); assert.equal(job?.attempts,1); assert.equal(s.claimNext(),undefined);
    s.close(); s=new Store(db.path,fixtureConfig());
    assert.deepEqual(s.stats(),{messages:1,jobs:{pending:1}});
    const recovered=s.claimNext(); assert.equal(recovered?.id,job?.id); assert.equal(recovered?.attempts,2); assert.equal(s.ingest(event()),'duplicate');
  } finally {s.close();db.cleanup();}
});
test('T05: pause blocks ingestion and claims; resuming requeues only paused local jobs', () => {
  const c=fixtureConfig(),s=new Store(':memory:',c);
  try {s.ingest(event());s.applyConfig({...c,settings:{...c.settings,paused:true}});
    assert.equal(s.ingest(event('fixture-1','2')),'paused');assert.equal(s.claimNext(),undefined);assert.deepEqual(s.stats(),{messages:1,jobs:{paused:1}});
    s.applyConfig(c);assert.deepEqual(s.stats(),{messages:1,jobs:{pending:1}});
  } finally {s.close();}
});
test('T05: revocation/disable stops queued and running work; re-enable requires explicit review', () => {
  const c=fixtureConfig(),s=new Store(':memory:',c);
  try {s.ingest(event());s.claimNext();s.ingest(event('fixture-1','2'));
    s.applyConfig({...c,sources:c.sources.map(v=>({...v,permission_status:'blocked'}))});
    assert.equal(s.ingest(event('fixture-1','3')),'blocked_permission');assert.equal(s.claimNext(),undefined);
    assert.deepEqual(s.stats(),{messages:2,jobs:{blocked_permission:2}});
    s.applyConfig(c);assert.equal(s.claimNext(),undefined);assert.equal(s.ingest(event('fixture-1','3')),'inserted');
    s.applyConfig({...c,sources:c.sources.map(v=>({...v,enabled:false}))});assert.deepEqual(s.stats(),{messages:3,jobs:{blocked_permission:3}});
  } finally {s.close();}
});
test('T00 unknown/blocked source omitted before content storage; invalid event rejected', () => {
  const s=new Store(':memory:',fixtureConfig());
  try {
    assert.equal(s.ingest(event('unknown')),'blocked_permission');
    assert.equal(s.ingest({...event(),text:'  '}),'invalid'); assert.equal(s.ingest({...event(),published_at:'2026-02-30T00:00:00Z'}),'invalid');
    assert.equal(s.ingest({...event(),author_name:'not permitted'}),'invalid');assert.deepEqual(s.stats(),{messages:0,jobs:{}});
    assert.equal(normalizeEvent(event()).published_at,'2026-12-18T10:00:00.000Z');
  } finally {s.close();}
});
test('message and queue are atomic if creating job fails', () => {
  const db=tempDB();const s=new Store(db.path,fixtureConfig()),other=new DatabaseSync(db.path);
  try {
    other.exec("CREATE TRIGGER fail_job BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(()=>s.ingest(event()));assert.deepEqual(s.stats(),{messages:0,jobs:{}});
    other.exec('DROP TRIGGER fail_job');assert.equal(s.ingest(event()),'inserted');
    assert.deepEqual(s.stats(),{messages:1,jobs:{pending:1}});
  } finally {other.close();s.close();db.cleanup();}
});
test('fixture CLI source: every original saved, repeated input idempotent', () => {
  const s=new Store(':memory:',fixtureConfig());
  try {
    const fixture=new URL('./fixtures/messages.json',import.meta.url);
    assert.deepEqual(ingestFixture(s,fixture.pathname),{inserted:4,duplicate:1,blocked_permission:0,paused:0,invalid:0,ignored:0});
    assert.equal(ingestFixture(s,fixture.pathname).duplicate,5);assert.deepEqual(s.stats(),{messages:4,jobs:{pending:4}});
  } finally {s.close();}
});
test('unsafe Telegram config / unconfirmed invocation fail closed without calls', async () => {
  const c=telegramConfig(),s=new Store(':memory:',c),calls: Array<{method:string;body:Record<string,unknown>}>=[];
  try {
    assert.throws(()=>new TelegramTestSource(c,s,mockTelegram([],calls),false));
    const source=new TelegramTestSource(c,s,mockTelegram([],calls),true);
    await assert.rejects(()=>source.pollOnce());assert.equal(calls.length,0);
    const x=raw();x.mode='telegram_test';x.sources=telegramConfig().sources;x.settings.retention_days=null;assert.throws(()=>validateConfig(x));
    x.settings.retention_days=7;x.sources[0].synthetic_only=false;assert.throws(()=>validateConfig(x));
  } finally {s.close();}
});
test('Telegram test access rejection does not poll', async () => {
  const c=telegramConfig(),s=new Store(':memory:',c),calls: Array<{method:string;body:Record<string,unknown>}>=[];
  try {
    const api=mockTelegram([],calls,'getChatMember');
    const source=new TelegramTestSource(c,s,api,true);
    await assert.rejects(()=>source.checkAccess());await assert.rejects(()=>source.pollOnce());
    assert.ok(!calls.some(x=>x.method==='getUpdates'));
  } finally {s.close();}
});
test('Telegram offline adapter: allowlist, prefix, channel separation, cursor/restart, no metadata', async () => {
  const db=tempDB(),c=telegramConfig(),calls: Array<{method:string;body:Record<string,unknown>}>=[];
  let s=new Store(db.path,c);
  const batch=[
    post(11,-1001234567890,1,TEST_PREFIX+' Стиралка сломалась'),
    post(12,-1001234567891,1,TEST_PREFIX+' Холодильник не морозит'),
    post(13,-1001234567890,2,'not marked synthetic'),
    post(14,-1001234567899,5,TEST_PREFIX+' unknown source'),
    {update_id:15,message:{text:'ignored private message'}},
    post(16,-1001234567890,1,TEST_PREFIX+' duplicate')
  ];
  try {
    const source=new TelegramTestSource(c,s,mockTelegram(batch,calls),true);
    await source.checkAccess();const counts=await source.pollOnce();
    assert.deepEqual(counts,{inserted:2,duplicate:1,blocked_permission:0,paused:0,invalid:0,ignored:3});
    assert.deepEqual(s.stats(),{messages:2,jobs:{pending:2}});assert.equal(s.getCursor('telegram-test:42'),17);
    const rows=inspect(db.path,'SELECT author_id,author_name,username,message_url FROM messages');
    assert.ok(rows.every(r=>Object.values(r).every(v=>v===null)));
    s.close();s=new Store(db.path,c);
    const second=new TelegramTestSource(c,s,mockTelegram([],calls),true);
    await second.checkAccess();await second.pollOnce();
    const last=calls.findLast(v=>v.method==='getUpdates');assert.equal(last?.body.offset,17);
    assert.deepEqual(last?.body.allowed_updates,['channel_post']);assert.deepEqual(s.stats(),{messages:2,jobs:{pending:2}});
  } finally {s.close();db.cleanup();}
});
test('Telegram invalid batch and DB failure leave cursor unchanged', async () => {
  const db=tempDB(),c=telegramConfig(),s=new Store(db.path,c),calls: Array<{method:string;body:Record<string,unknown>}>=[];
  const other=new DatabaseSync(db.path);
  try {
    let source=new TelegramTestSource(c,s,mockTelegram([{update_id:'bad'}],calls),true);
    await source.checkAccess();await assert.rejects(()=>source.pollOnce());assert.equal(s.getCursor('telegram-test:42'),null);
    other.exec("CREATE TRIGGER fail_job BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    source=new TelegramTestSource(c,s,mockTelegram([post(91,-1001234567890,1,TEST_PREFIX+' test')],calls),true);
    await source.checkAccess();await assert.rejects(()=>source.pollOnce());assert.equal(s.getCursor('telegram-test:42'),null);assert.equal(s.stats().messages,0);
  } finally {other.close();s.close();db.cleanup();}
});
test('Telegram channel binding cannot silently change and retention cleans test rows', () => {
  const db=tempDB(),c=telegramConfig(),s=new Store(db.path,c);
  try {
    assert.equal(s.ingest(event('test-1')),'invalid');
    assert.equal(s.ingest(event('test-1','1',TEST_PREFIX+' test')),'inserted');
    assert.throws(()=>s.applyConfig({...c,sources:c.sources.map((v,i)=>i===0?{...v,chat_id:'-1001234567800'}:v)}));
    assert.equal(s.purgeExpired(Date.now()+8*86400000),1);assert.deepEqual(s.stats(),{messages:0,jobs:{}});
  } finally {s.close();db.cleanup();}
});
test('Bot HTTP adapter: no token or raw response leaks in failures, request body valid', async () => {
  const token='123:AAAAAAAAAAAAAAAAAAAAAAAA';
  const call=botApi(token,async (_url, options)=>{
    assert.equal(options?.method,'POST');assert.deepEqual(JSON.parse(String(options?.body)),{limit:1});
    return new Response(JSON.stringify({ok:false,description:token}),{status:400});
  });
  await assert.rejects(()=>call('getUpdates',{limit:1}),err=>err instanceof Error && !err.message.includes(token) && err.message.includes('400'));
});
