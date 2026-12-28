// Auto captions are read whole once (the scan) before they are translated,
// and what the scan found goes with every batch after it.
const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../ai-translator.js');
const store = require('../translation-store.js');

const noWait = async () => {};
const isScan = (payload) => /字幕校對員/.test(payload.messages[0].content);
const userOf = (payload) => JSON.parse(payload.messages[1].content);
const batchReply = (lines) => ({ ok: true, text: JSON.stringify({ t: lines.map((l) => `中:${l}`), s: lines }) });
const SCAN = { fixes: [['cloud code', 'Claude Code'], ['hours in a strawberry', "r's in strawberry"]], names: ['Claude Code', 'Levent Alpöge'] };

function fakeSend({ scan = SCAN, scanGate } = {}) {
  const calls = [];
  const send = async (payload) => {
    calls.push(payload);
    if (isScan(payload)) {
      if (scanGate) await scanGate;
      return typeof scan === 'function' ? scan(payload) : { ok: true, text: `\`\`\`json\n${JSON.stringify(scan)}\n\`\`\`` };
    }
    return batchReply(userOf(payload).lines);
  };
  return { calls, send };
}

test('the translation prompt carries the faithful-translation and correction rules', () => {
  const plain = ai.systemPrompt();
  assert.match(plain, /不可省略、摘要或合併改寫/);
  assert.match(plain, /對吧？/);
  assert.match(plain, /模型名/);
  assert.match(plain, /照原話翻譯/);
  const fixing = ai.systemPrompt({ fixSource: true });
  assert.match(fixing, /Claude 被聽成 cloud/);
  assert.match(fixing, /不要猜/);
  assert.doesNotMatch(fixing, /fixes|names/);
  const withScan = ai.systemPrompt({ fixSource: true, hasFixes: true, hasNames: true });
  assert.match(withScan, /fixes 是通讀整部影片/);
  assert.match(withScan, /names 是這部影片/);
  const japanese = ai.systemPrompt({ languageName: '日文', fixSource: true });
  assert.doesNotMatch(japanese, /right\?|cloud/);
  // Articles keep their own wording.
  assert.doesNotMatch(ai.systemPrompt({ article: true }), /逐句忠實/);
});

test('the transcript is cut into parts of unique lines', () => {
  const lines = ['a'.repeat(6), 'b'.repeat(6), 'a'.repeat(6), '', '  ', 'c'.repeat(6)];
  assert.deepEqual(ai.chunkTranscript(lines, 14), [['aaaaaa', 'bbbbbb'], ['cccccc']]);
  assert.deepEqual(ai.chunkTranscript([]), []);
  const [system, user] = ai.buildScanMessages(['x'], { video: { title: 'T' }, languageName: '英文' }, { part: 2, parts: 3 });
  assert.match(system.content, /第 2 段/);
  assert.match(system.content, /"fixes"/);
  assert.deepEqual(JSON.parse(user.content), { video: { title: 'T' }, lines: ['x'] });
});

test('parseScanReply keeps short real fixes and names, once each', () => {
  const reply = '```json\n' + JSON.stringify({
    fixes: [['cloud', 'Claude'], ['Cloud', 'Claude Code'], ['same', 'same'], ['x'.repeat(81), 'y'], 'bad', ['', 'z']],
    names: ['Claude', ' claude ', 42, 'Fable'],
  }) + '\n```';
  assert.deepEqual(ai.parseScanReply(reply), { fixes: [['cloud', 'Claude']], names: ['Claude', 'Fable'] });
  assert.deepEqual(ai.parseScanReply('{}'), { fixes: [], names: [] });
  assert.throws(() => ai.parseScanReply('no json'));
});

test('a batch carries only the fixes found in its lines, and only for auto captions', () => {
  const lines = ['so in cloud code we'];
  const payload = JSON.parse(ai.buildMessages({ lines, context: [] }, { fixSource: true, scan: SCAN })[1].content);
  assert.deepEqual(payload.fixes, { 'cloud code': 'Claude Code' });
  assert.deepEqual(payload.names, SCAN.names);
  assert.deepEqual(Object.keys(payload), ['fixes', 'names', 'context', 'lines']);
  const manual = JSON.parse(ai.buildMessages({ lines, context: [] }, { scan: SCAN })[1].content);
  assert.deepEqual(Object.keys(manual), ['context', 'lines']);
});

