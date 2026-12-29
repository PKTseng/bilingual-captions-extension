const test = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../settings.js');
const store = require('../translation-store.js');
const { Element, flush, deferred, openPlayer, captionsOn } = require('./player-harness.js');

test('an embedded player can open bilingual captions with its YouTube translation track', async () => {
  const controls = new Element();
  const surface = new Element();
  controls.closest = (selector) => selector === '#player-controls' ? surface : null;
  let ccOn = false;
  const cc = {
    getAttribute: (key) => key === 'aria-pressed' ? String(ccOn) : null,
    getClientRects: () => [1],
    click() { ccOn = !ccOn; },
  };
  const timed = {
    cues: [{ start: 0, end: 2, text: 'Hello' }, { start: 2, end: 4, text: 'Hello' }],
    source: 'YouTube 英文字幕',
    language: 'en',
  };
  const session = await openPlayer(undefined, false, {}, {
    location: new URL('https://www.youtube-nocookie.com/embed/0vZ_UVLhSQQ?enablejsapi=1'),
    featurePolicy: { allowsFeature: (name) => name !== 'translator' },
    pageElements: {
      '#player-control-overlay .player-controls-top-right': controls,
      '#player-control-overlay .ytmClosedCaptioningButtonButton': cc,
    },
    bcePageBridge: {
      cachedTimedText: () => undefined,
      requestTimedText: async () => timed,
      requestVideoDetails: async () => ({}),
      cachedVideoDetails: () => undefined,
      requestYoutubeTranslation: async () => [
        { start: 0, end: 2.2, text: '你好' },
        { start: 2.25, end: 4, text: '哈囉' },
      ],
    },
  });
  assert.ok(controls.contains(session.toggle));
  assert.ok(surface.children.some((element) => element.className === 'bce-overlay'));
  session.menuSwitch();
  await flush();
  assert.equal(session.status().videoId, '0vZ_UVLhSQQ');
  assert.equal(ccOn, true);
  assert.equal(session.original.textContent, 'Hello');
  assert.equal(session.line.textContent, '你好');
  session.go(2.1);
  assert.equal(session.line.textContent, '');
  session.go(2.5);
  assert.equal(session.line.textContent, '哈囉');
  session.popupSwitch(false);
  assert.equal(session.playingCaptions(), false);
  assert.equal(ccOn, false);
});

async function playerSession(translate, live = false, stored = {}) {
  const session = await openPlayer(translate, live, stored);
  session.toggleCaptions();
  await flush();
  if (live) {
    session.say('One.');
    await flush();
  }
  assert.equal(session.line.textContent, live ? '基本 One.' : '基本 One');
  session.select('ai');
  await flush();
  return session;
}

test('turning captions on covers only the current video', async () => {
  const session = await openPlayer();
  assert.equal(session.playingCaptions(), false);
  session.menuSwitch();
  assert.equal(session.playingCaptions(), true);
  session.navigate('next');
  assert.equal(session.playingCaptions(), false);
  assert.equal(session.status().enabled, false);
  assert.equal(session.toggle.getAttribute('aria-pressed'), 'false');
  session.toggleCaptions();
  assert.equal(session.playingCaptions(), true);
});

test('reloading or returning to the video keeps its captions on until they are turned off', async () => {
  const tab = {};
  const first = await openPlayer(undefined, false, {}, { tab });
  first.toggleCaptions();
  const reloaded = await openPlayer(undefined, false, {}, { tab });
  assert.equal(reloaded.playingCaptions(), true);
  reloaded.navigate('next');
  assert.equal(reloaded.playingCaptions(), false);
  reloaded.navigate('test');
  assert.equal(reloaded.playingCaptions(), true);
  reloaded.toggleCaptions();
  assert.equal((await openPlayer(undefined, false, {}, { tab })).playingCaptions(), false);
});

