// Runs in the top-level article page, in its own content-script entry.
(() => {
  'use strict';

  const ARTICLE = 'article, [role="article"], [itemprop~="articleBody"], .post-content, .entry-content';
  const BLOCK = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, figcaption, dt, dd, th, td';
  const OMIT = 'nav, aside, footer, form, button, pre, script, style, [hidden], [aria-hidden="true"], '
    + '[contenteditable]:not([contenteditable="false"]), .bce-article-translation';
  const KEEP_IN_TRANSLATION = `${BLOCK}, ${OMIT}, img, picture, svg, video, audio, canvas, iframe, object, embed, input, select, textarea`;
  const INLINE_RESULT = 'li, th, td, dt, dd, figcaption';
  const MAX_CHUNK = 2000;
  const SOFTWARE_NAMES = [
    'App Router', 'Docker', 'ESLint', 'GitHub', 'JavaScript', 'Kubernetes', 'Next.js',
    'Node.js', 'OpenTelemetry', 'Pages Router', 'Tailwind CSS', 'TypeScript', 'Vite', 'npm', 'pnpm',
  ];
  const FILE_NAME = String.raw`(?:\.env(?:\.[\w-]+)*|\.gitignore|Dockerfile|Makefile|[\w-]+(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|toml|mdx?|html?|s?css|py|sh|sql|go|rs|java|xml|lock))`;

  function isEnglishArticle(language, paragraphs) {
    const sample = paragraphs.join(' ').slice(0, MAX_CHUNK);
    const latin = (sample.match(/[a-z]/gi) ?? []).length;
    if (latin < 80 || latin < (sample.match(/\p{L}/gu) ?? []).length * 0.8) return false;
    if (language) return /^en(?:-|$)/i.test(language);
    const words = sample.toLowerCase().match(/\b(?:the|and|is|are|of|to|in|that|with|for|it|was|you|as)\b/g);
    return new Set(words).size >= 4;
  }

  function readBlock(element) {
    let text = '';
    const code = [];
    function append(value) {
      const normalized = value.replace(/\s+/g, ' ');
      text += !text || text.endsWith(' ') ? normalized.trimStart() : normalized;
    }
    function read(node, insideCode = false) {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          append(child.data);
        } else if (child.nodeType === 1 && !child.matches(`${BLOCK}, ${OMIT}`)) {
          if (child.matches('br')) {
            append(' ');
            continue;
          }
          const startsCode = !insideCode && child.matches('code');
          const offset = text.length;
          read(child, insideCode || startsCode);
          if (startsCode && text.slice(offset).trim()) {
            code.push({
              start: offset + (text[offset] === ' ' ? 1 : 0),
              end: text.trimEnd().length,
            });
          }
        }
      }
    }
    read(element);
    return { element, text: text.trimEnd(), code };
  }

  function isVisible(element) {
    return element.isConnected && (element.checkVisibility?.({ visibilityProperty: true })
      ?? (element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'));
  }

  function articleBlocks(root) {
    const blocks = [];
    for (const element of root.querySelectorAll(BLOCK)) {
      if (element.closest(OMIT) || !isVisible(element)) continue;
      const block = readBlock(element);
      if (/[a-z]/i.test(block.text)) blocks.push(block);
    }
    return blocks;
  }

  function findArticle() {
    // Prefer the article wrapper so the title is included with its body.
    for (const selector of [ARTICLE, 'main, [role="main"]']) {
      for (const root of document.querySelectorAll(selector)) {
        const blocks = articleBlocks(root);
        const paragraphs = blocks.filter(({ element }) => element.matches('p, li, blockquote'));
        if (!paragraphs.length) continue;
        if (selector !== ARTICLE && (paragraphs.length < 2 || !blocks.some(({ element }) => element.matches('h1, h2')))) {
          continue;
        }
        const language = root.closest('[lang]')?.getAttribute('lang')?.trim();
        if (isEnglishArticle(language, paragraphs.map(({ text }) => text))) return { root, blocks };
      }
    }
    return null;
  }

  function protectedTerms({ text, code = [] }, { terms, overrides }) {
    const protectedRanges = [];
    let offset = 0;
    function addTermsUntil(end) {
      for (const { 0: source, index } of text.slice(offset, end).matchAll(terms)) {
        const start = offset + index;
        protectedRanges.push({ start, end: start + source.length, target: overrides.get(source.toLowerCase()) ?? source });
      }
    }
    for (const range of code) {
      addTermsUntil(range.start);
      protectedRanges.push({ ...range, target: text.slice(range.start, range.end), code: true });
      offset = range.end;
    }
    addTermsUntil(text.length);
    return protectedRanges;
  }

  function* textChunks(block, rules) {
    const { text } = block;
    const ranges = rules ? protectedTerms(block, rules) : [];
    let start = 0;
    let nextRange = 0;
    while (start < text.length) {
      let end = Math.min(start + MAX_CHUNK, text.length);
      if (end < text.length) {
        const space = text.lastIndexOf(' ', end);
        if (space > start + MAX_CHUNK / 2) end = space;
        if (/[\uD800-\uDBFF]/.test(text[end - 1])) {
          end--;
        }
      }
      const matches = [];
      while (ranges[nextRange]?.start < end) {
        const range = ranges[nextRange];
        if (range.end > end && range.start > start) {
          end = range.start;
          break;
        }
        end = Math.max(end, range.end);
        matches.push({ start: range.start - start, end: range.end - start, target: range.target, code: range.code });
        nextRange++;
      }
      yield { text: text.slice(start, end).trimEnd(), matches };
      start = end + (text.slice(end).match(/^\s+/)?.[0].length ?? 0);
    }
  }

  async function translateBlocks(blocks, translator, signal, show, chunksOf = textChunks) {
    for (const block of blocks) {
      const parts = [];
      for (const { text, matches } of chunksOf(block)) {
        signal.throwIfAborted();
        const translated = await translator.translate(text, { signal, matches });
        signal.throwIfAborted();
        if (!translated.trim()) throw new Error('Empty article translation');
        parts.push(translated.trim());
      }
      show(block, parts.join(' '));
    }
  }

  function articleTerms(glossary) {
    const overrides = new Map(glossary.map(({ source, target }) => [
      source.toLowerCase(), source === target ? null : target,
    ]));
    const names = [...new Set([...overrides.keys(), ...SOFTWARE_NAMES.map((name) => name.toLowerCase())])]
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&'));
    const terms = new RegExp(
      String.raw`(?<![\p{L}\p{N}_$])(?:${names.join('|')}|${FILE_NAME})(?![\p{L}\p{N}_$]|\.[\w-])`,
      'giu',
    );
    return { terms, overrides };
  }

  function createLocalArticleTranslator(local) {
    return {
      async translate(text, { signal, matches }) {
        if (!matches.length) return local.translate(text, { signal });

        let prefix = 'BCETERM';
        while (text.includes(prefix)) prefix += 'X';
        const replacements = new Map();
        const segments = [];
        let end = 0;
        let masked = '';
        for (const { start, end: matchedEnd, target } of matches) {
          const marker = `${prefix}${replacements.size}`;
          const before = text.slice(end, start);
          replacements.set(marker, target);
          segments.push(before, target);
          masked += before + '[[' + marker + ']]';
          end = matchedEnd;
        }
        segments.push(text.slice(end));
        masked += segments.at(-1);
        const hasProse = (segment, index) => index % 2 === 0 && /[a-z]/i.test(segment);
        if (!segments.some(hasProse)) return segments.join('');

        const translated = await local.translate(masked, { signal });
        signal.throwIfAborted();
        const seen = new Set();
        let valid = true;
        const restored = translated.replace(new RegExp(String.raw`\[\[(${prefix}\d+)\]\]`, 'g'), (marker, key) => {
          if (!replacements.has(key) || seen.has(key)) valid = false;
          seen.add(key);
          return replacements.get(key) ?? marker;
        });
        if (valid && seen.size === replacements.size) return restored;

        // Chrome can change or omit markers. Keep the terms outside its input on retry.
        for (const [index, segment] of segments.entries()) {
          if (!hasProse(segment, index)) continue;
          signal.throwIfAborted();
          const result = (await local.translate(segment.trim(), { signal })).trim();
          if (!result) throw new Error('Empty article translation');
          segments[index] = segment.replace(/\S(?:.*\S)?/s, () => result);
        }
        return segments.join('');
      },
      destroy() {
        local.destroy();
      },
    };
  }

  // Plain text loses the page's <code> markup, so the AI would read `page` as the
  // word "page". It gets inline code in backticks and the reply drops them again.
  function markCode(text, matches) {
    let marked = '';
    let end = 0;
    for (const { start, end: codeEnd, code } of matches) {
      if (!code || text.slice(start, codeEnd).includes('`')) continue;
      marked += `${text.slice(end, start)}\`${text.slice(start, codeEnd)}\``;
      end = codeEnd;
    }
    return marked + text.slice(end);
  }

  function unmarkCode(translated, text, matches) {
    const code = new Set(matches.filter((match) => match.code).map(({ start, end }) => text.slice(start, end)));
    return translated.replace(/`([^`\n]+)`/g, (marked, inner) => code.has(inner) ? inner : marked);
  }

  function createArticleAiTranslator(blocks, glossary, chunksOf, useLocal) {
    const chunks = blocks.flatMap((block) => Array.from(chunksOf(block), ({ text, matches }) => markCode(text, matches)));
    const ai = globalThis.bceAiTranslator.createAiTranslator({
      tier: 'ai', article: true, getSentences: () => chunks, getContext: () => ({ glossary }),
      send: (message) => chrome.runtime.sendMessage(message),
    });
    let local;
    return {
      async translate(text, { signal, matches }) {
        if (!local) {
          try {
            return unmarkCode(await ai.translate(markCode(text, matches), { signal }), text, matches);
          } catch (error) {
            signal.throwIfAborted();
            ai.destroy();
            local = await useLocal(error);
            signal.throwIfAborted();
          }
        }
        return local.translate(text, { signal, matches });
      },
      destroy() {
        ai.destroy();
        local?.destroy();
      },
    };
  }

  const isFlexOrGrid = (element) => /flex|grid/.test(getComputedStyle(element).display);

  // A sibling of the source would become its own grid or flex item with an
  // arbitrary size, so in those layouts the translation goes inside the source.
  const belongsInside = (element) => element.matches(INLINE_RESULT) || isFlexOrGrid(element.parentNode);

  // When the source itself lays out its children in a row (an icon and a label),
  // the translation goes below the text, in the child that holds it.
  function textContainer(element) {
    let container = element;
    while (isFlexOrGrid(container)) {
      const child = [...container.children]
        .filter((item) => !item.matches(OMIT) && item.textContent.trim())
        .sort((a, b) => b.textContent.length - a.textContent.length)[0];
      if (!child) break;
      container = child;
    }
    return container;
  }

  function insertTranslation(element, text) {
    const result = document.createElement('span');
    result.className = 'bce-article-translation';
    result.lang = 'zh-Hant';
    result.translate = false;
    result.textContent = text;
    result.style.fontSize = getComputedStyle(element).fontSize;
    const inside = belongsInside(element);
    if (inside) {
      const container = textContainer(element);
      container.insertBefore(result, container.querySelector(':scope > ul, :scope > ol'));
    } else {
      element.after(result);
    }
    return { element, result, inside };
  }

  function hideSource(element) {
    const restore = [];
    // Keep the translated block and its nested blocks and media in the original layout.
    for (const child of [...element.childNodes]) {
      if (child.nodeType === 3 && child.data.trim()) {
        const wrapper = document.createElement('span');
        wrapper.dataset.bceArticleSourceHidden = '';
        child.before(wrapper);
        wrapper.append(child);
        restore.push(() => wrapper.replaceWith(...wrapper.childNodes));
      } else if (child.nodeType === 1 && !child.matches(KEEP_IN_TRANSLATION)) {
        if (child.querySelector(KEEP_IN_TRANSLATION)) {
          restore.push(hideSource(child));
        } else {
          child.dataset.bceArticleSourceHidden = '';
          restore.push(() => { delete child.dataset.bceArticleSourceHidden; });
        }
      }
    }
    return () => {
      for (const show of restore) show();
    };
  }

  function setTranslationDisplay(entry, translationOnly) {
    if (translationOnly === Boolean(entry.restoreSource)) return;
    const { element, result, inside } = entry;
    if (translationOnly) {
      entry.restoreSource = hideSource(element);
      if (!inside) element.prepend(result);
    } else {
      entry.restoreSource();
      entry.restoreSource = undefined;
      if (!inside) element.after(result);
    }
    result.classList.toggle('bce-article-translation-only', translationOnly);
  }

  function mount() {
    const { SETTINGS_KEY, mergeSettings, parseGlossary, describeTier, describeAiError } = globalThis.bceSettings;
    const { BOLD_KEY, mergeBold, createWordBolder } = globalThis.bceWordBold;
    let settings = mergeSettings();
    const host = document.createElement('div');
    host.className = 'bce-article-widget';
    host.lang = 'zh-Hant';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = new CSSStyleSheet();
    style.replaceSync(`
      button {
        box-sizing: border-box; font: inherit; font-weight: 500; color: inherit;
        border: 1px solid transparent; cursor: pointer;
      }
      button:focus-visible, .display-mode:focus-visible, .bold input:focus-visible { outline: 2px solid #665c52; outline-offset: 2px; }
      .handle {
        position: relative; display: grid; place-items: center; inline-size: 48px; block-size: 48px;
        padding: 0; border-radius: 50%; background: #1e1d1b; border-color: #726d67;
        color: #fdfcfc; box-shadow: 0 3px 12px #0004;
        cursor: grab; touch-action: none; user-select: none;
        transition: background-color 140ms ease, border-color 140ms ease;
      }
      .handle svg { inline-size: 26px; block-size: 26px; pointer-events: none; }
      .handle:hover, .handle[aria-expanded="true"] { background: #3a3632; border-color: #ada49a; }
      .handle:active { cursor: grabbing; }
      .handle:focus-visible { outline-color: #262320; box-shadow: 0 0 0 2px #fdfcfc; }
      .handle[data-translating="true"]::after {
        content: ""; position: absolute; inset: 2px; border: 2px solid #f9cc89;
        border-right-color: transparent; border-radius: 50%; pointer-events: none;
      }
      @media (prefers-reduced-motion: no-preference) {
        .handle[data-translating="true"]::after { animation: bce-article-spin 1s linear infinite; }
      }
      @keyframes bce-article-spin { to { transform: rotate(1turn); } }
      .panel {
        --panel-surface: #fdfcfc;
        --panel-ink: #1e1d1b;
        --panel-muted: #635d56;
        --panel-line: #e5dfd8;
        --panel-field: #f5f3f1;
        box-sizing: border-box; position: absolute; inline-size: min(272px, calc(100vw - 16px));
        max-block-size: calc(100vh - 16px); overflow: auto;
        padding: 17px; border: 1px solid var(--panel-line); border-radius: 20px;
        color-scheme: light; color: var(--panel-ink); background: var(--panel-surface);
        box-shadow: 0 8px 28px #21191124;
        visibility: hidden; opacity: 0; pointer-events: none;
        transform: translate(var(--panel-offset-x, 0px), var(--panel-offset-y, 0px)) scale(.96);
        transition: opacity 140ms ease-in, transform 140ms ease-in, visibility 0s linear 140ms;
      }
      .panel:not([inert]) {
        visibility: visible; opacity: 1; pointer-events: auto; transform: none;
        transition: opacity 180ms ease-out, transform 220ms cubic-bezier(.2, .75, .3, 1), visibility 0s;
      }
      .title { display: block; margin: 0 0 14px; font-size: 18px; font-weight: 550; line-height: 1.35; }
      .action {
        inline-size: 100%; min-block-size: 44px; padding: 7px 14px; border-radius: 999px;
        background: var(--panel-ink); color: var(--panel-surface); overflow-wrap: anywhere;
      }
      .action:hover { background: #3a3632; }
      .action + .action {
        margin-block-start: 8px; border-color: var(--panel-line); background: var(--panel-surface);
        color: var(--panel-ink);
      }
      .action + .action:hover { background: var(--panel-field); }
      .display-label {
        display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 10px;
        margin-block-start: 14px; padding-block-start: 12px; border-block-start: 1px solid var(--panel-line);
        color: var(--panel-muted); font-size: 13px;
      }
      .display-mode {
        box-sizing: border-box; display: block; inline-size: 100%; min-block-size: 36px;
        padding: 4px 10px; border: 1px solid var(--panel-line); border-radius: 999px;
        background: var(--panel-field); color: var(--panel-ink); font: inherit;
      }
      .hint, .status { margin: 10px 0 0; color: var(--panel-muted); font-size: 12px; line-height: 1.55; }
      .settings {
        min-block-size: 36px; margin-block-start: 4px; padding: 0; background: transparent;
        color: var(--panel-ink); font-size: 13px; text-align: start; text-decoration: underline;
        text-underline-offset: 3px;
      }
      .settings:hover { color: var(--panel-muted); }
      .status:empty { margin: 0; }
      .bold {
        margin-block-start: 12px; padding-block-start: 8px; border-block-start: 1px solid var(--panel-line);
        font-size: 13px;
      }
      .bold label { display: flex; align-items: center; justify-content: space-between; min-block-size: 36px; }
      .bold label[hidden] { display: none; }
      .bold-all { color: var(--panel-muted); }
      .bold input { inline-size: 18px; block-size: 18px; margin: 0; accent-color: var(--panel-ink); }
      @media (prefers-reduced-motion: reduce) {
        .handle, .panel, .panel:not([inert]) { transition: none; transform: none; }
      }
    `);
    shadow.adoptedStyleSheets = [style];

    function add(parent, tag, className, text) {
      const element = document.createElement(tag);
      element.className = className;
      element.textContent = text;
      parent.append(element);
      return element;
    }

    const handle = add(shadow, 'button', 'handle', '');
    handle.type = 'button';
    handle.setAttribute('aria-expanded', 'false');
    handle.setAttribute('aria-controls', 'bce-article-panel');

    const svgNamespace = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(svgNamespace, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const book = document.createElementNS(svgNamespace, 'path');
    book.setAttribute('d', 'M12 8c-2.3-1.9-5.9-2.35-8.75-1.4v11.5c2.85-.95 6.45-.5 8.75 1.4 2.3-1.9 5.9-2.35 8.75-1.4V12M12 8v11.5m0-11.5a9 9 0 0 1 2.4-1.35M6.3 10.45c1-.06 1.85.1 2.7.48m-2.7 2.8c1-.06 1.85.1 2.7.48');
    book.setAttribute('fill', 'none');
    book.setAttribute('stroke', 'currentColor');
    book.setAttribute('stroke-width', '1.55');
    book.setAttribute('stroke-linecap', 'round');
    book.setAttribute('stroke-linejoin', 'round');
    const sparkle = document.createElementNS(svgNamespace, 'path');
    sparkle.setAttribute('d', 'M19.25 2.5q.6 3.15 3.75 3.75-3.15.6-3.75 3.75-.6-3.15-3.75-3.75 3.15-.6 3.75-3.75Z');
    sparkle.setAttribute('fill', 'currentColor');
    icon.append(book, sparkle);
    handle.append(icon);

    const panel = add(shadow, 'div', 'panel', '');
    panel.id = 'bce-article-panel';
    panel.inert = true;
    add(panel, 'strong', 'title', '英文文章翻譯');
    const basicLabel = 'Chrome 本機翻譯';
    const basicAction = add(panel, 'button', 'action', basicLabel);
    const aiAction = add(panel, 'button', 'action', describeTier(settings, 'ai'));
    basicAction.type = aiAction.type = 'button';
    basicAction.setAttribute('aria-keyshortcuts', 'Alt+C');
    const displayLabel = add(panel, 'label', 'display-label', '顯示方式');
    const displayMode = add(displayLabel, 'select', 'display-mode', '');
    add(displayMode, 'option', '', '原文＋翻譯').value = 'bilingual';
    add(displayMode, 'option', '', '僅顯示翻譯').value = 'translation-only';
    displayMode.value = 'bilingual';
    add(panel, 'p', 'hint', 'AI 翻譯會將文章文字送至 OpenRouter，並計入 AI 用量。');
    const options = add(panel, 'button', 'settings', 'API key 與模型設定…');
    options.type = 'button';
    const status = add(panel, 'p', 'status', '');
    status.setAttribute('role', 'status');
    const boldSection = add(panel, 'div', 'bold', '');
    const boldEnabled = add(add(boldSection, 'label', '', '字首加粗'), 'input', 'bold-enabled', '');
    const boldAllLabel = add(boldSection, 'label', 'bold-all', 'the、of、to 等字也加粗');
    const boldAll = add(boldAllLabel, 'input', 'bold-function-words', '');
    boldEnabled.type = boldAll.type = 'checkbox';
    document.documentElement.append(host);

    const margin = 8;
    let location;
    let drag;
    let suppressClick = false;
    const clamp = (value, available) => Math.max(margin, Math.min(value, available - margin));

    function positionPanel() {
      const rect = handle.getBoundingClientRect();
      const { clientWidth: width, clientHeight: height } = document.documentElement;
      panel.style.maxWidth = `${Math.max(0, width - 2 * margin)}px`;
      const { offsetWidth: panelWidth, offsetHeight: panelHeight } = panel;
      const leftSpace = rect.left - 2 * margin;
      const rightSpace = width - rect.right - 2 * margin;
      let left;
      let top = rect.top;
      if (Math.max(leftSpace, rightSpace) < panelWidth) {
        left = rect.left + (rect.width - panelWidth) / 2;
        top = rect.bottom + margin + panelHeight <= height - margin
          ? rect.bottom + margin : rect.top - margin - panelHeight;
      } else {
        left = leftSpace >= rightSpace ? rect.left - panelWidth - margin : rect.right + margin;
      }
      const panelLeft = clamp(left, width - panelWidth);
      const panelTop = clamp(top, height - panelHeight);
      const anchorX = rect.left + rect.width / 2 - panelLeft;
      const anchorY = rect.top + rect.height / 2 - panelTop;
      const originX = Math.max(0, Math.min(anchorX, panelWidth));
      const originY = Math.max(0, Math.min(anchorY, panelHeight));
      panel.style.left = `${panelLeft - rect.left}px`;
      panel.style.top = `${panelTop - rect.top}px`;
      panel.style.transformOrigin = `${originX}px ${originY}px`;
      panel.style.setProperty('--panel-offset-x', `${8 * Math.sign(anchorX - originX)}px`);
      panel.style.setProperty('--panel-offset-y', `${8 * Math.sign(anchorY - originY)}px`);
    }

    function positionHandle() {
      if (location) {
        const { clientWidth: width, clientHeight: height } = document.documentElement;
        location.x = clamp(location.x, width - handle.offsetWidth);
        location.y = clamp(location.y, height - handle.offsetHeight);
        host.style.setProperty('--bce-article-left', `${location.x}px`);
        host.style.setProperty('--bce-article-top', `${location.y}px`);
        host.style.setProperty('--bce-article-right', 'auto');
      }
      positionPanel();
    }

    function togglePanel(open, focus = false) {
      if (open) {
        syncPage();
        positionPanel();
      }
      panel.inert = !open;
      handle.setAttribute('aria-expanded', String(open));
      if (focus) {
        const activeAction = activeTier === 'ai' ? aiAction : basicAction;
        (open ? activeAction : handle).focus();
      }
    }

    handle.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      const rect = handle.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      handle.setPointerCapture(drag.id);
    });
    handle.addEventListener('pointermove', (event) => {
      if (event.pointerId !== drag?.id) return;
      const x = event.clientX - drag.x;
      const y = event.clientY - drag.y;
      if (!suppressClick && Math.hypot(x, y) < 6) return;
      if (!suppressClick) togglePanel(false);
      suppressClick = true;
      location = { x: drag.left + x, y: drag.top + y };
      positionHandle();
    });
    handle.addEventListener('lostpointercapture', () => { drag = undefined; });
    handle.addEventListener('click', (event) => {
      if (suppressClick && event.detail) return;
      const open = panel.inert;
      togglePanel(open, open);
    });
    document.addEventListener('pointerdown', (event) => {
      if (!panel.inert && !event.composedPath().includes(host)) togglePanel(false);
    }, true);
    shadow.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || panel.inert) return;
      event.stopPropagation();
      togglePanel(false, true);
    });
    new ResizeObserver(positionPanel).observe(panel);
    window.addEventListener('resize', positionHandle);

    let request;
    let activeTier;
    let activeRoot;
    const results = [];
    displayMode.addEventListener('change', () => {
      syncPage();
      for (const entry of results) setTranslationDisplay(entry, displayMode.value === 'translation-only');
    });
    const pageKey = () => window.location.pathname + window.location.search;
    let page = pageKey();
    function updateActions() {
      const handleLabel = request ? '文章翻譯中' : '文章翻譯';
      handle.dataset.translating = String(Boolean(request));
      handle.title = `${handleLabel}（可拖曳，快捷鍵 Alt+C）`;
      handle.setAttribute('aria-label', handleLabel);
      const activeLabel = request ? '取消翻譯' : '還原原文';
      basicAction.textContent = activeTier === 'basic' ? activeLabel : basicLabel;
      aiAction.textContent = activeTier === 'ai' ? activeLabel : describeTier(settings, 'ai');
    }
    updateActions();
    function reset(message) {
      request?.abort();
      request = undefined;
      activeTier = undefined;
      activeRoot = undefined;
      for (const { result, restoreSource } of results.splice(0)) {
        result.remove();
        restoreSource?.();
      }
      status.textContent = message;
      updateActions();
    }
    function syncPage() {
      const next = pageKey();
      if (page === next) return;
      page = next;
      reset('');
    }
    window.navigation?.addEventListener('currententrychange', syncPage);

    const wordBolder = createWordBolder({
      findRoot: () => findArticle()?.root ?? null, isVisible, blocks: BLOCK, omit: OMIT,
    });
    let bold;
    function applyBold(value) {
      bold = mergeBold(value);
      boldEnabled.checked = bold.enabled;
      boldAll.checked = bold.functionWords;
      boldAllLabel.hidden = !bold.enabled;
      wordBolder.update(bold);
    }
    for (const input of [boldEnabled, boldAll]) {
      input.addEventListener('change', () => {
        applyBold({ enabled: boldEnabled.checked, functionWords: boldAll.checked });
        chrome.storage.local.set({ [BOLD_KEY]: bold }).catch(() => {});
      });
    }

    let settingsChanged = false;
    const preferences = chrome.storage.local.get([SETTINGS_KEY, BOLD_KEY]).then((stored) => {
      if (!bold) applyBold(stored[BOLD_KEY]);
      if (settingsChanged) return;
      settings = mergeSettings(stored[SETTINGS_KEY]);
      updateActions();
    }).catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[BOLD_KEY]) applyBold(changes[BOLD_KEY].newValue);
      if (!changes[SETTINGS_KEY]) return;
      settingsChanged = true;
      const previous = settings;
      settings = mergeSettings(changes[SETTINGS_KEY].newValue);
      if (request && activeTier === 'ai' && (settings.ai.model !== previous.ai.model
        || settings.ai.provider !== previous.ai.provider || settings.glossary !== previous.glossary)) {
        reset('AI 翻譯設定已更新，請重新開始翻譯。');
      } else {
        updateActions();
      }
    });

    options.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'bce-open-options' })?.catch?.(() => {});
      } catch {
        status.textContent = '無法打開設定頁，請重新整理頁面。';
      }
    });

    async function translateArticle(tier) {
      syncPage();
      // Client-side navigation can keep the old article mounted or replace it after loading.
      const article = findArticle();
      if (article && activeRoot === article.root && activeTier === tier) {
        reset('已顯示原文');
        return;
      }
      reset('');
      if (!article) {
        status.textContent = '目前找不到英文正文。若頁面還在載入，請稍後再試。';
        return;
      }
      const { root, blocks } = article;

      const controller = new AbortController();
      const { signal } = controller;
      request = controller;
      activeTier = tier;
      activeRoot = root;
      updateActions();
      let fallbackReason = '';
      const progress = (text) => {
        status.textContent = fallbackReason ? `${fallbackReason}，改用 Chrome 本機翻譯。${text}` : text;
      };
      let translator;
      let termRules;
      const chunksOf = (block) => textChunks(block, termRules);
      let localUnavailable = false;
      async function createLocal() {
        if (typeof globalThis.Translator?.create !== 'function') {
          localUnavailable = true;
          throw new Error('Local translation unavailable');
        }
        progress('正在準備 Chrome 本機翻譯…');
        // Start within the click or key press so Chrome can download the model.
        const local = await Translator.create({
          sourceLanguage: 'en', targetLanguage: globalThis.bceLanguages.TARGET_LANGUAGE, signal,
          monitor(download) {
            download.addEventListener('downloadprogress', (event) => {
              if (!signal.aborted) progress(`下載語言模型 ${Math.round(event.loaded * 100)}%`);
            });
          },
        });
        await preferences;
        termRules ??= articleTerms(parseGlossary(settings.glossary));
        return createLocalArticleTranslator(local);
      }
      try {
        if (tier === 'ai') {
          status.textContent = '正在準備 AI 翻譯…';
          await preferences;
          signal.throwIfAborted();
          const glossary = parseGlossary(settings.glossary);
          termRules = articleTerms(glossary);
          translator = createArticleAiTranslator(blocks, glossary, chunksOf, (error) => {
            fallbackReason = describeAiError(error.code);
            return createLocal();
          });
        } else {
          translator = await createLocal();
        }
        signal.throwIfAborted();
        let done = 0;
        progress(`翻譯中 · ${done} / ${blocks.length}`);
        await translateBlocks(blocks, translator, signal, ({ element, text: source }, text) => {
          syncPage();
          signal.throwIfAborted();
          if (!root.contains(element) || !isVisible(element)) {
            reset('文章已變更，請重新開始翻譯。');
            signal.throwIfAborted();
          }
          if (text !== source) {
            const entry = insertTranslation(element, text);
            results.push(entry);
            setTranslationDisplay(entry, displayMode.value === 'translation-only');
          }
          progress(`翻譯中 · ${++done} / ${blocks.length}`);
        }, chunksOf);
        if (!signal.aborted) progress('文章翻譯完成');
      } catch {
        if (signal.aborted) return;
        const message = localUnavailable ? '目前的 Chrome 無法使用本機翻譯。'
          : fallbackReason ? 'Chrome 本機翻譯未能完成。可點「Chrome 本機翻譯」重試。'
          : '翻譯失敗，請再試一次。';
        if (fallbackReason) status.textContent = `${fallbackReason}。${message}`;
        else reset(message);
      } finally {
        translator?.destroy();
        if (request === controller) {
          request = undefined;
          if (!results.length) {
            activeTier = undefined;
            activeRoot = undefined;
          }
          updateActions();
        }
      }
    }

    basicAction.addEventListener('click', () => void translateArticle('basic'));
    aiAction.addEventListener('click', () => void translateArticle('ai'));
    window.addEventListener('keydown', (event) => {
      if (!event.isTrusted || event.defaultPrevented || event.isComposing || !event.altKey
        || event.code !== 'KeyC' || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.composedPath()[0];
      if (target instanceof Element && (target.isContentEditable || target.closest('input, textarea, select'))) return;

      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      togglePanel(true, true);
      void translateArticle(activeTier ?? 'basic');
    }, true);
  }

  if (typeof module !== 'undefined') module.exports = { isEnglishArticle, translateBlocks };
  if (typeof document !== 'undefined' && findArticle()) mount();
})();
