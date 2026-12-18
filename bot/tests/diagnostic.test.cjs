const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../src/webk-diagnostic.user.js'), 'utf8');

function setup({ approved = true, origin = 'https://web.telegram.org', pathname = '/k/', failure = false } = {}) {
  const menus = [];
  const queries = [];
  const alerts = [];
  const copies = [];
  vm.runInNewContext(script, {
    location: { origin, pathname },
    document: {
      readyState: 'complete',
      querySelectorAll(selector) {
        queries.push(selector);
        if (failure && selector === '.bubbles time') throw Error('synthetic error detail');
        return { length: selector === '.bubbles .bubble' ? 3 : 1 };
      }
    },
    window: { confirm: () => approved, alert: (message) => alerts.push(message) },
    GM_registerMenuCommand: (name, action) => menus.push({ name, action }),
    GM_setClipboard: (text) => copies.push(text)
  });
  return { menus, queries, alerts, copies };
}

test('startup registers commands without querying the DOM or copying data', () => {
  const r = setup();
  assert.equal(r.menus.length, 2);
  assert.equal(r.queries.length, 0);
  assert.equal(r.copies.length, 0);
});

test('wrong origin or client registers no commands', () => {
  assert.equal(setup({ origin: 'https://example.com' }).menus.length, 0);
  assert.equal(setup({ pathname: '/a/' }).menus.length, 0);
});

test('cancelled confirmation performs no queries', () => {
  const r = setup({ approved: false });
  r.menus[0].action();
  r.menus[1].action();
  assert.equal(r.queries.length, 0);
  assert.equal(r.copies.length, 0);
});

test('copy before capture does not copy', () => {
  const r = setup();
  r.menus[1].action();
  assert.equal(r.copies.length, 0);
});

test('capture explicitly returns structural counts, with no copy until requested', () => {
  const r = setup();
  r.menus[0].action();
  assert.equal(r.queries.length, 6);
  assert.equal(r.copies.length, 0);
  r.menus[1].action();
  const report = JSON.parse(r.copies[0]);
  assert.equal(report.client, 'web-k');
  assert.equal(report.schema_version, 1);
  assert.equal(report.selectors.find(x => x.label === 'message_nodes').count, 3);
  assert.deepEqual(Object.keys(report).sort(), ['captured_at','client','ready_state','schema_version','script_version','selectors']);
  assert.ok(report.selectors.every(x => Object.keys(x).sort().join(',') === 'count,label,selector'));
});

test('selector failure is sanitized, not mistaken for a zero count', () => {
  const r = setup({ failure: true });
  r.menus[0].action();
  r.menus[1].action();
  const report = JSON.parse(r.copies[0]);
  const last = report.selectors.at(-1);
  assert.equal(last.count, null);
  assert.equal(last.error, 'selector_error');
  assert.ok(!r.copies[0].includes('synthetic error detail'));
});