test('new tabs start with captions off, also when an older version saved them as on', async () => {
  const stored = { bceCaptionsEnabled: true };
  (await openPlayer(undefined, false, stored)).toggleCaptions();
  assert.equal((await openPlayer(undefined, false, stored)).playingCaptions(), false);
});

test('captions still work for the current video when the tab storage is blocked', async () => {
  const blocked = () => { throw new Error('SecurityError'); };
  const session = await openPlayer(undefined, false, {},
    { sessionStorage: { getItem: blocked, setItem: blocked, removeItem: blocked } });
  session.toggleCaptions();
  assert.equal(session.playingCaptions(), true);
  session.navigate('next');
  assert.equal(session.playingCaptions(), false);
});

test('the toolbar popup switches the captions of the current video', async () => {
  const session = await openPlayer();
  session.readyState(0);
  assert.equal(session.popupSwitch(true).enabled, true);
  assert.equal(session.playingCaptions(), false);
  session.readyState(4);
  assert.equal(session.playingCaptions(), true);
  assert.equal(session.popupSwitch(false).enabled, false);
  assert.equal(session.playingCaptions(), false);
  session.popupSwitch(true);
  session.navigate('next');
  assert.equal(session.playingCaptions(), false);
});

for (const state of ['downloadable', 'downloading', 'available']) {
  test('automatic basic translation handles a model that is ' + state, async () => {
    const activation = { isActive: false };
    let creates = 0;
    const Translator = {
      availability: async () => state,
      create: async () => {
        creates++;
        if (state !== 'available' && !activation.isActive) throw new Error('User activation required');
        return { translate: async (s) => '本機 ' + s, destroy() {} };
      },
    };
    const session = await openPlayer(undefined, false, {},
      { tab: captionsOn(), Translator, navigator: { userActivation: activation } });
    if (state !== 'available') {
      assert.equal(creates, 0);
      assert.equal(session.playingCaptions(), true);
      assert.equal(session.notice.hidden, false);
      assert.equal(session.download.hidden, false);
      activation.isActive = true;
      session.download.dispatchEvent(new Event('click'));
      activation.isActive = false;
      await flush();
    }
    assert.equal(creates, 1);
    assert.equal(session.line.textContent, '本機 One');
  });
}

test('switching from AI to basic offers the model download and turning off cancels it', async () => {
  let creates = 0;
  const Translator = { availability: async () => 'downloadable', create() { creates++; } };
  const session = await openPlayer(undefined, false, { bceSettings: { tier: 'ai' } }, { tab: captionsOn(), Translator });
  session.select('basic');
  await flush();
  assert.equal(creates, 0);
  assert.equal(session.download.hidden, false);
  session.toggleCaptions();
  assert.equal(session.download.hidden, true);
  session.download.dispatchEvent(new Event('click'));
  assert.equal(creates, 0);
});

test('a late availability check cannot show the download prompt in original-only mode', async () => {
  const check = deferred();
  const session = await openPlayer(undefined, false, {},
    { tab: captionsOn(), Translator: { availability: () => check.promise } });
  session.display('original');
  check.resolve('downloadable');
  await flush();
  assert.equal(session.download.hidden, true);
  assert.equal(session.playingCaptions(), true);
});

test('manually enabling basic translation can use the current gesture immediately', async () => {
  const activation = { isActive: false };
  let usedGesture = false;
  const session = await openPlayer(undefined, false, {}, {
    navigator: { userActivation: activation },
    Translator: {
      availability: async () => 'downloadable',
      create: async () => {
        usedGesture = activation.isActive;
        return { translate: async (s) => '本機 ' + s, destroy() {} };
      },
    },
  });
  activation.isActive = true;
  session.menuSwitch();
  activation.isActive = false;
  await flush();
  assert.equal(usedGesture, true);
  assert.equal(session.download.hidden, true);
  assert.equal(session.line.textContent, '本機 One');
});

test('a prefetched Chrome caption stays readable until the matching AI caption arrives', async () => {
  const session = await playerSession();
  session.go(2);
  assert.equal(session.line.textContent, '基本 Two');
  session.respond();
  await flush();
  assert.equal(session.line.textContent, 'AI Two');
});

