// ==UserScript==
// @name         Bot-TLG-AI — Web K structural diagnostics
// @namespace    https://github.com/motostrelok1/Bot-TLG-AI
// @version      0.1.0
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
    ['message_area', '.bubbles'],
    ['message_nodes', '.bubbles .bubble'],
    ['message_id_attribute_present', '.bubbles [data-mid]'],
    ['time_element_present', '.bubbles time']
  ]);

  let lastReport = null;

  function makeReport() {
    return {
      schema_version: 1,
      script_version: '0.1.0',
      client: 'web-k',
      captured_at: new Date().toISOString(),
      ready_state: document.readyState,
      selectors: candidates.map(([label, selector]) => {
        try {
          return { label, selector, count: document.querySelectorAll(selector).length };
        } catch {
          return { label, selector, count: null, error: 'selector_error' };
        }
      })
    };
  }

  GM_registerMenuCommand('Bot: диагностика структуры (тестовый канал)', () => {
    lastReport = null;
    if (!window.confirm('Открыт ваш собственный тестовый канал с вымышленными сообщениями? Будут подсчитаны только элементы интерфейса; содержимое не читается.')) return;
    lastReport = makeReport();
    const counts = lastReport.selectors.map(x => x.label + ': ' + (x.count ?? 'ошибка'));
    window.alert('Структурная диагностика (селекторы не подтверждены):\n' + counts.join('\n') + '\nДля JSON выберите отдельную команду копирования.');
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
