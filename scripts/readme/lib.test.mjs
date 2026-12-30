import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LANGUAGES,
  buildRequest,
  cleanOutput,
  definitions,
  describe,
  describeFailure,
  isSwitcher,
  localizeAnchors,
  needsTranslation,
  punctuate,
  readCompletion,
  renderSwitcher,
  reusable,
  serialize,
  splitChunks,
  validate,
} from './lib.mjs';

const texts = (markdown) => splitChunks(markdown).map((chunk) => chunk.text);

test('splitChunks keeps fenced code whole, including a different fence marker inside', () => {
  assert.deepEqual(texts('# Title\n\nText\n\n```text\n~~~\nb\n\nc\n```\n\n\nEnd\n'), [
    '# Title',
    'Text',
    '```text\n~~~\nb\n\nc\n```',
    'End',
  ]);
});

test('splitChunks separates prose from an adjacent fenced block', () => {
  assert.deepEqual(texts('Intro\n```sh\nnpm install\n```\nOutro'), [
    'Intro',
    '```sh\nnpm install\n```',
    'Outro',
  ]);
});

test('splitChunks takes list items one by one and remembers tight and loose lists', () => {
  const tight = splitChunks('- a\n- b\n  - c\n');
  assert.deepEqual(
    tight.map((chunk) => chunk.text),
    ['- a', '- b\n  - c'],
  );
  assert.deepEqual(
    tight.map((chunk) => chunk.joiner),
    ['\n\n', '\n'],
  );
  assert.equal(splitChunks('- a\n\n- b\n')[1].joiner, '\n\n');
});

test('renderSwitcher bolds the current language and links the rest', () => {
  const en = renderSwitcher('en');
  assert.ok(isSwitcher(en));
  assert.match(en, /<a href="README\.zh\.md">/);
  assert.match(en, /<a href="README\.ru\.md">/);
  const ru = renderSwitcher('ru');
  assert.match(ru, /<strong>Русский<\/strong>/);
  assert.match(ru, /<a href="README\.md">English<\/a>/);
});

test('renderSwitcher links only available languages', () => {
  const en = renderSwitcher('en', ['zh']);
  assert.match(en, /README\.zh\.md/);
  assert.doesNotMatch(en, /README\.ru\.md/);
});

test('needsTranslation keeps alt text in either quote style and skips code and glossary terms', () => {
  assert.equal(
    needsTranslation('<a aria-label="Sponsors" href="https://x.y"><img src="a.svg"></a>'),
    true,
  );
  assert.equal(needsTranslation("<img alt='Build status' src='x.svg'>"), true);
  assert.equal(needsTranslation('<img src="logo.svg" height="256">'), false);
  assert.equal(needsTranslation('```sh\nnpm run build\n```'), false);
  assert.equal(needsTranslation('    npm run build\n    npm test'), false);
  assert.equal(needsTranslation('# LibreChat'), false);
  assert.equal(needsTranslation('- **Agents:** build [docs](https://x.y)'), true);
});

test('needsTranslation treats bare domain and path labels as code, not prose', () => {
  const rag =
    '- **RAG API:** [github.com/LibreChat-AI/rag-api](https://github.com/LibreChat-AI/rag-api)';
  assert.equal(needsTranslation(rag), false);
  assert.equal(
    needsTranslation('- **Blog:** [librechat.ai/blog](https://librechat.ai/blog)'),
    true,
  );
  assert.equal(needsTranslation('Edit librechat.yaml to begin.'), true);
});

test('validate accepts a faithful translation', () => {
  const source = '- **Agents:** see [docs](https://librechat.ai/docs) and `npm run build`';
  const out = '- **Agents:** см. [документацию](https://librechat.ai/docs) и `npm run build`';
  assert.deepEqual(validate(source, out, 'ru'), []);
});

test('validate lets prose move around links, code and emphasis', () => {
  const source = '- Text-to-image and image-to-image with [GPT-Image-1](https://x.y)';
  assert.deepEqual(
    validate(source, '- 使用 [GPT-Image-1](https://x.y) 进行文生图和图生图', 'zh'),
    [],
  );
  assert.deepEqual(validate('Run `npm ci` first.', '`npm ci` を最初に実行します。', 'ja'), []);
  assert.deepEqual(validate('**Agents** are here', 'ここに **エージェント**', 'ja'), []);
});

