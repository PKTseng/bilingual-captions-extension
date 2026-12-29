// The simulated YouTube page that content.js runs in for the player tests.
const fs = require('node:fs');
const vm = require('node:vm');
const settings = require('../settings.js');
const ai = require('../ai-translator.js');
const store = require('../translation-store.js');
const languages = require('../languages.js');

// Only the browser boundaries are simulated. Drive the real content script
// through Alt+C, a storage change and its normal playback poll.
class Element extends EventTarget {
  children = [];
  dataset = {};
  attributes = new Map();
  style = {
    setProperty(name, value) { this[name] = value; },
    getPropertyValue(name) { return this[name] ?? ''; },
  };
  classes = new Set();
  classList = {
    add: (name) => this.classes.add(name),
    remove: (name) => this.classes.delete(name),
    contains: (name) => this.classes.has(name),
    toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name),
  };
  set textContent(value) { this.children = [value]; }
  get textContent() { return this.children.map((child) => child.textContent ?? child).join(''); }
  append(...children) {
    for (const child of children) {
      if (child instanceof Element) {
        child.remove();
        child.parentNode = this;
      }
      this.children.push(child);
    }
  }
  prepend(...children) { this.children.unshift(...children); }
  replaceChildren(...children) { this.children = children; }
  contains(item) { return this.children.some((child) => child === item || child instanceof Element && child.contains(item)); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  focus() {}
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  getBoundingClientRect() { return { width: 100, height: 40 }; }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function openPlayer(translate = async (text) => '基本 ' + text, live = false, stored = {}, browser = {}) {
  const elements = [];
  const document = new EventTarget();
  // This tab's sessionStorage; pass the same object again to reload the page.
  const tab = browser.tab ?? {};
  document.featurePolicy = browser.featurePolicy;
  document.createElement = () => {
    const item = new Element();
    elements.push(item);
    return item;
  };
  const video = { currentTime: 0, readyState: 4, paused: false, play: async () => { video.paused = false; } };
  let now = 0;
  let raw = 'One.';
  const captions = { getClientRects: () => [1], querySelectorAll: () => [{ textContent: raw }] };
  let ccPressed = true;
  const cc = {
    getAttribute: (key) => key === 'aria-pressed' ? String(ccPressed) : null,
    getClientRects: () => [1],
    click() { ccPressed = !ccPressed; },
  };
  const player = browser.player ?? new Element();
  player.querySelector = (selector) => ({
    video, '.ytp-subtitles-button': live && cc, '.ytp-caption-window-container': live && captions,
  })[selector] || browser.playerElements?.[selector] || null;
  player.querySelectorAll = (selector) => browser.playerElements?.[selector] ?? [];
  document.querySelector = (selector) => selector === (browser.playerSelector ?? '#movie_player') ? player
    : browser.pageElements?.[selector] ?? null;
  const window = new EventTarget();
  const cues = browser.cues ?? ['One', 'Two', 'Three']
    .map((text, i) => ({ text, start: [0, 2, 180][i], end: [2, 4, 182][i] }));
  const response = deferred();
  let poll, changed, onMessage;
  const sent = [];
  const payloads = [];
  const context = {
    document, window, Element, Event, AbortController, URLSearchParams, performance: { now: () => now },
    sessionStorage: {
      getItem: (key) => tab[key] ?? null,
      setItem(key, value) { tab[key] = String(value); },
      removeItem(key) { delete tab[key]; },
    },
    getSelection: () => ({ rangeCount: 0 }),
    clearTimeout, setTimeout: () => 1,
    location: new URL('https://www.youtube.com/watch?v=test'),
    setInterval: (fn) => { poll = fn; }, matchMedia: () => ({ matches: true }),
    bceCaptions: require('../captions.js'),
    bceTranscript: { readTranscript: () => [], openTranscript: () => false },
    bcePageBridge: {
      cachedTimedText: (id) => live || id === 'silent' ? undefined : { cues },
      requestTimedText: () => new Promise(() => {}),
      requestVideoDetails: async () => ({}),
      cachedVideoDetails: () => undefined,
    },
    bceLanguages: languages,
    bceSevenKnights: require('../seven-knights-glossary.js'),
    bceSettings: settings, bceAiTranslator: ai,
    bceVocabularyStore: require('../vocabulary-store.js'),
    // Writes wait for a flush that these tests never trigger.
    bceTranslationStore: {
      ...store,
      createTranslationStore: (options) => store.createTranslationStore({ ...options, setTimer: () => 1, clearTimer() {} }),
    },
    Translator: { create: async () => ({ translate, destroy() {} }) },
    navigator: { userActivation: { isActive: false }, clipboard: { writeText: async (text) => browser.onCopy?.(text) } },
    ...browser,
    chrome: {
      runtime: { sendMessage: async (payload) => {
        if (payload.type === 'bce-seven-knights-terms') return require('../data/seven-knights-terms.json');
        if (payload.type === 'bce-open-options') return browser.onOpenOptions?.();
        if (payload.type === 'bce-save-word') return browser.onSaveWord?.(payload.word);
        if (payload.type === 'bce-lookup-word') return browser.onLookupWord?.(payload.word);
        if (payload.type.startsWith('bce-review-')) return browser.onReview?.(payload);
        const { lines } = JSON.parse(payload.messages[1].content);
        sent.push(...lines);
        payloads.push(payload);
        const error = await (browser.waitForAiReply?.(lines) ?? response.promise);
        if (error) return { ok: false, error };
        // `browser.aiReply` lets a test answer with more than translations.
        const reply = browser.aiReply ? browser.aiReply(lines) : { t: lines.map((line) => 'AI ' + line) };
        return { ok: true, text: JSON.stringify(reply) };
      }, onMessage: { addListener: (fn) => { onMessage = fn; }, removeListener() {} } },
      storage: { local: {
        get: async (keys) => Object.fromEntries(Object.entries(stored)
          .filter(([key]) => Array.isArray(keys) ? keys.includes(key) : keys === key)),
        set: async (values) => Object.assign(stored, values),
      }, onChanged: { addListener: (fn) => { changed = fn; } } },
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../content.js'), 'utf8'), context);
  await flush();
  function say(text) {
    raw = text;
    poll();
    now += 250;
    poll();
  }
  const line = elements.find((el) => el.className === 'bce-line bce-translation');
  const original = elements.find((el) => el.className === 'bce-line bce-original');
  const card = elements.find((el) => el.className === 'bce-card');
  const updateSettings = (newValue) => changed({ [settings.SETTINGS_KEY]: { newValue } }, 'local');
  return {
    line, respond: response.resolve, say, select: (tier) => updateSettings({ tier }), sent, payloads, updateSettings,
    stage: elements.find((el) => el.className === 'bce-stage'),
    card,
    overlay: elements.find((el) => el.className === 'bce-overlay'),
    vocabulary: elements.find((el) => el.className === 'bce-vocabulary'),
    vocabularyList: elements.find((el) => el.className === 'bce-vocabulary-list'),
    vocabularyDetail: elements.find((el) => el.className === 'bce-vocabulary-detail'),
    reviewElement: (name) => elements.findLast((el) => el.className === `bce-review${name ? '-' + name : ''}`),
    original,
    clickWord({ translated = false } = {}) {
      const word = elements.findLast((item) => item.className === 'bce-word' && (translated ? line : original).contains(item));
      word.closest = () => word;
      card.dispatchEvent(Object.assign(new Event('mousedown'), { button: 0 }));
      const mouseup = Object.assign(new Event('mouseup'), { button: 0 });
      Object.defineProperty(mouseup, 'target', { value: word });
      document.dispatchEvent(mouseup);
    },
    // Playback moves on by `ms` in poll-sized steps.
    play(ms) {
      for (let left = ms; left > 0; left -= 250) {
        now += 250;
        poll();
      }
    },
    sourceLanguage(value) { changed({ bceSourceLanguage: { newValue: value } }, 'local'); },
    vocabularyChanged(words) { changed({ bceSavedWords: { newValue: words } }, 'local'); },
    toggle: elements.find((el) => el.className === 'bce-toggle'),
    indicator: elements.find((el) => el.className === 'bce-toggle-source'),
    toast: elements.find((el) => el.className === 'bce-copied'),
    download: elements.find((el) => el.className === 'bce-download'),
    notice: elements.find((el) => el.className === 'bce-notice'),
    replay: elements.find((el) => el.className === 'bce-replay'),
    video,
    menuItem: (key) => elements.findLast((el) => el.dataset.key === key),
    display(mode) { changed({ bceCaptionDisplayMode: { newValue: mode } }, 'local'); },
    backgroundFromOtherTab(value) { changed({ bceCaptionBackground: { newValue: value } }, 'local'); },
    toggleCaptions() { window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'KeyC', altKey: true })); },
    press(key) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
      window.dispatchEvent(event);
      return event;
    },
    menuSwitch() {
      this.toggle.dispatchEvent(new Event('click'));
      elements.findLast((el) => el.dataset.key === 'switch').dispatchEvent(new Event('click'));
    },
    playingCaptions: () => player.classList.contains('bce-replaces-native'),
    navigate(id) { context.location.search = '?v=' + id; document.dispatchEvent(new Event('yt-navigate-finish')); poll(); },
    popupSwitch(enabled) {
      let reply;
      onMessage({ type: 'bce-set-enabled', enabled }, {}, (value) => { reply = value; });
      return reply;
    },
    readyState(value) { video.readyState = value; poll(); },
    status() {
      let reply;
      onMessage({ type: 'bce-status' }, {}, (value) => { reply = value; });
      return reply;
    },
    go(time) { video.currentTime = time; poll(); },
    seek(time) {
      const event = new Event('seeking');
      Object.defineProperty(event, 'target', { value: video });
      document.dispatchEvent(event);
      this.go(time);
    },
  };
}

// `browser.tab` of a tab whose captions are already on for the harness's video.
const captionsOn = () => ({ bceEnabledVideo: 'test' });

module.exports = { Element, flush, deferred, openPlayer, captionsOn };
