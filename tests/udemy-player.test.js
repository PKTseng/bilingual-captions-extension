const test = require('node:test');
const assert = require('node:assert/strict');
const { Element, deferred, flush, openPlayer } = require('./player-harness');
const transcript = require('../transcript.js');

async function openLecture(stored = {}, selected = '關閉', waitForAiReply, requestUdemyTimedText) {
  const location = new URL('https://www.udemy.com/course/nodejs-the-complete-guide/learn/lecture/11562990?start=0#overview');
  const cue = new Element();
  const controls = new Element();
  const options = ['關閉', '簡體中文 [自動]', '英語'].map((label) => ({
    textContent: label,
    isConnected: true,
    getAttribute: (name) => name === 'aria-checked' ? String(selected === label) : null,
    click() { selected = label; },
  }));
  const player = await openPlayer(async (text) => `翻譯 ${text}`, false, stored, {
    location,
    waitForAiReply,
    playerSelector: '[data-purpose="shaka-video-player"]',
    playerElements: {
      '[data-purpose="video-controls"]': controls,
      '[data-purpose="captions-dropdown-menu"] [role="menuitemradio"]': options,
      get '[data-purpose="captions-dropdown-menu"] [aria-checked="true"]'() {
        return options.find((option) => option.textContent === selected);
      },
      '[data-purpose="captions-cue-text"]': [cue],
    },
    bcePageBridge: { requestUdemyTimedText },
    bceTranscript: transcript,
  });
  return { player, cue, controls, selected: () => selected, options };
}

test('Udemy opens English CC, translates each displayed cue and restores the prior CC setting', async () => {
  const { player, cue, controls, selected } = await openLecture({}, '簡體中文 [自動]');
  assert.ok(controls.contains(player.toggle));
  player.toggleCaptions();
  await flush();
  assert.equal(selected(), '英語');
  assert.equal(player.status().videoId, 'udemy:11562990');
  assert.equal(player.status().language, 'en');

  cue.textContent = 'Run npm start';
  player.go(14);
  await flush();
  assert.equal(player.original.textContent, 'Run npm start');
  assert.equal(player.line.textContent, '翻譯 Run npm start');

  cue.textContent = '';
  player.go(15);
  assert.equal(player.overlay.classList.contains('bce-shown'), false);
  player.toggleCaptions();
  assert.equal(selected(), '簡體中文 [自動]');
});

test('Udemy joins available timed captions and switches at the next sentence even if its native text lags', async () => {
  const { player, cue, options } = await openLecture({ bceCaptionsEnabled: true }, '關閉', undefined,
    async () => ({ language: 'en', source: 'Udemy 英文字幕軌', cues: transcript.sentenceCues([
      { start: 10, end: 11, text: 'Run npm start' },
      { start: 11, end: 13, text: 'to launch the server.' },
      { start: 13, end: 15, text: 'Open the browser.' },
    ]) }));
  cue.textContent = 'Run npm start';
  player.go(10);
  await flush();
  assert.equal(player.original.textContent, 'Run npm start to launch the server.');
  assert.equal(player.line.textContent, '翻譯 Run npm start to launch the server.');
  player.go(13);
  await flush();
  assert.equal(player.original.textContent, 'Open the browser.');
  assert.equal(player.line.textContent, '翻譯 Open the browser.');
  player.go(15);
  assert.equal(player.overlay.hidden, true);
  player.seek(10);
  assert.equal(player.overlay.hidden, false);
  options[1].click();
  player.go(11);
  assert.equal(player.overlay.hidden, true);
});

test('Udemy shows a long bilingual sentence in short pieces at the cue boundaries', async () => {
  const first = 'When you finish installing the dependencies and starting the development server';
  const second = 'open your browser to check that the application is running locally.';
  const { player, cue } = await openLecture({ bceCaptionsEnabled: true }, '關閉', undefined,
    async () => ({ language: 'en', source: 'Udemy 英文字幕軌', cues: transcript.sentenceCues([
      { start: 10, end: 15, text: first },
      { start: 15, end: 19, text: second },
    ]) }));
  cue.textContent = first;
  player.go(14.99);
  await flush();
  assert.equal(player.original.textContent, first);
  assert.equal(player.line.textContent, `翻譯 ${first}`);
  player.go(15);
  await flush();
  assert.equal(player.original.textContent, second);
  assert.equal(player.line.textContent, `翻譯 ${second}`);
});