test('auto captions are scanned first, and every batch after it uses the scan', async () => {
  const transcript = ['welcome to cloud code', 'how many hours in a strawberry', 'thanks'];
  const { calls, send } = fakeSend();
  const scans = [];
  const t = ai.createAiTranslator({
    tier: 'ai', getSentences: () => transcript, send, wait: noWait,
    getTranscript: () => transcript,
    getContext: () => ({ fixSource: true, languageName: '英文', video: { title: 'Claude Code demo' } }),
    onScan: (scan) => scans.push(scan),
  });
  assert.equal(await t.translate('welcome to cloud code'), '中:welcome to cloud code');
  assert.ok(isScan(calls[0]));
  assert.deepEqual(userOf(calls[0]).lines, transcript);
  const batch = calls.find((call) => !isScan(call));
  assert.deepEqual(userOf(batch).fixes, { 'cloud code': 'Claude Code', 'hours in a strawberry': "r's in strawberry" });
  assert.match(batch.messages[0].content, /fixes 是通讀整部影片/);
  assert.deepEqual(scans, [SCAN]);
  await t.translate('thanks');
  assert.equal(calls.filter(isScan).length, 1, 'the scan runs once');
});

test('a saved scan is used without scanning again; manual captions are never scanned', async () => {
  const transcript = ['in cloud code'];
  const { calls, send } = fakeSend();
  const t = ai.createAiTranslator({
    tier: 'ai', getSentences: () => transcript, send, wait: noWait, scan: SCAN,
    getTranscript: () => transcript, getContext: () => ({ fixSource: true }),
  });
  await t.translate('in cloud code');
  assert.equal(calls.length, 1);
  assert.deepEqual(userOf(calls[0]).fixes, { 'cloud code': 'Claude Code' });

  const manual = fakeSend();
  const m = ai.createAiTranslator({
    tier: 'ai', getSentences: () => transcript, send: manual.send, wait: noWait,
    getTranscript: () => transcript, getContext: () => ({ fixSource: false }),
  });
  await m.translate('in cloud code');
  assert.equal(manual.calls.filter(isScan).length, 0);
});

test('a slow scan holds a batch only briefly, but prefetch waits for all of it', async () => {
  const transcript = Array.from({ length: 30 }, (_, i) => `cloud code ${i}`);
  let release;
  const scanGate = new Promise((resolve) => { release = resolve; });
  const { calls, send } = fakeSend({ scanGate });
  const t = ai.createAiTranslator({
    tier: 'ai', getSentences: () => transcript, send, wait: noWait, scanWaitMs: 20,
    getTranscript: () => transcript, getContext: () => ({ fixSource: true }),
  });
  assert.equal(await t.translate('cloud code 0'), '中:cloud code 0');
  const early = calls.find((call) => !isScan(call));
  assert.equal(userOf(early).fixes, undefined, 'the first batch did not wait for the scan');

  // The follow-up batch a fresh start sends goes out too.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const before = calls.length;
  const whole = t.prefetch(transcript);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls.length, before, 'prefetch waits for the scan');
  release();
  assert.equal(await whole, true);
  const later = calls.slice(before).filter((call) => !isScan(call));
  assert.ok(later.length > 0);
  assert.ok(later.every((call) => userOf(call).fixes?.['cloud code'] === 'Claude Code'));
});

test('a failed scan part is not saved, and the captions are translated anyway', async () => {
  const transcript = ['a'.repeat(ai.SCAN_CHUNK_CHARS), 'cloud code b'];
  let parts = 0;
  const { calls, send } = fakeSend({
    scan: () => (++parts === 1 ? { ok: false, error: 'http-401' } : { ok: true, text: JSON.stringify(SCAN) }),
  });
  const scans = [];
  const t = ai.createAiTranslator({
    tier: 'ai', getSentences: () => transcript, send, wait: noWait,
    getTranscript: () => transcript, getContext: () => ({ fixSource: true }), onScan: (scan) => scans.push(scan),
  });
  assert.equal(await t.translate('cloud code b'), '中:cloud code b');
  assert.equal(calls.filter(isScan).length, 2);
  assert.deepEqual(scans, [], 'a partial scan is not saved, so the next visit scans again');
  const batch = calls.find((call) => !isScan(call) && userOf(call).lines.includes('cloud code b'));
  assert.deepEqual(userOf(batch).fixes, { 'cloud code': 'Claude Code' }, 'the part that worked is still used');
});

function fakeArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys === null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items) { Object.assign(data, items); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}

test('the store keeps the scan next to the saved lines', async () => {
  const area = fakeArea();
  const s = store.createTranslationStore({ area, setTimer: () => 1, clearTimer() {} });
  s.save('v', 'm', 'a', '甲');
  s.saveScan('v', 'm', { fixes: [['cloud', 'Claude'], ['bad']], names: ['Claude', ''] });
  await s.flush();
  s.save('v', 'm', 'b', '乙');
  await s.flush();
  const loaded = await s.load('v', 'm');
  assert.deepEqual(loaded.scan, { fixes: [['cloud', 'Claude']], names: ['Claude'] });
  assert.deepEqual([...loaded.translations], [['a', '甲'], ['b', '乙']]);
  assert.equal((await s.load('v', 'other')).scan, undefined);
  assert.ok(Object.keys(area.data).every((key) => !key.includes(':') || key.startsWith('bceTx6:')));
});
