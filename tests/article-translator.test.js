const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { isEnglishArticle, translateBlocks } = require('../article-translator');
const { Element, deferred, flush } = require('./player-harness');

const { js: articleScripts } = require('../manifest.json').content_scripts.find(({ js }) => js.includes('article-translator.js'));

// Objects from the vm context have other prototypes; compare them as data.
const plain = (value) => JSON.parse(JSON.stringify(value));

async function openArticle(paragraphs, { send, local, settings, bold, rootDisplay = 'block', fontSizes = [] } = {}) {
  const elements = [];
  function inlineNode(part) {
    if (typeof part === 'string') return { nodeType: 3, data: part };
    return {
      nodeType: 1,
      childNodes: part.children.map(inlineNode),
      matches: (selector) => selector.split(',').some((tag) => tag.trim() === part.tag),
    };
  }
  function createArticle(texts) {
    const root = new Element();
    root.isConnected = true;
    root.style.display = rootDisplay;
    root.getClientRects = () => root.isConnected && !root.hidden ? [1] : [];
    root.closest = () => ({ getAttribute: () => 'en' });
    const blocks = texts.map((part, index) => {
      const { tag, children } = typeof part === 'string' ? { tag: 'p', children: [part] } : part;
      const block = new Element();
      block.style.fontSize = fontSizes[index] ?? '16px';
      block.childNodes = children.map(inlineNode);
      if (typeof part === 'string') {
        block.childNodes[0].before = (wrapper) => {
          wrapper.replaceWith = (...nodes) => { block.childNodes = nodes; };
          block.childNodes = [wrapper];
        };
      }
      block.prepend = (result) => block.append(result);
      block.insertBefore = (result) => block.append(result);
      block.querySelector = () => null;
      Object.defineProperty(block, 'isConnected', { get: () => root.isConnected });
      block.getClientRects = root.getClientRects;
      block.closest = () => null;
      block.matches = (selector) => selector.split(',').some((item) => item.trim() === tag);
      block.after = (result) => root.append(result);
      root.append(block);
      return block;
    });
    root.querySelectorAll = () => blocks;
    return root;
  }
  let root = createArticle(paragraphs);
  const roots = [root];
  const document = new EventTarget();
  document.documentElement = new Element();
  document.querySelectorAll = () => roots;
  document.createElement = () => {
    const element = new Element();
    element.nodeType = 1;
    element.matches = () => false;
    Object.defineProperty(element, 'childNodes', { get: () => element.children });
    element.attachShadow = () => new Element();
    elements.push(element);
    return element;
  };
  document.createElementNS = () => new Element();
  const sent = [];
  const saved = [];
  const boldUpdates = [];
  let changeSettings;
  const window = new EventTarget();
  window.location = new URL('https://example.com/old-article');
  window.navigation = new EventTarget();
  const navigate = (path) => {
    window.location = new URL(path, window.location);
    window.navigation.dispatchEvent(new Event('currententrychange'));
  };
  const context = vm.createContext({
    document, window, AbortController, DOMException, Element, setTimeout,
    getComputedStyle: (element) => ({
      fontSize: element.style.fontSize, display: element.style.display ?? 'block', visibility: 'visible',
    }),
    CSSStyleSheet: class { replaceSync() {} }, ResizeObserver: class { observe() {} },
    Translator: local && { create: local },
    chrome: {
      runtime: { sendMessage: async (message) => { sent.push(message); return send(message); } },
      storage: {
        local: {
          get: async () => ({ bceSettings: settings, bceArticleLead: bold }),
          set: async (items) => { saved.push(items); },
        },
        onChanged: { addListener: (listener) => { changeSettings = listener; } },
      },
    },
  });
  for (const script of articleScripts) {
    vm.runInContext(fs.readFileSync(require.resolve(`../${script}`), 'utf8'), context, { filename: script });
    // The highlighting itself needs a real browser; record what it is told.
    if (script === 'word-bold.js') {
      context.bceWordBold.createWordBolder = () => ({ update: (value) => boldUpdates.push(plain(value)) });
    }
  }
  const find = (selector) => elements.find(selector);
  const click = (element) => {
    assert.ok(element);
    element.dispatchEvent(new Event('click'));
  };
  click(find((element) => element.className === 'handle'));
  await flush();
  return {
    find, click, sent, saved, navigate,
    selectDisplay: (value) => {
      const select = find((element) => element.className === 'display-mode');
      assert.ok(select, 'article panel has a display mode selector');
      select.value = value;
      select.dispatchEvent(new Event('change'));
    },
    replaceArticle: (texts, { keepPrevious = false } = {}) => {
      const previous = root;
      root = createArticle(texts);
      if (keepPrevious) {
        previous.hidden = true;
        roots.push(root);
      } else {
        previous.isConnected = false;
        roots.splice(0, roots.length, root);
      }
      return previous;
    },
    changeSettings: (newValue) => changeSettings({ bceSettings: { newValue } }, 'local'),
    changeBold: (newValue) => changeSettings({ bceArticleLead: { newValue } }, 'local'),
    boldUpdates,
    translations: (article = root) => article.children.filter((element) => element.className === 'bce-article-translation')
      .map((element) => element.textContent),
    inlineTranslations: () => root.children.flatMap((element) => element.children)
      .filter((element) => element.className === 'bce-article-translation').map((element) => element.textContent),
    translatedBlocks: () => root.children.filter((element) => element.children.some((child) => child.lang === 'zh-Hant')),
    hiddenSources: () => root.children.flatMap((element) => element.childNodes ?? [])
      .filter((node) => node.dataset?.bceArticleSourceHidden === '')
      .flatMap((node) => node.childNodes.map((child) => child.data)),
    status: () => find((element) => element.className === 'status').textContent,
  };
}

