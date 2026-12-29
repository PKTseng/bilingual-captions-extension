// Toolbar popup: the captions switch, the source language, and what the
// YouTube tab in front is showing (asked of its content script).
(() => {
  'use strict';

  const { SOURCE_LANGUAGE_KEY, PREFERENCES, LANGUAGES, mergeSourceLanguage, normalizeLanguage } = globalThis.bceLanguages;
  const { SETTINGS_KEY, mergeSettings } = globalThis.bceSettings;
  const { USAGE_KEY, mergeUsage, formatCost } = globalThis.bceUsage;
  const PREFERENCE_LABELS = { ...PREFERENCES, auto: '自動（跟著影片）' };

  const $ = (sel) => document.querySelector(sel);
  const enabled = $('#enabled');
  const language = $('#language');
  const status = $('#status');

  for (const [value, label] of Object.entries(PREFERENCE_LABELS)) {
    language.append(new Option(label, value));
  }

  function showLine(text) {
    const line = document.createElement('div');
    line.textContent = text;
    status.replaceChildren(line);
  }

  function showDetails(rows) {
    const list = document.createElement('dl');
    for (const [term, value] of rows) {
      if (!value) continue;
      const dt = document.createElement('dt');
      dt.textContent = term;
      const dd = document.createElement('dd');
      dd.textContent = value;
      list.append(dt, dd);
    }
    status.replaceChildren(list);
  }

  function render(report, tab) {
    // The switch belongs to the video in this tab.
    enabled.checked = report?.enabled === true;
    enabled.disabled = !report?.videoId;
    if (!report) {
      const url = tab?.url ?? '';
      const onWatchPage = /^https:\/\/www\.youtube\.com\/watch\b/.test(url)
        || /^https:\/\/www\.udemy\.com\/course\/[^/]+\/learn\/lecture\/\d+(?:[/?#]|$)/.test(url);
      showLine(onWatchPage
        ? '這個分頁還沒載入雙語字幕，請重新整理頁面。'
        : '開啟 YouTube 影片、內嵌 YouTube 播放器或 Udemy 影片講座後，這裡會顯示字幕狀態。');
      return;
    }
    if (!report.videoId) return showLine('打開 YouTube 影片或 Udemy 影片講座後即可使用。');
    if (!report.enabled) return showLine('這部影片的雙語字幕已關閉。');
    if (!report.running) return showLine(report.notice || '正在等候影片的字幕…');
    const code = normalizeLanguage(report.language);
    showDetails([
      ['原文', code && LANGUAGES[code].label],
      ['來源', report.source],
      ['翻譯', report.translation],
      ['提示', report.notice],
    ]);
  }

  // Asks the video in the front tab; every message is answered with its status.
  async function askVideo(message) {
    let tab;
    let report;
    try {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id !== undefined) {
        report = await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined);
        if (!report?.videoId) {
          const embedded = await chrome.tabs.sendMessage(tab.id, { ...message, embedded: true }).catch(() => undefined);
          report = embedded ?? report;
        }
      }
    } catch {
      // No content script there: another site, or a tab opened before the extension loaded.
    }
    render(report, tab);
  }

  const refreshStatus = () => askVideo({ type: 'bce-status' });

  async function loadPreferences() {
    const stored = await chrome.storage.local.get(SOURCE_LANGUAGE_KEY);
    language.value = mergeSourceLanguage(stored[SOURCE_LANGUAGE_KEY]);
    language.disabled = false;
  }

  // This month's AI spending, once there is some or a limit is set.
  async function showUsage() {
    const usageLine = $('#usage');
    try {
      const stored = await chrome.storage.local.get([USAGE_KEY, SETTINGS_KEY]);
      const { current } = mergeUsage(stored[USAGE_KEY]);
      const limit = mergeSettings(stored[SETTINGS_KEY]).monthlyLimit;
      const over = limit > 0 && current.cost >= limit;
      usageLine.hidden = !current.requests && !limit;
      usageLine.classList.toggle('over', over);
      usageLine.textContent = `本月 AI 費用 ${formatCost(current.cost)}`
        + (limit > 0 ? `（上限 ${formatCost(limit)}${over ? '，已暫停 AI' : ''}）` : '');
    } catch {
      usageLine.hidden = true;
    }
  }

  async function save(values) {
    try {
      await chrome.storage.local.set(values);
    } catch {
      showLine('無法儲存，請再試一次。');
    }
  }

  // The player needs a moment to react to a change; ask again once it has.
  let statusTimer;
  function refreshSoon() {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(refreshStatus, 600);
  }

  enabled.addEventListener('change', () => {
    void askVideo({ type: 'bce-set-enabled', enabled: enabled.checked });
    refreshSoon();
  });
  language.addEventListener('change', () => void save({ [SOURCE_LANGUAGE_KEY]: mergeSourceLanguage(language.value) }));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[SOURCE_LANGUAGE_KEY]) language.value = mergeSourceLanguage(changes[SOURCE_LANGUAGE_KEY].newValue);
    if (changes[USAGE_KEY] || changes[SETTINGS_KEY]) void showUsage();
    refreshSoon();
  });

  $('#options').addEventListener('click', () => {
    void chrome.runtime.openOptionsPage();
    window.close();
  });
  $('#welcome').addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
    window.close();
  });

  loadPreferences().catch(() => showLine('無法讀取設定，請重新開啟。'));
  void showUsage();
  void refreshStatus();
  // Captions keep loading while the popup is open.
  setInterval(refreshStatus, 2000);
})();