test('validate flags structural changes', () => {
  const html = '<a href="https://a.b"><img src="x.svg"></a>';
  assert.ok(validate(html, '<a href="https://a.b"></a>', 'ru').length > 0);
  assert.ok(validate(html, '<a href="https://a.c"><img src="x.svg"></a>', 'ru').length > 0);
  assert.ok(validate('- a\n- b', '- a', 'ru').length > 0);
  assert.ok(validate('1. One\n2. Two', '1. Один', 'ru').length > 0);
  assert.ok(validate('## A\n\n## B', '## А\n\n### Б', 'ru').length > 0);
  assert.ok(validate('**Bold** text', 'Жирный текст', 'ru').length > 0);
});

test('validate protects inline code values, link order and non-text HTML attributes', () => {
  const code = 'Run `npm install` now to begin.';
  assert.ok(validate(code, 'Запустите `npm установка` сейчас.', 'ru').length > 0);
  const links = '[API](api.md) then [Setup](setup.md)';
  assert.ok(validate(links, '[API](setup.md) затем [Setup](api.md)', 'ru').length > 0);
  assert.deepEqual(validate(links, '[API](api.md) затем [Setup](setup.md)', 'ru'), []);
  const img = '<img src="logo.svg" width="400" alt="Logo">';
  assert.ok(validate(img, '<img src="logo.svg" width="200" alt="Логотип">', 'ru').length > 0);
  assert.deepEqual(validate(img, "<img src='logo.svg' width='400' alt='Логотип'>", 'ru'), []);
});

test('validate lets inline code change order within one block', () => {
  const item =
    '- **Your own computer (experimental):** Run `lc-code setup` from `@librechat/code`, and it works.';
  const out =
    '- **您自己的电脑（实验性）：** 运行 `@librechat/code` 中的 `lc-code setup`，即可使用。';
  assert.deepEqual(validate(item, out, 'zh'), []);
  const pairs = [
    ['Use `a` before `b`.', '在 `b` 之前使用 `a`。'],
    ['## Use `a` before `b`', '## 在 `b` 之前使用 `a`'],
    ['| Use `a` before `b` |\n| --- |', '| 在 `b` 之前使用 `a` |\n| --- |'],
    ['Use **`a`** before **`b`**.', '在 **`b`** 之前使用 **`a`**。'],
    ['Read [docs](x.md) about `a`.', '关于 `a`，请阅读[文档](x.md)。'],
    ['<b>New</b><br>Use `a` before `b`.', '<b>新</b><br>在 `b` 之前使用 `a`。'],
  ];
  for (const [source, translated] of pairs) {
    assert.deepEqual(validate(source, translated, 'zh'), [], source);
  }
});

test('validate keeps inline code in its own block', () => {
  const missing = ['inline code missing: `a`'];
  const swapped = [
    ['- Run `a` now\n- Stop `b` now', '- 运行 `b`\n- 停止 `a`'],
    ['- Run `a` now\n  - Stop `b` now', '- 运行 `b`\n  - 停止 `a`'],
    ['Run `a` now\n\nStop `b` now', '运行 `b`\n\n停止 `a`'],
    ['## Run `a` now\n\nStop `b` now', '## 运行 `b`\n\n停止 `a`'],
    ['| Run `a` | Stop `b` |\n| --- | --- |', '| 运行 `b` | 停止 `a` |\n| --- | --- |'],
  ];
  for (const [source, translated] of swapped) {
    assert.deepEqual(validate(source, translated, 'zh'), missing, source);
  }
});

