/* Stages 2–3 — local, synthetic navigation only. No Telegram selectors or network. */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined' && ((window.location.protocol === 'file:' &&
           /\/fixtures\/(navigation|cycle|monitor)\.html$/.test(window.location.pathname))||(window.location.origin==='http://127.0.0.1:8765'&&window.location.pathname==='/fixtures/monitor-auto.html'))) {
    window.FixtureNavigation = api;
  }
})(function () {
  'use strict';
  const IDS = Object.freeze(['fixture-1', 'fixture-2', 'fixture-3']);
  const SELECTOR = Object.freeze({
    rows: '[data-fixture-row]',
    header: '[data-fixture-header]',
    panel: '[data-fixture-panel]'
  });
  const validId = id => typeof id === 'string' && IDS.includes(id);
  const idOf = node => node.getAttribute('data-fixture-peer-id');
  const kindOf = node => node.getAttribute('data-fixture-kind');
  const result = (ok, code, extra = {}) => ({ ok, code, ...extra });

  function isFixture(root) {
    const location = root?.ownerDocument?.location;
    return Boolean(root?.isConnected && ((location?.protocol === 'file:' &&
      ((/\/fixtures\/(navigation|cycle)\.html$/.test(location.pathname) &&
      root.getAttribute('data-fixture-root') === 'bot-navigation-v1') ||
      (location.pathname.endsWith('/fixtures/monitor.html') &&
      root.getAttribute('data-fixture-root') === 'bot-monitor-v1'))) ||
      (location?.origin==='http://127.0.0.1:8765' && location.pathname==='/fixtures/monitor-auto.html' && root.getAttribute('data-fixture-root')==='bot-monitor-auto-v1')));
  }

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('aborted')); return; }
      let timer;
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('aborted')); };
      timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
      signal?.addEventListener('abort', abort, {once:true});
      if (signal?.aborted) abort();
    });
  }

  function create(root, {now = () => performance.now(), sleep = wait} = {}) {
    if (!isFixture(root)) throw new Error('fixture_only');
    let approved = new Set();
    let halted = false;
    let busy = false;

    function visible(node) {
      if (node.closest('[hidden], [aria-hidden="true"]')) return false;
      const style = root.ownerDocument.defaultView.getComputedStyle(node);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)) return false;
      return Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
    }

    function nodes(selector) {
      return Array.from(root.querySelectorAll(selector)).filter(visible);
    }

    function verify() {
      const rows = nodes(SELECTOR.rows);
      const active = rows.filter(row => row.classList.contains('active'));
      if (active.length !== 1) return result(false, 'active_ambiguous');
      const activeId = idOf(active[0]);
      if (!validId(activeId) || kindOf(active[0]) !== 'channel') return result(false, 'active_invalid');
      if (rows.filter(row => idOf(row) === activeId).length !== 1) return result(false, 'active_duplicate');

      const headers = nodes(SELECTOR.header);
      const panels = nodes(SELECTOR.panel);
      if (headers.length !== 1 || panels.length !== 1) return result(false, 'view_ambiguous');
      if (idOf(headers[0]) !== activeId || idOf(panels[0]) !== activeId) return result(false, 'identity_mismatch');
      if (panels[0].getAttribute('data-fixture-ready') !== 'true') return result(false, 'view_not_ready', { activeId });
      return result(true, 'verified', { activeId });
    }

    function stop(code, extra = {}) {
      halted = true;
      return result(false, code, { ...extra, halted: true });
    }

    function prepare(targetId) {
      const before = verify();
      if (!before.ok) return stop('precheck_failed', { reason: before.code });
      const matches = nodes(SELECTOR.rows).filter(row => idOf(row) === targetId);
      if (matches.length === 0) return stop('target_missing');
      if (matches.length !== 1) return stop('target_ambiguous');
      const target = matches[0];
      if (kindOf(target) !== 'channel') return stop('target_not_channel');
      if (target.tagName !== 'BUTTON' || target.disabled || target.getAttribute('aria-disabled') === 'true') {
        return stop('target_not_clickable');
      }
      if (before.activeId === targetId) return result(true, 'already_active', { activeId: targetId, clicked: false });
      return { ok: true, code: 'prepared', target };
    }

    function checkTarget(targetId, allowPending = false) {
      if (!isFixture(root)) return stop('fixture_only', { clicked: true });
      const after = verify();
      if (after.ok) {
        if (after.activeId !== targetId) return stop('wrong_destination', { clicked: true });
        return result(true, 'switched', { activeId: targetId, clicked: true });
      }
      if (after.code === 'view_not_ready' && allowPending) {
        if (after.activeId !== targetId) return stop('wrong_destination', { clicked: true });
        return result(false, 'pending', { clicked: true });
      }
      return stop('postcheck_failed', { reason: after.code, clicked: true });
    }

    return Object.freeze({
      inspect() {
        if (!isFixture(root)) return result(false, 'fixture_only');
        try { return verify(); } catch { return result(false, 'dom_error'); }
      },
      setAllowed(ids) {
        if (halted) return result(false, 'stopped', { halted: true });
        if (busy) return result(false, 'busy');
        if (!isFixture(root)) return stop('fixture_only');
        if (!Array.isArray(ids) || ids.some(id => !validId(id)) || new Set(ids).size !== ids.length) {
          return stop('invalid_allowlist');
        }
        approved = new Set(ids);
        return result(true, 'allowed_updated', { count: approved.size });
      },
      move(targetId) {
        if (halted) return result(false, 'stopped', { halted: true });
        if (busy) return result(false, 'busy');
        if (!isFixture(root)) return stop('fixture_only');
        if (!validId(targetId) || !approved.has(targetId)) return stop('not_allowed');
        busy = true;
        try {
          const prepared = prepare(targetId);
          if (prepared.code !== 'prepared') return prepared;
          // Stage 2: synchronous fixture step, never automatically retry.
          prepared.target.click();
          return checkTarget(targetId);
        } catch {
          return stop('dom_error');
        } finally {
          busy = false;
        }
      },
      async moveAsync(targetId, { timeoutMs = 3000, pollMs = 50, signal } = {}) {
        if (halted) return result(false, 'stopped', { halted: true });
        if (busy) return result(false, 'busy');
        if (!isFixture(root)) return stop('fixture_only');
        // Asynchronous navigation is restricted to the cycle/monitor fixtures.
        if (!/\/fixtures\/(cycle|monitor|monitor-auto)\.html$/.test(root.ownerDocument.location.pathname)) return stop('fixture_only');
        if (!validId(targetId) || !approved.has(targetId)) return stop('not_allowed');
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
            !Number.isInteger(pollMs) || pollMs < 1 || pollMs > timeoutMs) return stop('invalid_timing');
        if (signal?.aborted) return stop('aborted', { clicked: false });
        busy = true;
        let clicked = false;
        try {
          const prepared = prepare(targetId);
          if (prepared.code !== 'prepared') return prepared;
          if (signal?.aborted) return stop('aborted', { clicked: false });
          const deadline = now() + timeoutMs;
          // No second click while the target is loading.
          clicked = true;
          prepared.target.click();
          while (true) {
            if (signal?.aborted) return stop('aborted', { clicked });
            if (now() >= deadline) return stop('load_timeout', { clicked });
            const checked = checkTarget(targetId, true);
            if (checked.code !== 'pending') return checked;
            const remaining = deadline - now();
            if (remaining <= 0) return stop('load_timeout', { clicked });
            await sleep(Math.min(pollMs, remaining), signal);
          }
        } catch {
          if (signal?.aborted) return stop('aborted', { clicked });
          return stop('dom_error', { clicked });
        } finally {
          busy = false;
        }
      }
    });
  }

  return Object.freeze({ IDS, create });
});
