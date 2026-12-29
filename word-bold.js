// Bolds the first half of each word in the English article body to guide the
// eye. Function words (the, of, to, and...) are left alone unless asked for.
// Uses the CSS Custom Highlight API, so the page's DOM is never changed and
// the article translator keeps reading the original text. The style is
// ::highlight(bce-word) in article-translation.css.
(() => {
  'use strict';

  const BOLD_KEY = 'bceArticleLead';
  const HIGHLIGHT = 'bce-word';
  const WORD = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F]+/g;
  // How often to look for a new article after the page replaced the old one.
  const FIND_INTERVAL = 500;
  // Headings are bold already; code should stay as written.
  const SKIP = 'h1, h2, h3, h4, h5, h6, code, kbd, samp, svg, math, textarea, input, select';

  // The part of a contraction before the apostrophe is listed too (don, isn).
  const FUNCTION_WORDS = new Set(`
    a an the this that these those such same other another each every either neither both all any some no none
    few less least more most much many several enough own
    i me my mine myself we us our ours ourselves you your yours yourself yourselves
    he him his himself she her hers herself it its itself they them their theirs themselves
    who whom whose which what when where why how whoever whatever whenever wherever whichever
    one two three four five six seven eight nine ten
    about above across after against along among around as at before behind below beneath beside besides between
    beyond by despite down during except for from in inside into near of off on onto out outside over past per since
    through throughout to toward towards under until unto up upon via with within without
    and but or nor so yet if then than because while although though unless whereas whether once
    am is are was were be been being do does did done doing have has had having
    can could will would shall should may might must ought cannot
    ain aren couldn didn doesn don hadn hasn haven isn mustn needn shan shouldn wasn weren won wouldn ll re ve
    not only just also too very quite rather even still already always never ever often again almost
    here there now however therefore thus hence else instead etc
  `.trim().split(/\s+/));

  function mergeBold(stored) {
    return { enabled: stored?.enabled === true, functionWords: stored?.functionWords === true };
  }

  function isFunctionWord(word) {
    if (word.length === 1) return true;
    // US and IT are abbreviations, not "us" and "it".
    return word !== word.toUpperCase() && FUNCTION_WORDS.has(word.toLowerCase());
  }

  // [start, end] of the part to bold in each word: the first half, or all of a
  // short or function word. What follows an apostrophe (the "t" of
  // "don't") is not a word of its own.
  function boldOffsets(text, functionWords = false) {
    const offsets = [];
    for (const { 0: word, index } of text.matchAll(WORD)) {
      if (/[A-Za-z]['’]$/.test(text.slice(Math.max(0, index - 2), index))) continue;
      const isFunction = isFunctionWord(word);
      if (isFunction && !functionWords) continue;
      const length = isFunction || word.length <= 3 ? word.length : Math.round(word.length / 2);
      offsets.push([index, index + length]);
    }
    return offsets;
  }

  // findRoot() returns the article element or null; `blocks` selects the
  // elements whose text counts as body text, `omit` what to leave alone.
  function createWordBolder({ findRoot, isVisible, blocks, omit }) {
    const skip = `${omit}, ${SKIP}`;
    let root = null;
    let running = false;
    let functionWords = false;
    let findTimer;
    let highlight;
    let viewport;
    let mutations;

    // Thousands of highlighted words make scrolling slow, so only text near
    // the viewport is marked: each text's parent element is observed.
    const hostByText = new Map();
    const textsByHost = new Map();
    const rangesByText = new Map();
    const visibleHosts = new Set();

    function unmark(text) {
      for (const range of rangesByText.get(text) ?? []) highlight.delete(range);
      rangesByText.delete(text);
    }

    function mark(text) {
      unmark(text);
      const ranges = boldOffsets(text.data, functionWords).map(([startOffset, endOffset]) => new StaticRange({
        startContainer: text, startOffset, endContainer: text, endOffset,
      }));
      for (const range of ranges) highlight.add(range);
      rangesByText.set(text, ranges);
    }

    function untrack(text) {
      unmark(text);
      const host = hostByText.get(text);
      if (!host) return;
      hostByText.delete(text);
      const texts = textsByHost.get(host);
      texts.delete(text);
      if (texts.size) return;
      textsByHost.delete(host);
      visibleHosts.delete(host);
      viewport.unobserve(host);
    }

    function track(text, host = text.parentElement) {
      if (hostByText.get(text) !== host) {
        untrack(text);
        if (text.data.search(WORD) < 0) return;
        hostByText.set(text, host);
        if (textsByHost.has(host)) {
          textsByHost.get(host).add(text);
        } else {
          textsByHost.set(host, new Set([text]));
          viewport.observe(host);
        }
      }
      if (visibleHosts.has(host)) mark(text);
    }

    function onViewport(entries) {
      for (const { target, isIntersecting, boundingClientRect: box } of entries) {
        const texts = textsByHost.get(target);
        if (!texts) continue;
        if (isIntersecting) {
          visibleHosts.add(target);
          texts.forEach(mark);
        } else if (!box.width && !box.height && target !== root && getComputedStyle(target).display === 'contents') {
          // No box of its own, so it never intersects: watch its parent.
          for (const text of [...texts]) track(text, target.parentElement);
        } else {
          visibleHosts.delete(target);
          texts.forEach(unmark);
        }
      }
    }

    function addText(text) {
      const block = text.parentElement?.closest(blocks);
      if (block && root.contains(block)) track(text);
    }

    function addTree(node) {
      const element = node.nodeType === 1 ? node : node.parentElement;
      if (!element || element.closest(skip)) return;
      if (node.nodeType === 3) return addText(node);
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (child) => (
        child.nodeType === 1 && child.matches(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
      while (walker.nextNode()) {
        if (walker.currentNode.nodeType === 3) addText(walker.currentNode);
      }
    }

    function removeTree(node) {
      if (node.nodeType === 3) return untrack(node);
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) untrack(walker.currentNode);
    }

    function clear() {
      viewport.disconnect();
      for (const collection of [hostByText, textsByHost, rangesByText, visibleHosts, highlight]) collection.clear();
    }

    function setRoot(next) {
      if (next === root) return;
      clear();
      root = next;
      if (root) addTree(root);
    }

    // Client-side navigation can remove or hide the old article and add
    // another one later.
    function checkRoot() {
      if (findTimer || (root && isVisible(root))) return;
      findTimer = setTimeout(() => {
        findTimer = undefined;
        if (!root || !isVisible(root)) setRoot(findRoot());
      }, FIND_INTERVAL);
    }

    function onMutations(records) {
      for (const { type, target, removedNodes, addedNodes } of root ? records : []) {
        if (type === 'characterData') {
          if (hostByText.has(target)) track(target, hostByText.get(target));
          else if (root.contains(target)) addTree(target);
          continue;
        }
        for (const node of removedNodes) if (!root.contains(node)) removeTree(node);
        for (const node of addedNodes) if (root.contains(node)) addTree(node);
      }
      checkRoot();
    }

    function start() {
      running = true;
      highlight ??= new Highlight();
      viewport ??= new IntersectionObserver(onViewport, { rootMargin: '50% 0px', scrollMargin: '50% 0px' });
      mutations ??= new MutationObserver(onMutations);
      CSS.highlights.set(HIGHLIGHT, highlight);
      mutations.observe(document.body, { childList: true, subtree: true, characterData: true });
      setRoot(findRoot());
    }

    function stop() {
      running = false;
      clearTimeout(findTimer);
      findTimer = undefined;
      mutations.disconnect();
      setRoot(null);
      CSS.highlights.delete(HIGHLIGHT);
    }

    return {
      update(bold) {
        const changed = bold.functionWords !== functionWords;
        functionWords = bold.functionWords;
        if (running && !bold.enabled) stop();
        else if (!running && bold.enabled) start();
        else if (running && changed) for (const text of [...rangesByText.keys()]) mark(text);
      },
    };
  }

  const api = { BOLD_KEY, mergeBold, boldOffsets, createWordBolder };
  if (typeof module !== 'undefined') module.exports = api;
  globalThis.bceWordBold = api;
})();