test('validate names missing or repeated inline code of the source, never code of the answer', () => {
  const source = 'Use `a` before `b`.';
  const cases = [
    ['先使用 `b`。', 'inline code missing: `a`'],
    ['在 `b` 之前使用 `secret`。', 'inline code missing: `a`'],
    ['在 `b` 之前使用 `a`，`b`。', 'inline code repeated: `b`'],
    ['在 `b` 之前使用 `a`，`secret`。', 'inline code added that is not in the source'],
    ['在 `b` 之前使用 **`a`**。', 'structure differs near </paragraph>'],
    ['在 `b` 之前使用 `a`。\n\nsecret', 'structure differs near </root>'],
    ['在 `b` 之前使用 `a`。\n\n</root>\n\nsecret', 'structure differs near </root>'],
  ];
  for (const [translated, problem] of cases) {
    assert.deepEqual(validate(source, translated, 'zh'), [problem]);
  }
  assert.deepEqual(
    validate('Use this\n\n`a`', '使用\n\n<paragraph>\n\n</paragraph>\n\n`a`', 'zh'),
    ['structure differs near <paragraph>'],
  );
  assert.deepEqual(validate('Use **`a` or** `b`.', '使用 `a` **或 `b`**。', 'zh'), [
    'inline code missing: strong `a`',
  ]);
  assert.deepEqual(validate('- Run `a` now\n- Stop it now', '- 运行 `a`\n- 停止 `a`', 'zh'), [
    'inline code repeated: `a`',
  ]);
});

test('validate keeps links, images and code blocks in order, with the code inside links and HTML', () => {
  const pairs = [
    ['[`a`](a.md) and [`b`](b.md)', '[`b`](a.md) 和 [`a`](b.md)'],
    ['[`a`](a.md) and [`b`](b.md)', '[`b`](b.md) 和 [`a`](a.md)'],
    ['[`a`](a.md) and `b`', '[`b`](a.md) 和 `a`'],
    ['Use <del>`a`</del> then `b`', '使用 <del>`b`</del> 然后 `a`'],
    ['<a href="a.md">`a`</a> and `b`', '<a href="a.md">`b`</a> 和 `a`'],
    ['See ![A](a.svg) and ![B](b.svg)', '见 ![乙](b.svg) 和 ![甲](a.svg)'],
    ['Text\n\n```sh\na\n```\n\n```sh\nb\n```', '文字\n\n```sh\nb\n```\n\n```sh\na\n```'],
  ];
  for (const [source, translated] of pairs) {
    assert.match(validate(source, translated, 'zh').join(), /^structure differs near/, source);
  }
});

test('validate keeps reference identifiers and link title presence', () => {
  const ref = '[Docs][setup]\n\n[setup]: https://x.y';
  assert.ok(validate(ref, '[Документы][документация]\n\n[setup]: https://x.y', 'ru').length > 0);
  assert.deepEqual(validate(ref, '[Документы][setup]\n\n[setup]: https://x.y', 'ru'), []);
  const titled = '[Docs](https://x.y "Read the docs")';
  assert.ok(validate(titled, '[Документы](https://x.y)', 'ru').length > 0);
  assert.deepEqual(validate(titled, '[Документы](https://x.y "Читать документацию")', 'ru'), []);
});

test('validate rejects echoed, mixed, refused, truncated and empty output', () => {
  const source = 'This sentence should become Russian for sure, thanks.';
  assert.ok(validate(source, source, 'ru').length > 0);
  assert.ok(validate(source, 'This sentence should become Russian for sure, но.', 'ru').length > 0);
  assert.ok(validate(source, 'Sorry, I cannot translate that.', 'ru').length > 0);
  assert.ok(validate(source, 'Это', 'ru').includes('output is truncated'));
  assert.deepEqual(validate('Continue', '', 'ru'), ['output is empty']);
  assert.deepEqual(
    validate(source, 'Это предложение обязательно станет русским, спасибо.', 'ru'),
    [],
  );
  assert.ok(validate('# Features', '# Features', 'ru').length > 0);
  assert.deepEqual(validate('# Features', '# Возможности', 'ru'), []);
  assert.deepEqual(
    validate('<img alt="Trendshift" src="x.svg">', '<img alt="Trendshift" src="x.svg">', 'ru'),
    [],
  );
});

test('cleanOutput unwraps a fenced answer and keeps indentation', () => {
  assert.equal(cleanOutput('```markdown\n# Hi\n```'), '# Hi');
  assert.equal(cleanOutput('\n  plain  \n'), '  plain');
  assert.equal(cleanOutput('  - Child\n  - Two'), '  - Child\n  - Two');
});

