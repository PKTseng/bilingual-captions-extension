const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const settings = require('../settings.js');
const usageModule = require('../usage.js');

const background = readFileSync(join(__dirname, '../background.js'), 'utf8');
const envUrl = 'chrome-extension://test/.env';
const vocabularyEnabled = { bceVocabularyEnabled: true };

// `stored` seeds chrome.storage.local; `usage` is what each reply reports.
function loadWorker(env, keys, { stored = {}, usage, answer } = {}) {
  let onMessage;
  let onInstalled;
  const authHeaders = [];
  const requests = [];
  const opened = [];
  const data = { [settings.KEYS_KEY]: keys, ...stored };
  vm.runInNewContext(background, {
    importScripts() {},
    bceSettings: settings,
    bceUsage: usageModule,
    bceVocabularyStore: require('../vocabulary-store.js'),
    AbortSignal,
    chrome: {
      runtime: {
        getURL: (path) => `chrome-extension://test/${path}`,
        onMessage: { addListener: (listener) => { onMessage = listener; } },
        onInstalled: { addListener: (listener) => { onInstalled = listener; } },
      },
      tabs: { create: async ({ url }) => { opened.push(url); } },
      storage: { local: {
        get: async (wanted) => {
          const list = Array.isArray(wanted) ? wanted : [wanted];
          return structuredClone(Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]])));
        },
        // A pause, so writes of replies that arrive together could overlap.
        set: async (values) => {
          await new Promise((resolve) => setImmediate(resolve));
          Object.assign(data, structuredClone(values));
        },
      } },
    },
    async fetch(url, options) {
      if (url === envUrl) {
        if (env === undefined) throw new TypeError('File not found');
        return new Response(env);
      }
      authHeaders.push(options.headers.Authorization);
      const request = JSON.parse(options.body);
      requests.push(request);
      return Response.json({ choices: [{ message: { content: await answer?.(request) ?? '測試字幕' } }], usage });
    },
  });
  return {
    data,
    authHeaders,
    requests,
    opened,
    install: (reason) => onInstalled?.({ reason }),
    review: (message) => new Promise((resolve) => {
      if (onMessage(message, {}, resolve) !== true) resolve(undefined);
    }),
    saveWord: (word) => new Promise((resolve) => {
      if (onMessage({ type: 'bce-save-word', word }, {}, resolve) !== true) resolve(undefined);
    }),
    lookupWord: (word) => new Promise((resolve) => {
      if (onMessage({ type: 'bce-lookup-word', word }, {}, resolve) !== true) resolve(undefined);
    }),
    translate: (tier) => new Promise((resolve) => {
      onMessage({ type: 'bce-ai', tier, messages: [] }, {}, resolve);
    }),
  };
}

test('review suggestions quote the supplied subtitle and are saved only on request', async () => {
  const worker = loadWorker(undefined, { openrouter: 'k' }, {
    stored: vocabularyEnabled,
    answer: () => JSON.stringify({ terms: [
      { line: 0, text: 'look back', meaning: '回顧', partOfSpeech: '片語' },
      { line: 0, text: 'look forward', meaning: '期待', partOfSpeech: '片語' },
      { line: 0, text: 'ook', meaning: '錯誤', partOfSpeech: '名詞' },
    ] }),
  });
  const suggestions = await worker.review({ type: 'bce-review-analyze', videoId: 'test', language: 'en', lines: ['I look back often.'] });
  assert.equal(suggestions?.ok, true);
  assert.equal(suggestions.words.length, 1);
  assert.equal(suggestions.words[0].context.offset, 2);
  assert.equal(worker.data.bceSavedWords, undefined);
  const result = await worker.review({ type: 'bce-review-save-words', words: suggestions.words });
  assert.equal(result.ok, true);
  assert.equal(worker.data.bceSavedWords[0].analysis.meaning, '回顧');
});

test('saving a review selection preserves an existing contextual lookup', async () => {
  const word = { videoId: 'test', language: 'en', text: 'saw', context: { sentence: 'I saw it.', offset: 2 },
    analysis: { meaning: '看見', partOfSpeech: '動詞' } };
  const worker = loadWorker(undefined, {}, { stored: { ...vocabularyEnabled, bceSavedWords: [word] } });
  const result = await worker.review({ type: 'bce-review-save-words', words: [
    { ...word, context: { sentence: 'A saw.', offset: 2 }, analysis: { meaning: '鋸子', partOfSpeech: '名詞' } },
  ] });
  assert.equal(result?.ok, true);
  assert.deepEqual(worker.data.bceSavedWords, [word]);
});

