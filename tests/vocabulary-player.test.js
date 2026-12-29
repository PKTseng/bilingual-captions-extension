const test = require('node:test');
const assert = require('node:assert/strict');
const { deferred, flush, openPlayer, captionsOn } = require('./player-harness');

test('video review analyzes the loaded track on request and reopens the saved result', async () => {
  const requests = [];
  const stored = {
    bceVocabularyEnabled: true,
    bceSavedWords: [{ videoId: 'test', language: 'en', text: 'One' }],
  };
  const player = await openPlayer(undefined, false, stored, { tab: captionsOn(), onReview(message) {
    requests.push(message);
    if (message.type === 'bce-review-analyze') return { ok: true, words: [
      { videoId: 'test', language: 'en', text: 'One', context: { sentence: 'One', offset: 0 },
        analysis: { meaning: '一', partOfSpeech: '數詞' } },
      { videoId: 'test', language: 'en', text: 'Two', context: { sentence: 'Two', offset: 0 },
        analysis: { meaning: '二', partOfSpeech: '數詞' } },
    ] };
    if (message.type === 'bce-review-cache') {
      stored.bceVideoReviews = [message.review];
      return { ok: true };
    }
    return { ok: true };
  } });
  player.toggle.dispatchEvent(new Event('click'));
  const entry = player.menuItem('video-review');
  assert.ok(entry);
  entry.dispatchEvent(new Event('click'));
  await flush();
  assert.equal(requests.length, 0);
  player.reviewElement('generate').dispatchEvent(new Event('click'));
  await flush();
  assert.equal(Array.from(requests[0].lines).join(' '), 'One Two Three');
  assert.match(player.reviewElement('terms').textContent, /Two.*數詞.*二/);
  const firstChoice = player.reviewElement('terms').children[0].children[0].children[0];
  assert.equal(firstChoice.disabled, false);
  firstChoice.checked = false;
  firstChoice.dispatchEvent(new Event('change'));
  player.reviewElement('save').dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(Array.from(requests.find((message) => message.type === 'bce-review-save-words').words, ({ text }) => text),
    ['Two']);
  player.reviewElement('close').dispatchEvent(new Event('click'));
  entry.dispatchEvent(new Event('click'));
  await flush();
  assert.match(player.reviewElement('terms').textContent, /Two/);
  assert.equal(requests.filter((message) => message.type === 'bce-review-analyze').length, 1);
  player.navigate('next');
  assert.equal(player.reviewElement().hidden, true);
});

test('a manually saved caption is available in the current video review', async () => {
  const stored = { bceVocabularyEnabled: true };
  const player = await openPlayer(undefined, false, stored, { tab: captionsOn(), onReview({ type, sentence }) {
    if (type !== 'bce-review-save-sentence') return;
    stored.bceSavedSentences = [sentence];
    return { ok: true };
  } });
  player.go(2.5);
  player.toggle.dispatchEvent(new Event('click'));
  const capture = player.menuItem('capture-sentence');
  assert.ok(capture);
  capture.dispatchEvent(new Event('click'));
  await flush();
  const entry = player.menuItem('video-review');
  assert.ok(entry);
  entry.dispatchEvent(new Event('click'));
  await flush();
  assert.equal(player.reviewElement('sentences').textContent, 'Two基本 Two');
});

test('retrying a video review resumes from the failed batch', async () => {
  const starts = [];
  const cues = Array.from({ length: 81 }, (_, index) => ({ text: `Line ${index}`, start: index * 2, end: index * 2 + 2 }));
  const stored = { bceVocabularyEnabled: true };
  const player = await openPlayer(undefined, false, stored, { tab: captionsOn(), cues, onReview(message) {
    if (message.type !== 'bce-review-analyze') return { ok: true };
    starts.push(message.lines[0]);
    return starts.length === 2 ? { ok: false, error: 'timeout' } : { ok: true, words: [] };
  } });
  player.toggle.dispatchEvent(new Event('click'));
  player.menuItem('video-review').dispatchEvent(new Event('click'));
  await flush();
  const generate = player.reviewElement('generate');
  generate.dispatchEvent(new Event('click'));
  await flush();
  assert.match(player.reviewElement('status').textContent, /逾時/);
  player.reviewElement('close').dispatchEvent(new Event('click'));
  player.menuItem('video-review').dispatchEvent(new Event('click'));
  await flush();
  generate.dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(starts, ['Line 0', 'Line 80', 'Line 80']);
});

test('reopening a video review reuses its in-flight analysis', async () => {
  const pending = deferred();
  let calls = 0;
  const player = await openPlayer(undefined, false, { bceVocabularyEnabled: true }, { tab: captionsOn(),
    onReview({ type }) {
      if (type !== 'bce-review-analyze') return { ok: true };
      calls += 1;
      return pending.promise;
    },
  });
  player.toggle.dispatchEvent(new Event('click'));
  const entry = player.menuItem('video-review');
  entry.dispatchEvent(new Event('click'));
  await flush();
  const generate = player.reviewElement('generate');
  generate.dispatchEvent(new Event('click'));
  player.reviewElement('close').dispatchEvent(new Event('click'));
  entry.dispatchEvent(new Event('click'));
  await flush();
  generate.dispatchEvent(new Event('click'));
  pending.resolve({ ok: true, words: [] });
  await flush();
  assert.equal(calls, 1);
  assert.equal(generate.hidden, true);
});