test('validate and needsTranslation handle brand suffixes, titles, tables and data attributes', () => {
  assert.equal(needsTranslation("LibreChat's MCPs"), false);
  assert.equal(needsTranslation('# API'), false);
  assert.equal(needsTranslation('[`x`](https://x.y "Read the docs")'), true);
  assert.ok(validate('![Logo](img.svg "Read the docs")', '![Логотип](img.svg)', 'ru').length > 0);
  const table = '| A | B |\n| :-- | --: |\n| 1 | 2 |';
  assert.ok(validate(table, '| А | Б |\n| --: | :-- |\n| 1 | 2 |', 'ru').length > 0);
  const div = '<div data-title="build-id  7">Text</div>';
  assert.ok(validate(div, '<div data-title="build-id 7">Текст</div>', 'ru').length > 0);
  assert.ok(
    validate(
      '<img alt="Translation Progress now live" src="x.svg">',
      '<img alt="Translation Progress now live" src="x.svg">',
      'ru',
    ).length > 0,
  );
});

test('validate keeps emoji, image alt presence and raw HTML code content', () => {
  assert.ok(validate('## 🚀 Whats New today', '## Что нового сегодня', 'ru').length > 0);
  assert.deepEqual(validate('## 🚀 Whats New today', '## 🚀 Что нового сегодня', 'ru'), []);
  assert.ok(validate('![](logo.svg)', '![Логотип](logo.svg)', 'ru').length > 0);
  const code = 'Run <code>npm install package</code> first.';
  assert.ok(validate(code, 'Сначала <code>npm установить пакет</code>.', 'ru').length > 0);
  assert.deepEqual(validate(code, 'Сначала запустите <code>npm install package</code>.', 'ru'), []);
});

test('validate accepts a translated label that keeps language names and rejects the unchanged chunk', () => {
  const source = '- **Multilingual UI**:\n  - English, 中文 (简体), Deutsch, Español, Русский';
  const out = '- **Многоязычный интерфейс**:\n  - English, 中文 (简体), Deutsch, Español, Русский';
  assert.deepEqual(validate(source, out, 'ru'), []);
  assert.ok(validate(source, source, 'ru').includes('output is unchanged'));
});

test('isSwitcher recognizes the switcher of every language and nothing else', () => {
  for (const code of ['en', 'zh', 'ru']) assert.ok(isSwitcher(renderSwitcher(code)));
  assert.equal(
    isSwitcher('<p align="center">\n  <a href="https://librechat.ai">Site</a>\n</p>'),
    false,
  );
  assert.equal(isSwitcher('Some text'), false);
});

test('validate keeps translatable attributes nonempty and compares echoes by prose, not formatting', () => {
  const sponsors = '<a aria-label="Sponsors" href="https://x.y"></a>';
  assert.ok(validate(sponsors, '<a aria-label="" href="https://x.y"></a>', 'ru').length > 0);
  assert.deepEqual(
    validate(sponsors, '<a aria-label="Спонсоры" href="https://x.y"></a>', 'ru'),
    [],
  );
  const list = '- **Multilingual UI**:\n  - English, 中文, Deutsch';
  assert.ok(validate(list, '* **Multilingual UI**:\n  * English, 中文, Deutsch', 'ru').length > 0);
});

test('validate compares HTML comment contents exactly', () => {
  const source = '<!-- omit from toc -->\n\n## Heading text here';
  assert.ok(validate(source, '<!-- пропустить -->\n\n## Заголовок здесь', 'ru').length > 0);
  assert.deepEqual(validate(source, '<!-- omit from toc -->\n\n## Заголовок здесь', 'ru'), []);
});

test('validate resolves reference links against the document definitions', () => {
  const source = 'Read the [setup guide][setup] before you start.';
  const context = definitions(`${source}\n\n[setup]: https://x.y`);
  assert.equal(context, '[setup]: https://x.y');
  const renamed = 'Прочитайте [руководство][документация] перед началом.';
  assert.ok(validate(source, renamed, 'ru').length === 0, 'without context the reference is text');
  assert.ok(validate(source, renamed, 'ru', context).length > 0);
  assert.deepEqual(
    validate(source, 'Прочитайте [руководство][setup] перед началом.', 'ru', context),
    [],
  );
});

