/* Offline integration verifier. Only generates synthetic data in a fresh temporary DB. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const Events = require('../src/fixture-events.js');

if (process.argv.length !== 3) {
  console.error('Usage: node bot/tools/check-mvp-contract.cjs <path-to-mvp-directory>');
  process.exit(2);
}
const mvp = path.resolve(process.argv[2]);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mvp-contract-'));
const configPath = path.join(temp, 'config.local.json');
const fixturePath = path.join(temp, 'events.local.json');
const dbPath = path.join(temp, 'test.sqlite');
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), 'utf8');
const keys = rows => rows.map(r => r.source_id + '/' + r.message_id).sort();
const checks = [];
const pass = name => checks.push(name);
const allowed = Events.IDS.slice(0, 2);

function run(config, fixture) {
  write(configPath, config);
  write(fixturePath, fixture);
  const proc = spawnSync(process.execPath, [path.join(mvp, 'src/main.ts'),
    '--config', configPath, '--fixture', fixturePath, '--db', dbPath],
    { cwd: mvp, encoding: 'utf8', timeout: 20000 });
  assert.equal(proc.status, 0, 'MVP fixture CLI failed (details omitted)');
  const result = JSON.parse(proc.stdout.trim());
  assert.equal(result.mode, 'fixture');
  return result;
}
function readDb() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      rows: db.prepare('SELECT source_id,message_id,published_at,received_at,text,author_id,author_name,username,message_url FROM messages').all(),
      jobs: db.prepare('SELECT count(*) AS n FROM jobs').get().n,
      orphanJobs: db.prepare('SELECT count(*) AS n FROM jobs j LEFT JOIN messages m ON m.id=j.message_id WHERE m.id IS NULL').get().n
    };
  } finally { db.close(); }
}

try {
  const config = JSON.parse(fs.readFileSync(path.join(mvp, 'config.example.json'), 'utf8'));
  config.mode = 'fixture';
  config.ai.mode = 'mock'; config.ai.monthly_limit_rub = 0; config.telegram.mode = 'mock';
  config.settings.paused = false;
  config.sources = allowed.map(id => ({ id, kind: 'fixture', enabled: true,
    permission_status: 'allowed', permission_reference: null, chat_id: null, synthetic_only: true }));
  const engine = Events.create(allowed, { now: () => '2026-12-19T12:01:00Z' });
  const rows = [
    {kind:'text',message_id:'001',published_at:'2026-12-19T15:00:00+03:00',text:'  Синтетика: нужен мастер по стиральной машине.  '},
    {kind:'text',message_id:'002',published_at:'2026-12-19T12:00:01Z',text:'Синтетика: холодильник не морозит.'},
    {kind:'service'}, {kind:'media',message_id:'003'}
  ];
  const events = [];
  for (const id of allowed) {
    const scan = engine.scan(id, rows);
    assert.equal(scan.ok, true);
    assert.equal(scan.batch.stats.new_count, 2);
    assert.equal(scan.batch.stats.skipped_service, 1);
    assert.equal(scan.batch.stats.skipped_media, 1);
    events.push(...scan.batch.events);
    assert.equal(engine.acknowledge(scan.batch.id).ok, true);
  }
  assert.equal(events.length, 4);
  assert.equal(events[0].published_at, '2026-12-19T12:00:00.000Z');
  assert.equal(events[0].received_at, '2026-12-19T12:01:00.000Z');
  assert.equal(events[0].message_id, '001');
  assert.equal(events[0].text, rows[0].text.trim());
  pass('bot event normalization and explicit local acknowledgement');
  let result = run(config, events);
  assert.equal(result.counts.inserted, 4);
  assert.equal(result.storage.messages, 4);
  let state = readDb();
  assert.deepEqual(keys(state.rows), keys(events));
  assert.equal(state.jobs, 4);
  assert.equal(state.orphanJobs, 0);
  for (const field of ['author_id','author_name','username','message_url']) assert.ok(state.rows.every(r => r[field] === null));
  pass('MVP CLI import and exact committed keys/jobs');
  result = run(config, events);
  assert.equal(result.counts.inserted, 0);
  assert.equal(result.counts.duplicate, 4);
  assert.equal(readDb().jobs, 4);
  pass('repeat after process restart does not duplicate');

  const changed = rows.map(r => r.message_id === '001' ? {...r,text:'Синтетика: исправленный текст.'} : r);
  const scanned = engine.scan(allowed[0], changed);
  assert.equal(scanned.batch.stats.edited_count, 1);
  assert.equal(scanned.batch.events.length, 0);
  assert.equal(engine.acknowledge(scanned.batch.id).ok, true);
  result = run(config,[{...events[0],text:changed[0].text}]);
  assert.equal(result.counts.duplicate, 1);
  assert.equal(readDb().rows.find(r=>r.source_id===allowed[0] && r.message_id==='001').text, events[0].text);
  pass('bot detects edits; MVP deliberately keeps first version');

  const fresh = {...events[0], message_id:'005'};
  result = run(config, [
    {...fresh,source_id:Events.IDS[2]},
    {...fresh,source_id:'fixture-1'},
    {...fresh,message_id:'bad id'},
    {...fresh,published_at:'2026-02-30T12:00:00Z'},
    {...fresh,text:' '},
    {...fresh,author_name:'Synthetic author'},
    fresh
  ]);
  assert.equal(result.counts.blocked_permission, 2);
  assert.equal(result.counts.invalid, 4);
  assert.equal(result.counts.inserted, 1);
  state = readDb();
  assert.deepEqual(keys(state.rows), keys([...events,fresh]));
  assert.equal(state.jobs, 5);
  pass('unlisted/incorrect IDs and invalid events rejected; mixed file is per-event, not atomic');

  const paused = {...config,settings:{...config.settings,paused:true}};
  result = run(paused,[{...fresh,message_id:'006'}]);
  assert.equal(result.counts.paused, 1);
  assert.equal(readDb().jobs, 5);
  pass('paused receiver does not accept new records');

  const blocked = {...config,sources:config.sources.map(s=>s.id===allowed[0]?{...s,permission_status:'blocked'}:s)};
  result = run(blocked,[{...fresh,message_id:'006'}]);
  assert.equal(result.counts.blocked_permission, 1);
  assert.equal(readDb().jobs, 5);
  pass('revoked source does not accept events');
  console.log(JSON.stringify({status:'PASS',checks:checks.length,details:checks,unique_messages:5,jobs:5}));
} catch (e) {
  // No fixture content, file paths or provider responses in logs.
  console.error(JSON.stringify({status:'FAIL',passed:checks.length,code:e?.code || 'check_failed'}));
  process.exitCode = 1;
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
