// Shared record formats for caption vocabulary and video reviews.
(() => {
  'use strict';

  const VOCABULARY_KEY = 'bceSavedWords';
  const VOCABULARY_ENABLED_KEY = 'bceVocabularyEnabled';
  const VIDEO_REVIEWS_KEY = 'bceVideoReviews';
  const SAVED_SENTENCES_KEY = 'bceSavedSentences';
  const MAX_SAVED_WORDS = 1000;
  const MAX_CONTEXT_LENGTH = 600;
  const MAX_REVIEW_WORDS = 240;
  const REVIEW_BATCH_LENGTH = 6000;
  const REVIEW_LINE_LENGTH = 2000;

  function validVideoLanguage(videoId, language) {
    return typeof videoId === 'string' && /^(?:[\w-]{1,64}|udemy:\d{1,20})$/.test(videoId)
      && typeof language === 'string' && /^[a-z]{2,3}$/.test(language);
  }

  function normalizeWordAnalysis(value) {
    const limited = (text, length) => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, length) : '';
    const meaning = limited(value?.meaning, 120);
    const partOfSpeech = limited(value?.partOfSpeech, 32);
    if (!meaning || !partOfSpeech) return;
    const lemma = limited(value.lemma, 64);
    const form = limited(value.form, 96);
    const note = limited(value.note, 120);
    return { meaning, partOfSpeech, ...(lemma && { lemma }), ...(form && { form }), ...(note && { note }) };
  }

  function normalizeSavedWord(word) {
    const { videoId, language, text, context } = word ?? {};
    if (!validVideoLanguage(videoId, language) || typeof text !== 'string') return;
    const trimmed = text.trim();
    if (trimmed.length > 128 || !/\p{L}/u.test(trimmed)) return;
    const entry = { videoId, language, text: trimmed };
    const { sentence, offset } = context ?? {};
    if (typeof sentence === 'string' && sentence.length <= MAX_CONTEXT_LENGTH && Number.isInteger(offset)
      && offset >= 0 && sentence.slice(offset, offset + trimmed.length) === trimmed) {
      entry.context = { sentence, offset };
      const analysis = normalizeWordAnalysis(word.analysis);
      if (analysis) entry.analysis = analysis;
    }
    return entry;
  }

  function wordContext(sentence, offset) {
    const start = Math.max(0, offset - Math.floor(MAX_CONTEXT_LENGTH / 2));
    return { sentence: sentence.slice(start, start + MAX_CONTEXT_LENGTH), offset: offset - start };
  }

  function sameSavedWord(left, right) {
    return left.videoId === right.videoId && left.language === right.language
      && left.text.normalize('NFC').toLowerCase() === right.text.normalize('NFC').toLowerCase();
  }

  function sameWordContext(left, right) {
    return left.context?.sentence === right.context?.sentence && left.context?.offset === right.context?.offset;
  }

  function preserveSavedWord(previous, suggestion) {
    return Boolean(previous?.analysis || (previous?.context && !sameWordContext(previous, suggestion)));
  }

  function withSavedWord(words, word) {
    return [word, ...words.filter((entry) => !sameSavedWord(entry, word)).slice(0, MAX_SAVED_WORDS - 1)];
  }

  function normalizeSavedSentence(input) {
    const { videoId, language, text, translation } = input ?? {};
    if (!validVideoLanguage(videoId, language) || typeof text !== 'string' || !text.trim()
      || text.length > REVIEW_LINE_LENGTH) return;
    return { videoId, language, text: text.trim(),
      translation: typeof translation === 'string' ? translation.trim().slice(0, REVIEW_LINE_LENGTH) : '' };
  }

  function normalizeReviewWords(input) {
    if (!Array.isArray(input) || input.length > MAX_REVIEW_WORDS) return [];
    return input.map(normalizeSavedWord).filter((word) => word?.analysis);
  }

  function clipReviewTrack(cues) {
    const batches = [];
    let lines = [];
    let length = 0;
    let hash = 2166136261;
    for (const cue of cues) {
      const line = cue.text.trim().slice(0, REVIEW_LINE_LENGTH);
      if (!line) continue;
      if (length + line.length > REVIEW_BATCH_LENGTH || lines.length === 80) {
        batches.push(lines);
        lines = [];
        length = 0;
      }
      lines.push(line);
      length += line.length;
      for (let i = 0; i < line.length; i += 1) hash = Math.imul(hash ^ line.charCodeAt(i), 16777619);
      hash = Math.imul(hash, 16777619);
    }
    if (lines.length) batches.push(lines);
    return { batches, signature: (hash >>> 0).toString(16) };
  }

  const api = {
    VOCABULARY_KEY, VOCABULARY_ENABLED_KEY, normalizeSavedWord, normalizeWordAnalysis,
    sameSavedWord, sameWordContext, preserveSavedWord, wordContext, withSavedWord,
    VIDEO_REVIEWS_KEY, SAVED_SENTENCES_KEY, MAX_REVIEW_WORDS, REVIEW_BATCH_LENGTH, REVIEW_LINE_LENGTH,
    validVideoLanguage, normalizeSavedSentence, normalizeReviewWords, clipReviewTrack,
  };
  globalThis.bceVocabularyStore = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
