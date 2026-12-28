const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const code = fs.readFileSync(require.resolve('../page-hook.js'), 'utf8');

// Runs page-hook.js against a fake player. `served` lists the tracks the
// server has events for, as "lang/kind" ("ja/asr", "en/").
function loadHook(tracks, { served = tracks.map((t) => `${t.languageCode}/${t.kind ?? ''}`), details = {}, audioTracks = [] } = {}) {
  const posted = [];
  const fetched = [];
  const window = new EventTarget();
  window.postMessage = (data) => {
    posted.push(data);
    for (const waiter of [...waiters]) waiter(data);
  };
  window.fetch = async (url) => {
    const parsed = new URL(url);
    const target = parsed.searchParams.get('tlang');
    const key = `${parsed.searchParams.get('lang')}/${parsed.searchParams.get('kind') ?? ''}`
      + (target ? `/${target}` : '');
    fetched.push(key);
    const events = served.includes(key) ? [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: key }] }] : [];
    return { ok: true, text: async () => JSON.stringify({ events }) };
  };
  const waiters = new Set();
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function () {};
  const response = {
    streamingData: { adaptiveFormats: audioTracks.map((audioTrack) => ({ audioTrack })) },
    videoDetails: { videoId: 'v1', title: 'A title', author: 'A channel', shortDescription: 'About it', ...details },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks.map((t) => ({ baseUrl: '/api/timedtext?v=v1', ...t })) } },
  };
  vm.runInNewContext(code, {
    window, URL, XMLHttpRequest, location: new URL('https://www.youtube.com/watch?v=v1'),
    document: { querySelector: () => ({ getPlayerResponse: () => response }) },
  });
  let counter = 0;
  function ask(type, language, kind) {
    const requestId = `r${++counter}`;
    return new Promise((resolve) => {
      const waiter = (data) => {
        if (data.requestId !== requestId) return;
        waiters.delete(waiter);
        // Copied into this realm, so deepEqual compares plain objects.
        resolve(JSON.parse(JSON.stringify(data)));
      };
      waiters.add(waiter);
      window.dispatchEvent(Object.assign(new Event('message'), {
        source: window, data: { source: 'bce-content', type, videoId: 'v1', language, kind, requestId },
      }));
    });
  }
  return { ask, fetched, posted };
}

const tracks = [
  { languageCode: 'en' },
  { languageCode: 'ja', kind: 'asr' },
  { languageCode: 'ja' },
  { languageCode: 'zh-Hant' },
];

test('Udemy uses the current lecture response to download only the chosen language’s VTT', { timeout: 1000 }, async () => {
  const window = new EventTarget();
  const location = new URL('https://www.udemy.com/course/node/learn/lecture/42');
  const fetched = [];
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nThe whole sentence.';
  window.fetch = async (url, options) => {
    fetched.push({ url: String(url), credentials: options.credentials });
    return { ok: true, text: async () => vtt };
  };
  class XMLHttpRequest extends EventTarget { open() {} }
  vm.runInNewContext(code, { window, URL, XMLHttpRequest, location, AbortSignal });
  const lecture = new XMLHttpRequest();
  lecture.open('GET', '/api-2.0/users/me/subscribed-courses/12/lectures/42/?fields[asset]=captions');

  const url = 'https://vtt-c.udemycdn.com/101/en_US/english.vtt';
  function ask(videoId) {
    return new Promise((resolve) => {
      window.postMessage = (data) => resolve(data);
      window.dispatchEvent(Object.assign(new Event('message'), {
        source: window, origin: location.origin,
        data: { source: 'bce-content', type: 'udemy-track', requestId: 'r1', videoId, language: 'en' },
      }));
    });
  }
  const reply = ask('udemy:42');
  lecture.status = 200;
  lecture.responseType = 'json';
  lecture.response = { id: 42, asset: { captions: [
    { locale_id: 'en_US', source: 'auto', url: 'https://vtt-c.udemycdn.com/101/en_US/auto.vtt' },
    { locale_id: 'en_US', source: 'manual', url: 'https://example.com/subtitles.vtt' },
    { locale_id: 'en_US', source: 'manual', url },
    { locale_id: 'ja_JP', source: 'manual', url: 'https://vtt-c.udemycdn.com/101/ja_JP/ja.vtt' },
  ] } };
  lecture.dispatchEvent(new Event('loadend'));
  assert.equal((await reply).vtt, vtt);
  assert.deepEqual(fetched, [{ url, credentials: 'omit' }]);
  assert.equal((await ask('udemy:41')).vtt, undefined);
});

