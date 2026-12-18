const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../src/webk-diagnostic.user.js'), 'utf8');

function element({ hidden = false, empty = false, displayNone = false, collapse = false } = {}) {
  return {
    style: { display: displayNone ? 'none' : 'block', visibility: hidden ? 'hidden' : collapse ? 'collapse' : 'visible' },
    getClientRects() { return empty ? [] : [{width: 40, height: 10}]; },
    get innerText() { throw Error('text must not be read'); },
    get textContent() { throw Error('text must not be read'); },
    get dataset() { throw Error('attribute values must not be read'); },
    getAttribute() { throw Error('attribute values must not be read'); }
  };
}

function setup({ approved = true, origin = 'https://web.telegram.org', pathname = '/k/', failure = false, layoutFailure = false } = {}) {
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
        if (selector === '.bubbles .bubble') return [element(), element({hidden: true}), element({empty:true}), element({displayNone:true}), element({collapse:true})];
        if (selector === '.bubbles .bubble .message-time') return [];
        if (layoutFailure && selector === '.chat-info') return [{getClientRects() {throw Error('layout detail');}, style:{display:'block', visibility:'visible'}}];
        return [element()];
      }
    },
    window: { confirm: typeof approved === 'function' ? approved : () => approved, alert: (message) => alerts.push(message), getComputedStyle: (el) => el.style },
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

test('capture explicitly returns counts and layout visibility without copying or content access', () => {
  const r = setup();
  r.menus[0].action();
  assert.equal(r.queries.length, 23);
  assert.equal(r.copies.length, 0);
  r.menus[1].action();
  const report = JSON.parse(r.copies[0]);
  assert.equal(report.client, 'web-k');
  assert.equal(report.schema_version, 2);
  assert.equal(report.script_version, '0.2.0');
  assert.equal(report.selectors.length, 23);
  const bubble = report.selectors.find(x => x.label === 'message_nodes');
  assert.equal(bubble.count, 5);
  assert.equal(bubble.layout_visible_count, 1);
  assert.deepEqual(Object.keys(report).sort(), ['captured_at','client','ready_state','schema_version','script_version','selectors']);
  assert.ok(report.selectors.every(x => Object.keys(x).sort().join(',') === 'count,label,layout_visible_count,selector'));
  assert.ok(report.selectors.every(x => x.layout_visible_count <= x.count));
});

test('zero matches is distinct from errors', () => {
  const r = setup();
  r.menus[0].action();
  r.menus[1].action();
  const slot = JSON.parse(r.copies[0]).selectors.find(x => x.label === 'message_time_class');
  assert.equal(slot.count, 0);
  assert.equal(slot.layout_visible_count, 0);
  assert.equal(slot.error, undefined);
});

test('selector failure is sanitized, not mistaken for a zero count', () => {
  const r = setup({ failure: true });
  r.menus[0].action();
  r.menus[1].action();
  const slot = JSON.parse(r.copies[0]).selectors.find(x => x.label === 'time_element_present');
  assert.equal(slot.count, null);
  assert.equal(slot.layout_visible_count, null);
  assert.equal(slot.error, 'selector_error');
  assert.ok(!r.copies[0].includes('synthetic error detail'));
});

test('layout failure preserves known count and hides raw exception', () => {
  const r = setup({ layoutFailure: true });
  r.menus[0].action();
  r.menus[1].action();
  const slot = JSON.parse(r.copies[0]).selectors.find(x => x.label === 'chat_header');
  assert.equal(slot.count, 1);
  assert.equal(slot.layout_visible_count, null);
  assert.equal(slot.error, 'layout_error');
  assert.ok(!r.copies[0].includes('layout detail'));
});

test('cancelling a subsequent report clears the prior report', () => {
  let approved = true;
  const r = setup({approved: () => approved});
  r.menus[0].action();
  approved = false;
  r.menus[0].action();
  r.menus[1].action();
  assert.equal(r.copies.length, 0);
  assert.equal(r.queries.length, 23);
});