test('reusable keeps a valid cached translation and drops a stale or malformed one', () => {
  const source = 'Read the setup guide before you start.';
  const good = 'Прочитайте руководство по установке перед началом.';
  assert.equal(reusable(good, source, 'ru'), good);
  assert.equal(reusable(source, source, 'ru'), undefined);
  assert.equal(reusable({ text: good }, source, 'ru'), undefined);
  assert.equal(reusable(undefined, source, 'ru'), undefined);
});

test('validate keeps code inside a raw HTML block verbatim', () => {
  const block = '<div>Install the app here: <code>npm install</code></div>';
  assert.ok(
    validate(block, '<div>Установите приложение здесь: <code>npm uninstall</code></div>', 'ru')
      .length > 0,
  );
  assert.deepEqual(
    validate(block, '<div>Установите приложение здесь: <code>npm install</code></div>', 'ru'),
    [],
  );
});

test('validate accepts a translated shortcut reference written in full form', () => {
  const context = '[Installation]: https://x.y';
  const source = 'Read the [Installation] guide first.';
  assert.deepEqual(
    validate(source, 'Сначала прочитайте руководство [Установка][Installation].', 'ru', context),
    [],
  );
  assert.ok(
    validate(source, 'Сначала прочитайте руководство [Установка].', 'ru', context).length > 0,
  );
});

test('needsTranslation and validate read the alt text of a reference-style image', () => {
  const context = '[badge]: https://x.y/badge.svg';
  const source = '![Build status][badge]';
  assert.equal(needsTranslation(`${source}\n\n${context}`), true);
  assert.deepEqual(validate(source, '![Статус сборки][badge]', 'ru', context), []);
  assert.ok(validate(source, '![Статус сборки][значок]', 'ru', context).length > 0);
});

test('reference images keep alt presence and definition titles are translated', () => {
  const context = '[badge]: https://x.y/badge.svg';
  const source = 'See the ![Build status][badge] here.';
  assert.ok(validate(source, 'Смотрите ![][badge] здесь.', 'ru', context).length > 0);
  const definition = '[docs]: https://x.y "Read the documentation"';
  assert.equal(needsTranslation(definition), true);
  assert.deepEqual(validate(definition, '[docs]: https://x.y "Прочитать документацию"', 'ru'), []);
  assert.ok(validate(definition, '[docs]: https://x.y', 'ru').length > 0);
});

test('a reference identifier resolved by the document definitions is not prose', () => {
  const context = '[docs]: https://x.y';
  assert.equal(needsTranslation('[API][docs]'), true);
  assert.equal(needsTranslation('[API][docs]', context), false);
  const source = 'Read the [API][docs] reference first.';
  assert.deepEqual(
    validate(source, 'Сначала прочитайте справочник [API][docs].', 'ru', context),
    [],
  );
  assert.ok(validate(source, source, 'ru', context).length > 0);
});

test('validate resolves footnote references against the document footnotes', () => {
  const context = definitions('Read this[^note] first.\n\n[^note]: An explanation.');
  assert.equal(context, '[^note]: An explanation.');
  const source = 'Read this[^note] before you start.';
  assert.deepEqual(validate(source, 'Прочитайте это[^note] перед началом.', 'ru', context), []);
  assert.ok(validate(source, 'Прочитайте это[^другое] перед началом.', 'ru', context).length > 0);
});

test('localizeAnchors points fragment links at the translated heading anchors', () => {
  const source =
    '# ✨ Features\n\nSee [Features](#-features), [setup][s] and <a href="#setup">setup</a>.\n\n## Setup\n\n## Setup\n\n[s]: #setup-1';
  const translated =
    '# ✨ 功能\n\n参见 [功能](#-features)、[设置][s] 和 <a href="#setup">设置</a>。\n\n## 设置\n\n## 设置\n\n[s]: #setup-1';
  assert.equal(
    localizeAnchors(source, translated),
    '# ✨ 功能\n\n参见 [功能](#-功能)、[设置][s] 和 <a href="#设置">设置</a>。\n\n## 设置\n\n## 设置\n\n[s]: #设置-1',
  );
});

