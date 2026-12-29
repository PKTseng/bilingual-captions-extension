const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Element, flush } = require('./player-harness.js');

// Runs popup.js against a tab whose frames answer like content.js does.
async function openPopup({ top, embedded } = {}) {
  const elements = {};
  const document = {
    querySelector: (selector) => elements[selector] ??= new Element(),
    createElement: () => new Element(),
  };
  const messages = [];
  const saved = [];
  const answer = (report, message) => {
    if (!report) throw new Error('Receiving end does not exist.');
    if (message.type === 'bce-set-enabled' && report.videoId) report.enabled = message.enabled;
    return { ...report };
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../popup.js'), 'utf8'), {
    document,
    Option: class extends Element {},
    setTimeout: () => 1, clearTimeout() {}, setInterval() {},
    bceLanguages: require('../languages.js'),
    bceSettings: require('../settings.js'),
    bceUsage: require('../usage.js'),
    chrome: {
      tabs: {
        query: async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=test' }],
        sendMessage: async (tabId, message, options) => {
          messages.push({ tabId, ...message });
          return answer(options?.frameId === 0 ? top : embedded, message);
        },
      },
      storage: {
        local: { get: async () => ({}), set: async (values) => saved.push(values) },
        onChanged: { addListener() {} },
      },
    },
  });
  await flush();
  return {
    enabled: elements['#enabled'], status: elements['#status'], messages, saved,
    async switchTo(on) {
      elements['#enabled'].checked = on;
      elements['#enabled'].dispatchEvent(new Event('change'));
      await flush();
    },
  };
}

test('the popup switch shows and changes only the video in the front tab', async () => {
  const top = { videoId: 'test', enabled: false };
  const popup = await openPopup({ top });
  assert.equal(popup.enabled.disabled, false);
  assert.equal(popup.enabled.checked, false);
  await popup.switchTo(true);
  assert.equal(top.enabled, true);
  assert.equal(popup.enabled.checked, true);
  assert.deepEqual(popup.saved, []);
  assert.ok(popup.messages.every(({ tabId }) => tabId === 7));
});

test('the popup switch reaches a YouTube player embedded in the page', async () => {
  const embedded = { videoId: 'embedded', enabled: true };
  const popup = await openPopup({ embedded });
  assert.equal(popup.enabled.checked, true);
  await popup.switchTo(false);
  assert.equal(embedded.enabled, false);
  assert.equal(popup.enabled.checked, false);
});

test('the popup switch is unavailable without a video', async () => {
  for (const frames of [{}, { top: { videoId: null, enabled: false } }]) {
    const popup = await openPopup(frames);
    assert.equal(popup.enabled.disabled, true);
    assert.equal(popup.enabled.checked, false);
  }
});