const longParagraphs = Array.from({ length: 5 }, (_, i) => `Paragraph ${i}. ${'The English text is here. '.repeat(69)}`.trim());

test('the AI action uses the shared model and sends bounded article batches in order', async () => {
  const article = await openArticle(longParagraphs, {
    settings: { ai: { model: 'test/custom-model' }, glossary: 'English = 英文\nUnused = 未用' },
    send: ({ messages }) => ({ ok: true, text: JSON.stringify({ t: JSON.parse(messages[1].content).lines.map((_, i) => `譯文 ${i}`) }) }),
  });
  assert.deepEqual(article.sent, []);
  const ai = article.find((element) => element.textContent === 'AI · custom-model');
  article.click(ai);
  await flush();

  assert.equal(article.sent.length, 2);
  const batches = article.sent.map(({ type, tier, messages }) => {
    assert.equal(type, 'bce-ai');
    assert.equal(tier, 'ai');
    assert.match(messages[0].content, /文章/);
    assert.doesNotMatch(messages[0].content, /自動語音辨識/);
    return JSON.parse(messages[1].content);
  });
  assert.deepEqual(batches.flatMap(({ lines }) => lines), longParagraphs);
  assert.deepEqual(batches[0].glossary, { English: '英文' });
  assert.deepEqual(batches[1].context, longParagraphs.slice(0, 3));
  assert.deepEqual(article.translations(), ['譯文 0', '譯文 1', '譯文 2', '譯文 0', '譯文 1']);
  assert.equal(ai.textContent, '還原原文');
  article.click(ai);
  assert.deepEqual(article.translations(), []);
});

test('the floating icon shows progress after closing the panel and returns to idle when AI finishes', async () => {
  const response = deferred();
  const article = await openArticle([longParagraphs[0]], { send: () => response.promise });
  const handle = article.find((element) => element.className === 'handle');
  article.click(article.find((element) => element.textContent.startsWith('AI · ')));
  article.click(handle);
  await flush();

  assert.equal(handle.getAttribute('aria-expanded'), 'false');
  assert.equal(handle.dataset.translating, 'true');
  assert.equal(handle.getAttribute('aria-label'), '文章翻譯中');

  response.resolve({ ok: true, text: '{"t":["繁中譯文"]}' });
  await flush();
  assert.deepEqual(article.translations(), ['繁中譯文']);
  assert.equal(handle.dataset.translating, 'false');
  assert.equal(handle.getAttribute('aria-label'), '文章翻譯');
});