test('localizeAnchors leaves external links and unknown fragments alone', () => {
  const source = '## Setup\n\n[Docs](https://example.com/#setup) and [Top](#top)';
  const translated = '## 设置\n\n[文档](https://example.com/#setup) 和 [顶部](#top)';
  assert.equal(localizeAnchors(source, translated), translated);
});

test('punctuate writes full-width punctuation beside Chinese text', () => {
  assert.equal(
    punctuate('- 文件处理:直接上传,处理和下载!', 'zh'),
    '- 文件处理：直接上传，处理和下载！',
  );
  assert.equal(punctuate('- **账户保护:** 注册 passkey', 'zh'), '- **账户保护：** 注册 passkey');
  assert.equal(
    punctuate('- 🔍 **网络搜索** :  \n  - 搜索', 'zh'),
    '- 🔍 **网络搜索**：  \n  - 搜索',
  );
  assert.equal(
    punctuate('- **[可恢复流](https://x.y/a_b)**:  \n  - 绝不', 'zh'),
    '- **[可恢复流](https://x.y/a_b)**：  \n  - 绝不',
  );
  assert.equal(punctuate('使用 API,用于测试', 'zh'), '使用 API，用于测试');
});

test('punctuate converts a lone mark after a label even though the source has it too', () => {
  const source = '- 🌊 **[Resumable Streams](https://x.y)**:  \n  - Never lose a response';
  assert.equal(
    punctuate('- 🌊 **[可恢复流](https://x.y)**:  \n  - 绝不丢失回复', 'zh', source),
    '- 🌊 **[可恢复流](https://x.y)**：  \n  - 绝不丢失回复',
  );
});

test('punctuate widens the colon of a bold label with a Latin name', () => {
  assert.equal(punctuate('- **Skills:** 从 GitHub 安装', 'zh'), '- **Skills：** 从 GitHub 安装');
  assert.equal(
    punctuate('- **[Code Interpreter API](https://x.y/a:b)**:  \n  - 安全执行', 'zh'),
    '- **[Code Interpreter API](https://x.y/a:b)**：  \n  - 安全执行',
  );
  for (const markdown of ['- **RAG API:** [x.y](https://x.y)', '**Skills\\:** 安装'])
    assert.equal(punctuate(markdown, 'zh'), markdown);
  assert.equal(punctuate('**Skills:** навыки', 'ru'), '**Skills:** навыки');
});

test('punctuate widens brackets around Chinese text and drops the space before them', () => {
  assert.equal(punctuate('Responses API (包括 Azure)', 'zh'), 'Responses API（包括 Azure）');
  assert.equal(punctuate('运行命令(高度实验性):好', 'zh'), '运行命令（高度实验性）：好');
  assert.equal(punctuate('- **电脑 (实验性):** 运行', 'zh'), '- **电脑（实验性）：** 运行');
  assert.equal(
    punctuate('**API** (含 **Azure** 等) 使用', 'zh'),
    '**API**（含 **Azure** 等） 使用',
  );
  const untouched = [
    '支持 Anthropic (Claude) 和 Node.js (JS/TS)',
    '见[文档](https://x.y/(中))',
    '运行 `f(中文)` 吧',
    '中文 \\(中文\\)',
  ];
  for (const markdown of untouched) assert.equal(punctuate(markdown, 'zh'), markdown);
  const names = '  - English, 中文 (简体), Deutsch';
  assert.equal(punctuate(names, 'zh', names), names);
});

test('validate rejects a translation that addresses the reader informally', () => {
  const problem = ['output addresses the reader informally'];
  const source = 'Share your agents with others and choose their access.';
  assert.deepEqual(validate(source, '与他人共享你的 Agent，并选择访问权限。', 'zh'), problem);
  assert.deepEqual(validate(source, '与他人共享您的 Agent，并选择访问权限。', 'zh'), []);
  assert.deepEqual(validate(source, 'Поделись, ведь твои агенты нужны другим.', 'ru'), problem);
  assert.deepEqual(
    validate(source, 'Делитесь агентами с другими; ответы, цветы, творите.', 'ru'),
    [],
  );
  assert.deepEqual(validate('Run `a你` first now.', '请先运行 `a你`。', 'zh'), []);
});