test('two tracks in the same language keep independent cached reviews', async () => {
  const worker = loadWorker(undefined, {}, { stored: vocabularyEnabled });
  const review = { videoId: 'test', language: 'en', words: [] };
  const results = await Promise.all(['a123', 'b456'].map((signature) =>
    worker.review({ type: 'bce-review-cache', review: { ...review, signature } })));
  assert.ok(results.every((result) => result.ok));
  assert.deepEqual(worker.data.bceVideoReviews.map(({ signature }) => signature), ['b456', 'a123']);
});

test('local env key takes precedence over the stored key', async () => {
  const worker = loadWorker(
    '\uFEFF# Local keys\r\nOPENROUTER_API_KEY = "local-openrouter"\r\n',
    { openrouter: 'stored-openrouter' },
  );

  assert.equal((await worker.translate('ai')).ok, true);
  assert.deepEqual(worker.authHeaders, ['Bearer local-openrouter']);
});

test('simultaneous clicks save distinct words locally and deduplicate by video and language', async () => {
  const worker = loadWorker(undefined, {}, { stored: vocabularyEnabled });
  const entry = { videoId: 'test', language: 'en', text: 'Package' };
  const replies = await Promise.all([
    worker.saveWord(entry),
    worker.saveWord({ ...entry, text: 'Server' }),
    worker.saveWord({ ...entry, videoId: 'another' }),
    worker.saveWord({ ...entry, text: 'package' }),
  ]);
  assert.ok(replies.every((reply) => reply?.ok));
  assert.deepEqual(worker.data.bceSavedWords, [
    { ...entry, text: 'package' }, { ...entry, videoId: 'another' }, { ...entry, text: 'Server' },
  ]);
  assert.deepEqual(worker.authHeaders, []);
});

test('saving a word keeps only the latest 1000 records', async () => {
  const entry = { videoId: 'test', language: 'en', text: 'Newest' };
  const bceSavedWords = Array.from({ length: 1000 }, (_, i) => ({ ...entry, text: `Word${i}` }));
  const worker = loadWorker(undefined, {}, { stored: { ...vocabularyEnabled, bceSavedWords } });

  assert.equal((await worker.saveWord(entry)).ok, true);
  assert.equal(worker.data.bceSavedWords.length, 1000);
  assert.deepEqual(worker.data.bceSavedWords[0], entry);
  assert.equal(worker.data.bceSavedWords.at(-1).text, 'Word998');
});

test('contextual word lookup reuses saved analysis and distinguishes usages of the same word', async () => {
  const worker = loadWorker(undefined, { openrouter: 'k' }, {
    stored: vocabularyEnabled,
    answer: ({ messages }) => JSON.stringify(JSON.parse(messages[1].content).offset === 2
      ? { meaning: '看見', partOfSpeech: '動詞', lemma: 'see', form: '簡單過去式' }
      : { meaning: '鋸子', partOfSpeech: '名詞', lemma: 'saw' }),
  });
  const word = { videoId: 'test', language: 'en', text: 'saw', context: { sentence: 'I saw a saw.', offset: 2 } };
  const first = await worker.lookupWord(word);
  assert.equal(first?.analysis?.form, '簡單過去式');
  assert.equal((await worker.lookupWord(word)).analysis.meaning, '看見');
  assert.equal(worker.requests.length, 1);

  const noun = { ...word, context: { ...word.context, offset: 8 } };
  assert.equal((await worker.lookupWord(noun)).analysis.partOfSpeech, '名詞');
  assert.equal(worker.requests.length, 2);
  assert.equal(worker.data.bceSavedWords.length, 1);
  assert.equal(worker.data.bceSavedWords[0].analysis.meaning, '鋸子');
});

test('word lookup keeps the clicked word even when no key is configured', async () => {
  const worker = loadWorker(undefined, {}, { stored: vocabularyEnabled });
  const word = { videoId: 'test', language: 'en', text: 'run', context: { sentence: 'I run.', offset: 2 } };
  assert.equal((await worker.lookupWord(word))?.error, 'no-key');
  assert.deepEqual(worker.data.bceSavedWords, [word]);
  assert.equal(worker.requests.length, 0);
});