test('Chrome supplies an uncached visible line during an AI delay', async () => {
  const session = await playerSession();
  session.go(180);
  await flush();
  assert.equal(session.line.textContent, '基本 Three');
  session.respond();
  await flush();
  assert.equal(session.line.textContent, 'AI Three');
});

test('a late Chrome result cannot overwrite AI', async () => {
  const chromeReply = deferred();
  const session = await playerSession(async (text) => text === 'Three' ? chromeReply.promise : '基本 ' + text);
  session.go(180);
  session.respond();
  await flush();
  chromeReply.resolve('基本 Three');
  await flush();
  assert.equal(session.line.textContent, 'AI Three');
});

test('live captions use the local translation while waiting for AI', async () => {
  const session = await playerSession(undefined, true);
  session.say('Two.');
  await flush();
  assert.equal(session.line.textContent, '基本 Two.');
  session.respond();
  await flush();
  assert.equal(session.line.textContent, 'AI Two.');
});

test('switching back to Chrome ignores a pending AI response', async () => {
  const session = await playerSession();
  session.go(2);
  session.select('basic');
  session.respond();
  await flush();
  assert.equal(session.line.textContent, '基本 Two');
});

test('the player button pulses until an AI translation reaches the screen', async () => {
  const session = await playerSession();
  const { toggle } = session;
  assert.match(toggle.textContent, /AI…/);
  assert.ok(session.indicator.classList.contains('bce-waiting'));
  session.go(100); // No visible cue, even after AI finishes prefetching.
  session.respond();
  await flush();
  assert.match(toggle.textContent, /AI…/);
  assert.equal(session.toast.textContent, '');
  session.go(180);
  assert.match(toggle.textContent, /AI$/);
  assert.equal(session.toast.textContent, '已切換為 AI 翻譯');
  assert.equal(session.toast.classList.contains('bce-visible'), true);
  assert.equal(session.indicator.classList.contains('bce-waiting'), false);
  assert.equal(session.line.textContent, 'AI Three');
  session.select('basic');
  await flush();
  assert.match(toggle.textContent, /Chrome$/);
  assert.equal(session.toast.classList.contains('bce-visible'), false);
});

test('identical Chrome and AI wording still completes the switch', async () => {
  const session = await playerSession(async (text) => text === 'Two' ? 'AI Two' : '基本 ' + text);
  session.go(2);
  assert.match(session.toggle.textContent, /AI…/);
  assert.equal(session.toast.textContent, '');
  session.respond();
  await flush();
  assert.match(session.toggle.textContent, /AI$/);
  assert.equal(session.toast.textContent, '已切換為 AI 翻譯');
  session.toast.classList.remove('bce-visible'); // After the notification has faded.
  session.go(180);
  await flush();
  assert.equal(session.line.textContent, 'AI Three');
  assert.equal(session.toast.classList.contains('bce-visible'), false);
});

test('fallback, original-only mode and stopping clear the AI indicator', async () => {
  const session = await playerSession();
  session.respond('no-key');
  await flush();
  assert.match(session.toggle.textContent, /Chrome$/);
  session.display('original');
  assert.match(session.toggle.textContent, /原文$/);
  session.toggleCaptions();
  assert.equal(session.toggle.textContent, 'Dual');
});

test('AI translations saved on an earlier visit show at once and are not sent again', async () => {
  const model = settings.DEFAULT_SETTINGS.ai;
  const key = store.recordKey('test', `${model.provider}/${model.model}`);
  const session = await playerSession(undefined, false, { [key]: { lines: [['One', '存 One'], ['Two', '存 Two']] } });
  await flush();
  assert.equal(session.line.textContent, '存 One');
  session.go(2);
  await flush();
  assert.equal(session.line.textContent, '存 Two');
  assert.match(session.toggle.textContent, /AI$/);
  assert.deepEqual(session.sent, []);
  // Only the line that was never translated goes to the AI service.
  session.go(180);
  await flush();
  assert.deepEqual(session.sent, ['Three']);
  session.respond();
  await flush();
  assert.equal(session.line.textContent, 'AI Three');
});

