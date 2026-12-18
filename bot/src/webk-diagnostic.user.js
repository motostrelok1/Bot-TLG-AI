// ==UserScript==
// @name         Bot-TLG-AI — Web K structural diagnostics
// @namespace    https://github.com/motostrelok1/Bot-TLG-AI
// @version      0.2.0
// @description  Manual structural diagnostics for synthetic self-owned test channels only; no content collection.
// @match        https://web.telegram.org/k/*
// @noframes
// @run-at       document-idle
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// ==/UserScript==

(function () {
  'use strict';

  if (location.origin !== 'https://web.telegram.org' ||
      !location.pathname.startsWith('/k/')) return;

  // Candidate selectors, not a verified contract. Count only: never read
  // text, attribute values, URLs, credentials or client internals.
  const candidates = Object.freeze([
    ['sidebar', '.chatlist'],
    ['sidebar_rows', '.chatlist .chatlist-chat'],
    ['sidebar_rows_with_peer_attribute', '.chatlist .chatlist-chat[data-peer-id]'],
    ['sidebar_peer_attribute_nested', '.chatlist .chatlist-chat [data-peer-id]'],
    ['sidebar_active_class', '.chatlist .chatlist-chat.active'],
    ['sidebar_is_active_class', '.chatlist .chatlist-chat.is-active'],
    ['sidebar_aria_selected', '.chatlist .chatlist-chat[aria-selected="true"]'],
    ['sidebar_aria_current', '.chatlist .chatlist-chat[aria-current="true"]'],
    ['chat_header', '.chat-info'],
    ['chat_header_peer_attribute', '.chat-info[data-peer-id], .chat-info [data-peer-id]'],
    ['message_area', '.bubbles'],
    ['message_nodes', '.bubbles .bubble'],
    ['message_id_attribute_present', '.bubbles [data-mid]'],
    ['message_id_on_bubble', '.bubbles .bubble[data-mid]'],
    ['message_body_container', '.bubbles .bubble .message'],
    ['service_bubble', '.bubbles .bubble.service'],
    ['date_bubble', '.bubbles .bubble.is-date'],
    ['date_attribute_present', '.bubbles [data-date]'],
    ['timestamp_attribute_present', '.bubbles [data-timestamp]'],
    ['time_element_present', '.bubbles time'],
    ['time_class', '.bubbles .bubble .time'],
    ['time_inner_class', '.bubbles .bubble .time-inner'],
    ['message_time_class', '.bubbles .bubble .message-time']
  ]);

  let lastReport = null;

  // A layout-visible element has a nonempty CSS layout box and is not
  // display:none / visibility:hidden / collapse. This is not a guarantee
  // that the element is on screen, unobscured, or in the active folder.
  function isLayoutVisible(element) {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    return Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  }

  function measure(label, selector) {
    let elements;
    try {
      elements = document.querySelectorAll(selector);
    } catch {
      return { label, selector, count: null, layout_visible_count: null, error: 'selector_error' };
    }
    const count = elements.length;
    try {
      const visible = Array.from(elements).filter(isLayoutVisible).length;
      return { label, selector, count, layout_visible_count: visible };
    } catch {
      // Retain the known count when layout measurement fails.
      return { label, selector, count, layout_visible_count: null, error: 'layout_error' };
    }
  }

  function makeReport() {
    return {
      schema_version: 2,
      script_version: '0.2.0',
      client: 'web-k',
      captured_at: new Date().toISOString(),
      ready_state: document.readyState,
      selectors: candidates.map(([label, selector]) => measure(label, selector))
    };
  }

  GM_registerMenuCommand('Bot: диагностика структуры (тестовый канал)', () => {
    lastReport = null;
    if (!window.confirm('Открыт ваш собственный тестовый канал с вымышленными сообщениями? Будут подсчитаны только элементы интерфейса; содержимое не читается.')) return;
    lastReport = makeReport();
    const counts = lastReport.selectors.map(x => x.label + ': ' + (x.count ?? 'ошибка') + ' / ' + (x.layout_visible_count ?? 'н/д'));
    window.alert('Структурная диагностика 0.2 (всего / с видимым layout; селекторы не подтверждены):\n' + counts.join('\n') + '\nДля JSON выберите отдельную команду копирования.');
  });

  GM_registerMenuCommand('Bot: копировать последний отчёт', () => {
    if (!lastReport) {
      window.alert('Сначала выполните диагностику.');
      return;
    }
    GM_setClipboard(JSON.stringify(lastReport, null, 2), 'text');
    window.alert('Отчёт подготовлен для вставки. Текст сообщений и идентификаторы не включены.');
  });
})();