test('a repeated click shares an in-flight lookup and keeps the most recent sense saved', async () => {
  let started;
  let finish;
  const requestingVerb = new Promise((resolve) => { started = resolve; });
  const verbReply = new Promise((resolve) => { finish = resolve; });
  const worker = loadWorker(undefined, { openrouter: 'k' }, {
    stored: vocabularyEnabled,
    answer: ({ messages }) => {
      if (JSON.parse(messages[1].content).offset !== 2) return '{"meaning":"鋸子","partOfSpeech":"名詞"}';
      started();
      return verbReply;
    },
  });
  const verb = { videoId: 'test', language: 'en', text: 'saw', context: { sentence: 'I saw a saw.', offset: 2 } };
  const first = worker.lookupWord(verb);
  await requestingVerb;
  await worker.lookupWord({ ...verb, context: { ...verb.context, offset: 8 } });
  const last = worker.lookupWord(verb);
  finish('{"meaning":"看見","partOfSpeech":"動詞"}');
  await Promise.all([first, last]);
  assert.equal(worker.requests.length, 2);
  assert.equal(worker.data.bceSavedWords[0].analysis.meaning, '看見');
});

test('a stale player cannot save or send words after the feature is switched off', async () => {
  const bceSavedWords = [{ videoId: 'test', language: 'en', text: 'saved' }];
  const worker = loadWorker(undefined, { openrouter: 'k' }, { stored: { bceSavedWords } });
  const word = { videoId: 'test', language: 'en', text: 'run', context: { sentence: 'I run.', offset: 2 } };
  assert.equal((await worker.saveWord(word)).ok, false);
  assert.equal((await worker.lookupWord(word)).ok, false);
  assert.deepEqual(worker.data.bceSavedWords, bceSavedWords);
  assert.equal(worker.requests.length, 0);
});

test('missing env file and blank entries fall back to the key saved in Chrome', async () => {
  for (const env of [undefined, "OPENROUTER_API_KEY=''\n", 'OPENROUTER_API_KEY=\n']) {
    const worker = loadWorker(env, { openrouter: 'stored-openrouter' });
    assert.equal((await worker.translate('ai')).ok, true);
    assert.deepEqual(worker.authHeaders, ['Bearer stored-openrouter']);
  }
  assert.equal((await loadWorker(undefined, {}).translate('ai')).error, 'no-key');
});

test('a leftover Gemini key is ignored', async () => {
  const worker = loadWorker('GEMINI_API_KEY=local-gemini\n', { gemini: 'stored-gemini' });
  assert.equal((await worker.translate('ai')).error, 'no-key');
  assert.equal((await worker.translate('aiFree')).error, 'bad-tier');
  assert.deepEqual(worker.authHeaders, []);
});

test('installing or updating the extension never opens a tab', () => {
  const worker = loadWorker(undefined, {});
  worker.install('install');
  worker.install('update');
  worker.install('chrome_update');
  assert.deepEqual(worker.opened, []);
});

test('each reply adds its cost and tokens to this month, even when replies arrive together', async () => {
  const usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cost: 0.0005 };
  const worker = loadWorker(undefined, { openrouter: 'k' }, { usage });
  const replies = await Promise.all([worker.translate('ai'), worker.translate('ai'), worker.translate('ai')]);
  assert.ok(replies.every((reply) => reply.ok));
  const { current } = usageModule.mergeUsage(worker.data[usageModule.USAGE_KEY]);
  assert.equal(current.requests, 3);
  assert.equal(current.promptTokens, 300);
  assert.equal(current.completionTokens, 120);
  assert.ok(Math.abs(current.cost - 0.0015) < 1e-12);
});

test('a reached monthly limit stops requests before they are sent', async () => {
  const month = usageModule.monthOf(new Date());
  const stored = {
    [settings.SETTINGS_KEY]: { tier: 'ai', monthlyLimit: 1 },
    [usageModule.USAGE_KEY]: { current: { month, cost: 1.02, promptTokens: 0, completionTokens: 0, requests: 9 } },
  };
  const worker = loadWorker(undefined, { openrouter: 'k' }, { stored });
  assert.deepEqual({ ...await worker.translate('ai') }, { ok: false, error: 'budget' });
  assert.deepEqual(worker.authHeaders, []);
  // Last month's spending does not count.
  const lastMonth = { current: { month: '2000-01', cost: 50, promptTokens: 0, completionTokens: 0, requests: 1 } };
  const fresh = loadWorker(undefined, { openrouter: 'k' }, { stored: { ...stored, [usageModule.USAGE_KEY]: lastMonth } });
  assert.equal((await fresh.translate('ai')).ok, true);
});
