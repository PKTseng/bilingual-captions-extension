const test = require('node:test');
const assert = require('node:assert/strict');
const { openPlayer } = require('./player-harness.js');

test('the 0 key stays with YouTube while bilingual captions are on', async () => {
  const stored = {};
  const session = await openPlayer(undefined, false, stored);
  session.toggleCaptions();
  const size = () => stored.bceCaptionFontPercent;

  const plus = session.press('+');
  assert.deepEqual([plus.defaultPrevented, size()], [true, 150]);

  const zero = session.press('0');
  assert.deepEqual([zero.defaultPrevented, size()], [false, 150]);

  const minus = session.press('-');
  assert.deepEqual([minus.defaultPrevented, size()], [true, 125]);
});