test('Udemy sends earlier captions as context while their AI replies are pending', async () => {
  const { player, cue } = await openLecture({ bceCaptionsEnabled: true, bceSettings: { tier: 'ai' } });
  cue.textContent = 'Download the starter project.';
  player.go(10);
  await flush();
  cue.textContent = 'You can find my state attached to this video.';
  player.go(13);
  await flush();

  const request = JSON.parse(player.payloads[1].messages[1].content);
  assert.deepEqual(request.context, ['Download the starter project.']);
  player.respond();
});

test('Udemy sends course context on the first cue and requests a replacement for the old literal translation', async () => {
  const text = 'can find my state attached to this video so that you can start right at the same point as I do.';
  const { DEFAULT_SETTINGS } = require('../settings');
  const model = `${DEFAULT_SETTINGS.ai.provider}/${DEFAULT_SETTINGS.ai.model}`;
  const oldKey = `bceTx4:udemy:11562990|${model}~udemy-context`;
  const { player, cue } = await openLecture({
    bceCaptionsEnabled: true,
    bceSettings: { tier: 'ai' },
    [oldKey]: { lines: [[text, '可以找到附在這部影片上的我的狀態。']] },
  });
  cue.textContent = text;
  player.go(10);
  await flush();

  assert.equal(player.payloads.length, 1, 'The previous translation must be requested again');
  const [system, user] = player.payloads[0].messages;
  const request = JSON.parse(user.content);
  assert.deepEqual(request.lines, [text]);
  assert.deepEqual(request.context, []);
  assert.equal(request.video.course, 'nodejs the complete guide');
  assert.match(system.content, /state[^\n]*專案檔案/);
  assert.match(system.content, /component state[^\n]*元件狀態/);
  player.respond();
});

test('Udemy leaves pre-seek captions out of the new position’s AI context', async () => {
  const { player, cue } = await openLecture({ bceCaptionsEnabled: true, bceSettings: { tier: 'ai' } },
    '關閉', () => Promise.resolve());
  cue.textContent = 'Install the dependencies first.';
  player.go(10);
  await flush();
  cue.textContent = 'Open the debugger.';
  player.seek(300);
  await flush();

  const request = JSON.parse(player.payloads[1].messages[1].content);
  assert.deepEqual(request.context, []);
});

test('Udemy displays the current AI result without waiting for the previous cue’s request', async () => {
  const first = deferred();
  const second = deferred();
  const { player, cue } = await openLecture({ bceCaptionsEnabled: true, bceSettings: { tier: 'ai' } },
    '關閉', ([text]) => text === 'Start the server.' ? first.promise : second.promise);
  cue.textContent = 'Start the server.';
  player.go(10);
  await flush();
  cue.textContent = 'Open the browser.';
  player.go(12);
  await flush();
  cue.textContent = 'Start the server.';
  player.go(14);
  await flush();
  first.resolve();
  await flush();

  assert.equal(player.line.textContent, 'AI Start the server.');
  second.resolve();
});

test('Udemy clears the previous cue and ignores a manually selected non-English track', async () => {
  const { player, cue, options } = await openLecture({ bceCaptionsEnabled: true });
  cue.textContent = 'Run npm start';
  player.go(14);
  await flush();
  assert.equal(player.overlay.classList.contains('bce-shown'), true);

  options[1].click();
  cue.textContent = 'Una selección distinta';
  player.go(15);
  assert.equal(player.overlay.classList.contains('bce-shown'), false);
  player.toggleCaptions();
  assert.equal(options[1].getAttribute('aria-checked'), 'true');
});

test('Udemy passes the displayed English cue and personal glossary to AI translation', async () => {
  const { player, cue } = await openLecture({ bceCaptionsEnabled: true,
    bceSettings: { tier: 'ai', glossary: 'package = 套件' } });
  cue.textContent = 'Install the package';
  player.go(10);
  await flush();

  const request = JSON.parse(player.payloads[0].messages[1].content);
  assert.deepEqual(request.lines, ['Install the package']);
  assert.deepEqual(request.glossary, { package: '套件' });
  assert.equal(player.line.textContent, '翻譯 Install the package');

  player.respond();
  await flush();
  assert.equal(player.line.textContent, 'AI Install the package');
});