test('punctuate keeps character references and backslash escapes intact', () => {
  assert.equal(punctuate('你好&nbsp;世界!', 'zh'), '你好&nbsp;世界！');
  assert.equal(punctuate('你好&#32;世界&#x4E2D;好', 'zh'), '你好&#32;世界&#x4E2D;好');
  assert.equal(punctuate('中文\\!中文', 'zh'), '中文\\!中文');
});

test('punctuate leaves code, links, HTML, Latin text and copied source text alone', () => {
  const untouched = [
    '- Ollama, groq, Cohere',
    '运行 `中文:代码` 吧',
    '见 [文档](https://x.y/中文:a,b)',
    '<img alt="中文:标题" src="x.svg">',
    '中文 https://x.y/a,中文',
  ];
  for (const markdown of untouched) assert.equal(punctuate(markdown, 'zh'), markdown);
  const names = '  - Русский, 日本語, Svenska';
  assert.equal(punctuate(names, 'zh', names), names);
  assert.equal(punctuate('文件处理:直接上传', 'ru'), '文件处理:直接上传');
});

test('serialize writes the languages in the configured order, whichever ran first', () => {
  const codes = Object.keys(LANGUAGES);
  const full = Object.fromEntries(codes.map((code) => [code, { key: code }]));
  const single = Object.fromEntries([...codes].reverse().map((code) => [code, { key: code }]));
  assert.notDeepEqual(Object.keys(single), codes);
  assert.equal(serialize(single), serialize(full));
  assert.deepEqual(Object.keys(JSON.parse(serialize(single))), ['version', ...codes]);
  assert.deepEqual(JSON.parse(serialize({ ru: { key: 'ru' } })), {
    version: 1,
    ru: { key: 'ru' },
  });
});

test('describe lists each regenerated language with its translated and cached counts', () => {
  const body = describe([{ code: 'zh', translated: 3, cached: 63 }]);
  assert.match(
    body,
    /Simplified Chinese \(`README\.zh\.md`\): 3 section\(s\) translated, 63 reused/,
  );
  assert.doesNotMatch(body, /Russian/);
  assert.match(body, /unchanged come from the cache/);
  assert.match(describe([{ code: 'ru', translated: 66, cached: 0 }], true), /ignored the cache/);
});

test('describeFailure names the error type and code', () => {
  assert.equal(
    describeFailure(400, { error: { type: 'invalid_request_error', code: 'model_not_found' } }),
    'HTTP 400, type invalid_request_error, code model_not_found',
  );
  assert.equal(
    describeFailure(429, {
      error: { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } },
    }),
    'HTTP 429, type rate_limit_error, code enforced_spend_limit_reached',
  );
  assert.equal(
    describeFailure(404, { error: { code: 'DeploymentNotFound' } }),
    'HTTP 404, code DeploymentNotFound',
  );
});

test('describeFailure prints nothing else from the answer', () => {
  const message = 'Account acme at internal.example.com is over its limit';
  assert.equal(
    describeFailure(400, {
      request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy',
      error: { type: 'invalid_request_error', code: null, message, param: 'acme' },
    }),
    'HTTP 400, type invalid_request_error',
  );
  const unsafe = [
    message,
    'internal.example.com',
    'org-acme',
    'req_011CSHoEeqs5C35K2UUqR7Fy',
    'a'.repeat(49),
    'line\nbreak',
    'newline\n',
    '',
    400,
    { name: 'acme' },
  ];
  for (const value of unsafe) {
    assert.equal(
      describeFailure(400, { error: { type: value, code: value, details: { error_code: value } } }),
      'HTTP 400',
    );
  }
  for (const body of [null, undefined, 'text', [], {}, { error: null }, { error: message }]) {
    assert.equal(describeFailure(502, body), 'HTTP 502');
  }
});

const endpoint = { baseUrl: 'https://llm.example/v1', apiKey: 'test-key' };