test('replay starts the held sentence over just before its first word and resumes playback', async () => {
  const session = await openPlayer();
  session.toggleCaptions();
  await flush();
  session.go(3);
  assert.equal(session.replay.hidden, false);
  session.video.paused = true;
  session.replay.dispatchEvent(new Event('click'));
  assert.ok(Math.abs(session.video.currentTime - 1.8) < 1e-9);
  assert.equal(session.video.paused, false);
});

test('replay undoes the caption timing shift so the sentence still starts on its first word', async () => {
  const session = await openPlayer();
  session.toggleCaptions();
  await flush();
  // Captions 0.5 s earlier: the cue starting at 2 s shows from 1.5 s of video.
  session.toggle.dispatchEvent(new Event('click'));
  session.menuItem('timing').dispatchEvent(new Event('click'));
  session.menuItem('earlier').dispatchEvent(new Event('click'));
  session.go(2.5);
  session.replay.dispatchEvent(new Event('click'));
  assert.ok(Math.abs(session.video.currentTime - 1.3) < 1e-9);
});

test('live captions have no start time, so replay stays hidden', async () => {
  const session = await playerSession(undefined, true);
  assert.equal(session.replay.hidden, true);
  const before = session.video.currentTime;
  session.replay.dispatchEvent(new Event('click'));
  assert.equal(session.video.currentTime, before);
});

test('the toolbar popup hears what the tab is showing', async () => {
  const session = await openPlayer();
  assert.deepEqual(
    { ...session.status(), translation: undefined },
    { videoId: 'test', enabled: false, running: false, source: '', language: undefined, translation: undefined, notice: '' },
  );
  session.toggleCaptions();
  await flush();
  const status = session.status();
  assert.equal(status.enabled, true);
  assert.equal(status.running, true);
  assert.match(status.translation, /基本/);
});

test('the caption background is off by default and the menu switch saves each change', async () => {
  const stored = {};
  const session = await openPlayer(undefined, false, stored);
  assert.equal(session.card.dataset.background, 'none');
  session.toggle.dispatchEvent(new Event('click'));
  const backgroundSwitch = () => session.menuItem('background');
  assert.equal(backgroundSwitch().getAttribute('role'), 'menuitemcheckbox');
  assert.equal(backgroundSwitch().getAttribute('aria-checked'), 'false');
  backgroundSwitch().dispatchEvent(new Event('click'));
  await flush();
  assert.equal(session.card.dataset.background, 'shade');
  assert.equal(backgroundSwitch().getAttribute('aria-checked'), 'true');
  assert.equal(stored.bceCaptionBackground, 'shade');
  const reopened = await openPlayer(undefined, false, stored);
  assert.equal(reopened.card.dataset.background, 'shade');

  backgroundSwitch().dispatchEvent(new Event('click'));
  await flush();
  assert.equal(session.card.dataset.background, 'none');
  assert.equal(backgroundSwitch().getAttribute('aria-checked'), 'false');
  assert.equal(stored.bceCaptionBackground, 'none');
});

test('the background switch preserves a saved dark background and reflects changes from other tabs', async () => {
  const session = await openPlayer(undefined, false, { bceCaptionBackground: 'dark' });
  assert.equal(session.card.dataset.background, 'dark');
  session.toggle.dispatchEvent(new Event('click'));
  assert.equal(session.menuItem('background').getAttribute('aria-checked'), 'true');

  session.backgroundFromOtherTab('none');
  assert.equal(session.card.dataset.background, 'none');
  assert.equal(session.menuItem('background').getAttribute('aria-checked'), 'false');
  const unknown = await openPlayer(undefined, false, { bceCaptionBackground: 'neon' });
  assert.equal(unknown.card.dataset.background, 'none');
});