test('the translated track requests Traditional Chinese for the selected source track', async () => {
  const hook = loadHook(tracks, { served: ['ja/asr/zh-Hant'] });
  const reply = await hook.ask('translate-track', 'ja', 'asr');
  assert.equal(reply.events[0].segs[0].utf8, 'ja/asr/zh-Hant');
  assert.deepEqual(hook.fetched, ['ja/asr/zh-Hant']);
});

test('auto picks the spoken language (its auto track), human-made first', async () => {
  const hook = loadHook(tracks);
  const reply = await hook.ask('load', 'auto');
  assert.deepEqual(reply.track, { lang: 'ja', kind: '' });
  assert.deepEqual(hook.fetched, ['ja/']);
});

test('auto falls back to English when the spoken language is not supported', async () => {
  const hook = loadHook([{ languageCode: 'zh', kind: 'asr' }, { languageCode: 'en-US' }]);
  assert.deepEqual((await hook.ask('load', 'auto')).track, { lang: 'en', kind: '' });
});

test('auto follows the original audio even when the first ASR belongs to a dub', async () => {
  for (const original of ['en-US', 'ko']) {
    const hook = loadHook([...tracks, { languageCode: original }], {
      audioTracks: [{ id: 'ja.10', audioIsDefault: true }, { id: original + '.4' }],
    });
    const lang = original.split('-')[0];
    assert.equal((await hook.ask('details', 'auto')).language, lang);
    assert.equal((await hook.ask('load', 'auto')).track.lang, lang);
    assert.equal((await hook.ask('load', 'ja')).track.lang, 'ja');
  }
});

test('ambiguous ASR languages prefer English and an empty English track never switches languages', async () => {
  const hook = loadHook([...tracks, { languageCode: 'en', kind: 'asr' }], { served: ['ja/'] });
  assert.equal((await hook.ask('details', 'auto')).language, 'en');
  assert.equal((await hook.ask('load', 'auto')).error, 'no-token');
  assert.deepEqual(hook.fetched, ['en/', 'en/asr']);
});

test('the original audio identifies the language even before any captions are listed', async () => {
  const hook = loadHook([], { audioTracks: [{ id: 'en-US.4' }] });
  assert.equal((await hook.ask('details', 'auto')).language, 'en');
  assert.equal((await loadHook([]).ask('details', 'auto')).language, undefined);
});

test('automatic and explicit Thai prefer the Thai human-made track', async () => {
  const hook = loadHook([{ languageCode: 'en' }, { languageCode: 'th', kind: 'asr' }, { languageCode: 'th' }]);
  for (const preference of ['auto', 'th']) {
    assert.deepEqual((await hook.ask('load', preference)).track, { lang: 'th', kind: '' });
  }
});

test('a chosen language takes only its own tracks', async () => {
  const hook = loadHook(tracks, { served: ['ja/asr'] });
  assert.deepEqual((await hook.ask('load', 'ja')).track, { lang: 'ja', kind: 'asr' });
  assert.deepEqual(hook.fetched, ['ja/', 'ja/asr']);
  // English is listed but serves nothing: without the player's own request
  // the download may just need its token, so the bridge waits for one.
  const english = await hook.ask('load', 'en');
  assert.deepEqual(english.track, undefined);
  assert.equal(english.error, 'no-token');
});

test('none of the listed tracks in the chosen language: no download is tried', async () => {
  const hook = loadHook(tracks);
  assert.equal((await hook.ask('load', 'ko')).error, 'empty');
  assert.deepEqual(hook.fetched, []);
});

test('a request without a language (an older content script) means English', async () => {
  const hook = loadHook(tracks);
  assert.deepEqual((await hook.ask('load', undefined)).track, { lang: 'en', kind: '' });
});

test('details carry the title, channel, description and the language that would be used', async () => {
  const hook = loadHook(tracks);
  const reply = await hook.ask('details', 'auto');
  assert.equal(reply.title, 'A title');
  assert.equal(reply.channel, 'A channel');
  assert.equal(reply.description, 'About it');
  assert.equal(reply.language, 'ja');
  assert.equal((await hook.ask('details', 'en')).language, 'en');
  assert.equal((await hook.ask('details', 'ko')).language, undefined);
});