test('buildRequest calls Claude models in the shape of the Messages API', () => {
  const { url, headers, body } = buildRequest(
    { ...endpoint, model: 'claude-sonnet-5-5' },
    'ru',
    '## Title',
  );
  assert.equal(url, 'https://llm.example/v1/messages');
  assert.deepEqual(headers, {
    'content-type': 'application/json',
    authorization: 'Bearer test-key',
    'anthropic-version': '2023-06-01',
  });
  const { system, max_tokens: limit, ...rest } = body;
  assert.deepEqual(rest, {
    model: 'claude-sonnet-5-5',
    messages: [{ role: 'user', content: '## Title' }],
  });
  assert.match(system, /from English into Russian/);
  assert.ok(limit >= 16_000);
});

test('buildRequest calls other models as chat completions', () => {
  for (const model of ['gpt-6.1-terra', 'anthropic/claude-sonnet-5-5']) {
    const { url, headers, body } = buildRequest({ ...endpoint, model }, 'ru', '## Title');
    assert.equal(url, 'https://llm.example/v1/chat/completions');
    assert.deepEqual(headers, {
      'content-type': 'application/json',
      authorization: 'Bearer test-key',
    });
    assert.deepEqual(Object.keys(body), ['model', 'messages']);
    assert.equal(body.model, model);
    assert.deepEqual(
      body.messages.map((message) => message.role),
      ['system', 'user'],
    );
    assert.match(body.messages[0].content, /from English into Russian/);
    assert.equal(body.messages[1].content, '## Title');
  }
});

test('buildRequest gives the interface terms and rules of the language only', () => {
  const system = (code) =>
    buildRequest({ ...endpoint, model: 'claude-sonnet-5-5' }, code, '## Title').body.system;
  const kept = (code) => /Keep these terms in English: (.*)/.exec(system(code))[1].split(', ');
  assert.match(system('zh'), /as 您, never as 你/);
  assert.match(system('zh'), /Marketplace = 市场/);
  assert.doesNotMatch(system('zh'), /\p{Script=Cyrillic}/u);
  assert.match(system('ru'), /formal вы/);
  assert.match(system('ru'), /Skills = навыки/);
  assert.doesNotMatch(system('ru'), /\p{Script=Han}/u);
  for (const code of ['zh', 'ru']) {
    assert.ok(!kept(code).includes('Agents'));
    assert.ok(kept(code).includes('LibreChat Agents'));
  }
  assert.ok(kept('zh').includes('Skills') && !kept('ru').includes('Skills'));
});

test('readCompletion joins the text blocks of a finished Claude answer', () => {
  const content = [
    { type: 'thinking', thinking: 'a plan', signature: 'x' },
    { type: 'text', text: '## Заго' },
    { type: 'text', text: 'ловок' },
  ];
  assert.equal(
    readCompletion('claude-sonnet-5-5', { stop_reason: 'end_turn', content }),
    '## Заголовок',
  );
});

test('readCompletion rejects a Claude answer that is cut off, refused or empty', () => {
  const content = [{ type: 'text', text: '## Заголовок' }];
  const read = (data) => () => readCompletion('claude-sonnet-5-5', data);
  assert.throws(read({ stop_reason: 'max_tokens', content }), /stop reason max_tokens$/);
  assert.throws(read({ stop_reason: 'refusal', content }), /stop reason refusal$/);
  assert.throws(read({ stop_reason: 'see llm.example', content }), /stop reason unknown$/);
  assert.throws(read({ content }), /stop reason unknown$/);
  assert.throws(read(null), /stop reason unknown$/);
  assert.throws(read({ stop_reason: 'end_turn', content: [] }), /empty completion/);
  assert.throws(read({ stop_reason: 'end_turn' }), /empty completion/);
  assert.throws(
    read({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'a plan' }] }),
    /empty completion/,
  );
});

test('readCompletion reads chat completions of other models', () => {
  const answer = (content) => ({ choices: [{ message: { content } }] });
  assert.equal(readCompletion('gpt-6.1-terra', answer('标题')), '标题');
  for (const data of [answer(' '), answer(null), { choices: [] }, null]) {
    assert.throws(() => readCompletion('gpt-6.1-terra', data), /empty completion/);
  }
});
