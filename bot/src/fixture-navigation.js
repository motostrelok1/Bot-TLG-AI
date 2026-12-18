/* Stage 2 — local, synthetic navigation only. No Telegram selectors or network. */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined' && window.location.protocol === 'file:' &&
           window.location.pathname.endsWith('/fixtures/navigation.html')) {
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
    return Boolean(root?.isConnected && location?.protocol === 'file:' &&
      location.pathname.endsWith('/fixtures/navigation.html') &&
      root.getAttribute('data-fixture-root') === 'bot-navigation-v1');
  }

  function create(root) {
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
      if (panels[0].getAttribute('data-fixture-ready') !== 'true') return result(false, 'view_not_ready');
      return result(true, 'verified', { activeId });
    }

    function stop(code, extra = {}) {
      halted = true;
      return result(false, code, { ...extra, halted: true });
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

          // One explicit step only. The fixture click handler renders synchronously.
          // Never retry automatically; the timed/async cycle belongs to stage 3.
          target.click();
          if (!isFixture(root)) return stop('fixture_only');
          const after = verify();
          if (!after.ok) return stop('postcheck_failed', { reason: after.code, clicked: true });
          if (after.activeId !== targetId) return stop('wrong_destination', { clicked: true });
          return result(true, 'switched', { activeId: targetId, clicked: true });
        } catch {
          return stop('dom_error');
        } finally {
          busy = false;
        }
      }
    });
  }

  return Object.freeze({ IDS, create });
});
