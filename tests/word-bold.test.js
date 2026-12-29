const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeBold, boldOffsets } = require('../word-bold');

const bolded = (text, functionWords) => boldOffsets(text, functionWords).map(([start, end]) => text.slice(start, end));

test('bolds the first half of each word and leaves function words alone', () => {
  assert.deepEqual(
    bolded('The ability to communicate complex ideas is one of the most valuable skills in professional life.'),
    ['abil', 'commun', 'comp', 'ide', 'valu', 'ski', 'profes', 'li'],
  );
  assert.deepEqual(bolded('the web and the road'), ['web', 'ro']);
});

test('function words are bolded whole when asked for', () => {
  assert.deepEqual(bolded('The ability to communicate is one of the most', true),
    ['The', 'abil', 'to', 'commun', 'is', 'one', 'of', 'the', 'most']);
  assert.deepEqual(bolded("I don't", true), ['I', 'don']);
});

test('contractions, single letters, digits and Chinese are not bolded', () => {
  assert.deepEqual(bolded("I don't think it’s a plan B; they couldn't, Anthropic's"), ['thi', 'pl', 'Anthr']);
  assert.deepEqual(bolded('中文 2026 English 混排'), ['Engl']);
});

test('capitalised abbreviations are words even when they spell a function word', () => {
  assert.deepEqual(bolded('Tell us about US and IT jobs in AI'), ['Te', 'US', 'IT', 'jo', 'AI']);
});

test('bolding is off by default and ignores other stored values', () => {
  assert.deepEqual(mergeBold(), { enabled: false, functionWords: false });
  assert.deepEqual(mergeBold({ enabled: true, ratio: 0.2 }), { enabled: true, functionWords: false });
  assert.deepEqual(mergeBold({ enabled: 'yes', functionWords: 1 }), { enabled: false, functionWords: false });
});
