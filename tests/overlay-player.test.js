const test = require('node:test');
const assert = require('node:assert/strict');
const { Element, openPlayer } = require('./player-harness.js');

test('YouTube captions keep the same clearance when playback controls appear and hide', async () => {
  const player = new Element();
  player.clientHeight = 565;
  player.getBoundingClientRect = () => ({ bottom: 565 });
  player.classList.add('ytp-autohide');
  const progress = {
    getClientRects: () => player.classList.contains('ytp-autohide') ? [] : [1],
    getBoundingClientRect: () => ({ top: 491 }),
  };
  const session = await openPlayer(undefined, false, {}, {
    player,
    playerElements: { '.ytp-progress-bar-container': progress },
  });
  const bottom = () => session.overlay.style.getPropertyValue('--bce-bottom');

  const beforeHover = bottom();
  player.classList.remove('ytp-autohide');
  session.go(0);
  const duringHover = bottom();
  player.classList.add('ytp-autohide');
  session.go(0);

  assert.deepEqual([beforeHover, duringHover, bottom()], ['86px', '86px', '86px']);
});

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