test('vocabulary is off by default and can be re-enabled without losing saved words', async () => {
  const stored = { bceSavedWords: [{ videoId: 'test', language: 'en', text: 'Saved' }] };
  const copied = [];
  const lookedUp = [];
  const player = await openPlayer(undefined, false, stored, { tab: captionsOn(),
    onCopy: (text) => copied.push(text), onLookupWord: (word) => lookedUp.push(word),
  });

  player.clickWord();
  await flush();
  assert.deepEqual(copied, ['One']);
  assert.deepEqual(lookedUp, []);
  assert.equal(player.vocabulary.hidden, true);

  player.toggle.dispatchEvent(new Event('click'));
  player.menuItem('vocabulary-switch').dispatchEvent(new Event('click'));
  await flush();
  assert.equal(stored.bceVocabularyEnabled, true);
  assert.equal(player.vocabularyList.textContent, 'Saved');
  player.clickWord();
  assert.equal(lookedUp.length, 1);

  player.menuItem('vocabulary-switch').dispatchEvent(new Event('click'));
  await flush();
  assert.equal(stored.bceVocabularyEnabled, false);
  assert.equal(player.vocabulary.hidden, true);
  assert.equal(stored.bceSavedWords[0].text, 'Saved');
});

test('only clicking an original subtitle word records it and each click still copies', async () => {
  const saved = [];
  const copied = [];
  const player = await openPlayer(async () => '中文', false, {
    bceVocabularyEnabled: true,
    bceSettings: { glossary: 'One = 第一' },
  }, { tab: captionsOn(), onCopy: (text) => copied.push(text), onLookupWord: (word) => {
    saved.push(word);
    return { ok: true, analysis: { meaning: '一', partOfSpeech: '數詞', lemma: 'one' } };
  } });
  assert.equal(player.vocabulary.hidden, true);
  assert.deepEqual(saved, []);

  player.clickWord({ translated: true });
  player.clickWord();
  await flush();
  assert.deepEqual(copied, ['中文', 'One']);
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0].context }, { sentence: 'One', offset: 0 });
  const { videoId, language, text } = saved[0];
  assert.deepEqual({ videoId, language, text }, { videoId: 'test', language: 'en', text: 'One' });
  assert.match(player.vocabularyDetail?.textContent ?? '', /One.*詞義.*一.*詞性.*數詞.*原形.*one/);
  player.vocabularyChanged(saved);
  assert.equal(player.vocabulary.hidden, false);
  assert.equal(player.vocabulary.open, true);
  assert.equal(player.vocabularyList.textContent, 'One');
});

test('unavailable AI only displays the local translation and the lookup status', async () => {
  const player = await openPlayer(async () => '一', false, { bceVocabularyEnabled: true }, { tab: captionsOn(),
    onLookupWord: () => ({ ok: false, error: 'no-key' }),
  });
  player.clickWord();
  await flush();
  assert.match(player.vocabularyDetail.textContent, /詞義一.*尚未設定 API key/);
  assert.doesNotMatch(player.vocabularyDetail.textContent, /詞性|時態/);
});

test('a slower word lookup cannot replace the most recently selected word', async () => {
  let finishFirst;
  const first = new Promise((resolve) => { finishFirst = resolve; });
  const player = await openPlayer(undefined, false, { bceVocabularyEnabled: true }, { tab: captionsOn(),
    onLookupWord: ({ text }) => text === 'One' ? first : { ok: true, analysis: { meaning: '二', partOfSpeech: '數詞' } },
  });
  player.clickWord();
  player.go(2);
  player.clickWord();
  await flush();
  finishFirst({ ok: true, analysis: { meaning: '一', partOfSpeech: '數詞' } });
  await flush();
  assert.match(player.vocabularyDetail?.textContent ?? '', /Two.*二/);
});

test('reopening a video shows only its saved words in a collapsed panel', async () => {
  const player = await openPlayer(undefined, false, {
    bceVocabularyEnabled: true,
    bceSavedWords: [
      { videoId: 'test', language: 'en', text: 'First' },
      { videoId: 'silent', language: 'en', text: 'Other' },
    ],
  }, { tab: captionsOn() });
  assert.equal(player.vocabulary.hidden, false);
  assert.equal(player.vocabulary.open, false);
  assert.equal(player.vocabularyList.textContent, 'First');
  player.navigate('silent');
  await flush();
  assert.equal(player.vocabularyList.textContent, 'Other');
  assert.equal(player.vocabulary.hidden, true);
  player.toggleCaptions();
  assert.equal(player.vocabulary.hidden, false);
  player.toggleCaptions();
  assert.equal(player.vocabulary.hidden, true);
});