test('AI cancellation stops later batches and ignores the reply already on its way', async () => {
  const response = deferred();
  const article = await openArticle(longParagraphs, { send: () => response.promise });
  const ai = article.find((element) => element.textContent.startsWith('AI · '));
  article.click(ai);
  await flush();
  assert.equal(article.sent.length, 1);
  article.click(ai);
  const handle = article.find((element) => element.className === 'handle');
  assert.equal(handle.dataset.translating, 'false');
  response.resolve({ ok: false, error: 'budget' });
  await flush();

  assert.equal(article.sent.length, 1);
  assert.deepEqual(article.translations(), []);
  assert.match(article.status(), /已顯示原文/);
});

test('the monthly limit falls back to Chrome for the remaining paragraphs', async () => {
  const localLines = [];
  const localReady = deferred();
  const article = await openArticle(longParagraphs, {
    send: ({ messages }) => {
      const { lines, context } = JSON.parse(messages[1].content);
      return context.length ? { ok: false, error: 'budget' }
        : { ok: true, text: JSON.stringify({ t: lines.map(() => 'AI 譯文') }) };
    },
    local: async () => {
      await localReady.promise;
      return { translate: async (line) => { localLines.push(line); return '本機譯文'; }, destroy() {} };
    },
  });
  article.click(article.find((element) => element.textContent.startsWith('AI · ')));
  await flush();

  assert.equal(article.sent.length, 2);
  assert.deepEqual(localLines, []);
  const handle = article.find((element) => element.className === 'handle');
  assert.equal(handle.dataset.translating, 'true');
  localReady.resolve();
  await flush();

  assert.deepEqual(localLines, longParagraphs.slice(3));
  assert.deepEqual(article.translations(), ['AI 譯文', 'AI 譯文', 'AI 譯文', '本機譯文', '本機譯文']);
  assert.match(article.status(), /本月 AI 費用上限.*Chrome 本機翻譯/);
  assert.equal(handle.dataset.translating, 'false');
});

test('the floating icon returns to idle when both AI and Chrome translation fail', async () => {
  const article = await openArticle([longParagraphs[0]], {
    send: () => ({ ok: false, error: 'budget' }),
    local: async () => { throw new Error('Local translation failed'); },
  });
  article.click(article.find((element) => element.textContent.startsWith('AI · ')));
  await flush();

  assert.match(article.status(), /Chrome 本機翻譯未能完成/);
  assert.equal(article.find((element) => element.className === 'handle').dataset.translating, 'false');
});

test('changing the model discards in-flight AI output and updates the next choice', async () => {
  const response = deferred();
  const article = await openArticle(longParagraphs, { send: () => response.promise });
  const ai = article.find((element) => element.textContent.startsWith('AI · '));
  article.click(ai);
  await flush();
  article.changeSettings({ ai: { model: 'test/new-model' } });
  response.resolve({ ok: true, text: '{"t":["舊譯文","舊譯文","舊譯文"]}' });
  await flush();

  assert.equal(ai.textContent, 'AI · new-model');
  assert.deepEqual(article.translations(), []);
  assert.equal(article.sent.length, 1);
});

test('the basic action stays local even when the shared caption tier is AI', async () => {
  const article = await openArticle([longParagraphs[0]], {
    settings: { tier: 'ai' },
    local: async () => ({ translate: async () => '本機譯文', destroy() {} }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.deepEqual(article.sent, []);
  assert.deepEqual(article.translations(), ['本機譯文']);
});

test('Chrome keeps software names and file names automatically while translating the surrounding prose', async () => {
  const localLines = [];
  const prose = 'See Next.js, TypeScript, instrumentation.ts, proxy.ts, next-env.d.ts, and .env.local for details.';
  const fileNames = [
    'next.config.js', 'package.json', '.env', '.env.production', '.env.development',
    'eslint.config.mjs', '.gitignore', 'tsconfig.json', 'jsconfig.json',
  ];
  const article = await openArticle([prose, ...fileNames], {
    local: async () => ({
      async translate(text) {
        localLines.push(text);
        return text.replace('See ', '請參考 ').replace(', and ', ' 和 ').replace(' for details.', '。');
      },
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.deepEqual(article.translations(), [
    '請參考 Next.js, TypeScript, instrumentation.ts, proxy.ts, next-env.d.ts 和 .env.local。',
  ]);
  assert.equal(localLines.length, 1);
  assert.doesNotMatch(localLines[0], /Next\.js|TypeScript|instrumentation\.ts|proxy\.ts|next-env\.d\.ts|\.env\.local/);
  article.selectDisplay('translation-only');
  assert.deepEqual(article.hiddenSources(), [prose]);
});

test('Chrome keeps linked inline code and router names in the Next.js table', async () => {
  const localLines = [];
  const cell = (...children) => ({ tag: 'td', children });
  const code = (text) => ({ tag: 'code', children: [text] });
  const folder = (text) => cell({ tag: 'a', children: [code(text)] });
  const article = await openArticle([
    'Read the documentation and learn how to configure your application before you publish it to the web.',
    folder('app'), cell('App Router'),
    folder('pages'), cell('Pages Router'),
    folder('public'), cell('Static assets to be served'),
    folder('src'), cell('Optional application source folder'),
    { tag: 'p', children: ['Make the application public by using ', code('public'), '.'] },
  ], {
    local: async () => ({
      async translate(text) {
        localLines.push(text);
        const terms = {
          app: '應用程式', pages: '頁數', public: '公眾',
          'App Router': '應用程式路由器', 'Pages Router': '頁路由器',
          'Static assets to be served': '提供的靜態資源',
          'Optional application source folder': '選用的應用程式原始碼資料夾',
        };
        return terms[text] ?? text.replace('Make the application public by using ', '用這個資料夾公開應用程式 ');
      },
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.deepEqual(article.inlineTranslations(), ['提供的靜態資源', '選用的應用程式原始碼資料夾']);
  assert.deepEqual(article.translations(), ['用這個資料夾公開應用程式 public.']);
  assert.equal(localLines.filter((line) => line.includes('public')).length, 1);
  assert.ok(localLines.some((line) => line.includes('Make the application public by using ')));
  assert.ok(localLines.every((line) => !line.includes('by using public')));
});

test('Chrome applies custom glossary entries and preserves the original spelling for keep entries', async () => {
  const article = await openArticle([
    'Read the documentation and learn how to configure your application before you publish it to the web.',
    'Use ACME SDK with TypeScript and Domain Objects.',
  ], {
    settings: { glossary: 'Acme SDK\nTypeScript = 自訂譯名\nDomain Objects = 領域物件' },
    local: async () => ({
      translate: async (text) => text.replace('Use ', '使用 ').replace(' with ', ' 搭配 ').replace(' and ', ' 與 '),
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.equal(article.translations()[1], '使用 ACME SDK 搭配 自訂譯名 與 領域物件.');
});

test('Chrome applies a glossary phrase across the usual translation chunk boundary', async () => {
  const article = await openArticle([
    `${'A '.repeat(997)}Domain Objects are described here.`,
  ], {
    settings: { glossary: 'Domain Objects = 領域物件' },
    local: async () => ({
      translate: async (text) => text.replace(/^(?:A\s*)+/, '前文 ').replace(' are described here.', '說明如下。'),
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.deepEqual(article.translations(), ['前文 領域物件說明如下。']);
});

test('Chrome fallback preserves terms even when the translation engine drops a placeholder', async () => {
  const article = await openArticle([
    'Read the documentation and learn how to configure your application before you publish it to the web.',
    'Open proxy.ts to configure the request, then save the file.',
  ], {
    send: () => ({ ok: false, error: 'budget' }),
    local: async () => ({
      translate: async (text) => ({
        Open: '開啟',
        'to configure the request, then save the file.': '以設定請求，然後儲存檔案。',
      })[text] ?? '譯文未保留記號',
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent.startsWith('AI · ')));
  await flush();

  assert.equal(article.translations()[1], '開啟 proxy.ts 以設定請求，然後儲存檔案。');
});

test('AI sees inline code in backticks and the shown translation drops them', async () => {
  const code = (text) => ({ tag: 'code', children: [text] });
  const article = await openArticle([
    'Read the documentation and learn how to configure your application before you publish it to the web.',
    { tag: 'p', children: ['Add ', code('page'), ' to expose a route, ', code('layout'), ' for shared UI, and keep `ticks` as written.'] },
  ], {
    send: ({ messages }) => {
      assert.match(messages[0].content, /反引號/);
      const { lines } = JSON.parse(messages[1].content);
      return { ok: true, text: JSON.stringify({ t: lines.map((line) => line.startsWith('Add ')
        ? '新增 `page` 來公開路由，`layout` 用於共用 UI，`ticks` 照原樣保留。' : '第一段') }) };
    },
  });
  article.click(article.find((element) => element.textContent.startsWith('AI · ')));
  await flush();

  const { lines } = JSON.parse(article.sent[0].messages[1].content);
  assert.equal(lines[1], 'Add `page` to expose a route, `layout` for shared UI, and keep `ticks` as written.');
  assert.equal(article.translations()[1], '新增 page 來公開路由，layout 用於共用 UI，`ticks` 照原樣保留。');
});

test('switching the display mode reuses the translations already produced', async () => {
  const article = await openArticle([longParagraphs[0]], {
    send: () => ({ ok: true, text: '{"t":["繁中譯文"]}' }),
  });
  const ai = article.find((element) => element.textContent.startsWith('AI · '));
  article.click(ai);
  await flush();
  assert.deepEqual(article.translations(), ['繁中譯文']);

  article.selectDisplay('translation-only');
  assert.equal(article.translatedBlocks().length, 1);
  assert.deepEqual(article.hiddenSources(), [longParagraphs[0]]);
  article.selectDisplay('bilingual');
  assert.deepEqual(article.translations(), ['繁中譯文']);
  assert.deepEqual(article.hiddenSources(), []);
  assert.equal(article.sent.length, 1);
});

test('translation-only mode keeps pending paragraphs until their result arrives', async () => {
  const response = deferred();
  const article = await openArticle(longParagraphs.slice(0, 2), {
    local: async () => ({ translate: (text) => text.startsWith('Paragraph 0.') ? '第一段' : response.promise, destroy() {} }),
  });
  article.selectDisplay('translation-only');
  const basic = article.find((element) => element.textContent === 'Chrome 本機翻譯');
  article.click(basic);
  await flush();
  assert.equal(article.translatedBlocks().length, 1);
  assert.deepEqual(article.hiddenSources(), [longParagraphs[0]]);

  article.click(basic);
  response.resolve('第二段');
  await flush();
  assert.equal(article.translatedBlocks().length, 0);
  assert.deepEqual(article.hiddenSources(), []);
});

test('the first click after navigating translates the visible article and resets the old translation', async () => {
  const article = await openArticle([longParagraphs[0]], {
    local: async () => ({ translate: async (text) => text.startsWith('Paragraph 0.') ? '上一章' : '目前章節', destroy() {} }),
  });
  const basic = article.find((element) => element.textContent === 'Chrome 本機翻譯');
  article.click(basic);
  await flush();
  assert.deepEqual(article.translations(), ['上一章']);
  article.navigate('#section');
  assert.deepEqual(article.translations(), ['上一章']);

  article.navigate('/new-article');
  const previous = article.replaceArticle([longParagraphs[1]], { keepPrevious: true });
  assert.equal(basic.textContent, 'Chrome 本機翻譯');
  article.click(basic);
  await flush();

  assert.deepEqual(article.translations(previous), []);
  assert.deepEqual(article.translations(), ['目前章節']);
  assert.equal(basic.textContent, '還原原文');
});

test('a replaced article can be translated without a URL change', async () => {
  const article = await openArticle([longParagraphs[0]], {
    local: async () => ({ translate: async () => '目前章節', destroy() {} }),
  });
  const previous = article.replaceArticle([longParagraphs[1]]);
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  assert.deepEqual(article.translations(previous), []);
  assert.deepEqual(article.translations(), ['目前章節']);
});

test('a pending result is discarded if the old article becomes hidden', async () => {
  const response = deferred();
  const article = await openArticle([longParagraphs[0]], {
    local: async () => ({ translate: () => response.promise, destroy() {} }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();
  const previous = article.replaceArticle([longParagraphs[1]], { keepPrevious: true });
  response.resolve('上一章');
  await flush();

  assert.deepEqual(article.translations(previous), []);
  assert.deepEqual(article.translations(), []);
  assert.match(article.status(), /文章已變更/);
});

test('each article translation uses the font size of its source block', async () => {
  const article = await openArticle(longParagraphs.slice(0, 2), {
    fontSizes: ['22px', '18px'],
    local: async () => ({
      translate: async (text) => text.startsWith('Paragraph 0.') ? '第一段譯文' : '第二段譯文',
      destroy() {},
    }),
  });
  article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
  await flush();

  const result = (text) => article.find((element) => element.className === 'bce-article-translation'
    && element.textContent === text);
  assert.equal(result('第一段譯文').style.fontSize, '22px');
  assert.equal(result('第二段譯文').style.fontSize, '18px');
});

for (const rootDisplay of ['grid', 'flex']) {
  test(`translations stay inside their paragraph when the article is a ${rootDisplay} container`, async () => {
    const article = await openArticle([longParagraphs[0]], {
      rootDisplay, local: async () => ({ translate: async () => '繁中譯文', destroy() {} }),
    });
    article.click(article.find((element) => element.textContent === 'Chrome 本機翻譯'));
    await flush();
    assert.deepEqual(article.translations(), [], 'no extra grid or flex item');
    assert.deepEqual(article.inlineTranslations(), ['繁中譯文']);

    article.selectDisplay('translation-only');
    article.selectDisplay('bilingual');
    assert.deepEqual(article.translations(), []);
    assert.deepEqual(article.inlineTranslations(), ['繁中譯文']);
  });
}

test('the word-bold switch is off by default, and its setting is saved and follows other tabs', async () => {
  const article = await openArticle([longParagraphs[0]]);
  const enabled = article.find((element) => element.className === 'bold-enabled');
  assert.equal(enabled.checked, false);

  enabled.checked = true;
  enabled.dispatchEvent(new Event('change'));
  assert.deepEqual(article.boldUpdates.at(-1), { enabled: true, functionWords: false });
  assert.deepEqual(plain(article.saved), [{ bceArticleLead: { enabled: true, functionWords: false } }]);

  const all = article.find((element) => element.className === 'bold-function-words');
  all.checked = true;
  all.dispatchEvent(new Event('change'));
  assert.deepEqual(plain(article.saved.at(-1)), { bceArticleLead: { enabled: true, functionWords: true } });

  article.changeBold({ enabled: false });
  assert.equal(enabled.checked, false);
  assert.deepEqual(article.boldUpdates.at(-1), { enabled: false, functionWords: false });
});

test('a saved word-bold setting applies when the article opens', async () => {
  const article = await openArticle([longParagraphs[0]], { bold: { enabled: true } });
  assert.deepEqual(article.boldUpdates, [{ enabled: true, functionWords: false }]);
  assert.equal(article.find((element) => element.className === 'bold-enabled').checked, true);
});

test('recognizes unlabelled English articles and respects a declared non-English language', () => {
  const paragraphs = [
    'The first step is to look at the evidence and write down what you know. Then ask the team to identify the gaps.',
    'A good review gives everyone time to check their assumptions before they decide what to do next.',
  ];
  assert.equal(isEnglishArticle('', paragraphs), true);
  assert.equal(isEnglishArticle('en-GB', paragraphs), true);
  assert.equal(isEnglishArticle('fr', paragraphs), false);
  assert.equal(isEnglishArticle('', ['這是一篇中文文章，內容不需要翻譯。']), false);
  assert.equal(isEnglishArticle('en', ['Sign in', 'Continue']), false);
});

test('translates long text in order and emits one result per article block', async () => {
  const first = 'The first part of this paragraph is intentionally long. '.repeat(80).trim();
  const second = 'This is another paragraph.';
  const firstBlock = { text: first };
  const secondBlock = { text: second };
  const results = [];
  const translator = {
    async translate(text) {
      assert.ok(text.length <= 2000);
      return text;
    },
  };

  await translateBlocks([firstBlock, secondBlock], translator, new AbortController().signal,
    (block, translation) => results.push([block, translation]));

  assert.deepEqual(results, [[firstBlock, first], [secondBlock, second]]);
});

test('discarding an in-flight translation prevents late results from reaching the page', async () => {
  const controller = new AbortController();
  const shown = [];
  let finish;
  const translator = { translate: () => new Promise((resolve) => { finish = resolve; }) };
  const result = translateBlocks([{ text: 'A paragraph.' }], translator, controller.signal,
    (_, translation) => shown.push(translation));
  controller.abort();
  finish('某個段落。');

  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(shown, []);
});
