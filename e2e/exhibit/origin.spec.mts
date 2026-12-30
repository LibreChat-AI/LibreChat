import { test, expect } from '@playwright/test';
import type { FrameLocator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Listener } from './leaks.mts';
import type { Fixture } from './versions.mts';
import { childFiles, leakFiles, leakPage, listen, returnFiles, RETURNS, ROUTES } from './leaks.mts';
import { startExhibitServer } from './server.mts';
import { fixtures } from './versions.mts';

/** `LISTENER` is replaced with the address of the other server once it runs. */
const hostileDocument = `# Hostile

<script>document.title = 'ran'; fetch('LISTENER/hit/script')</script>
<img src="LISTENER/hit/raw" onerror="document.title = 'ran'">
<iframe src="LISTENER/hit/frame"></iframe>

![remote](LISTENER/hit/image) ![drawing](evil.svg) ![up](../../../x.png)

[run](javascript:document.title='ran') [data](data:text/html,x) [own file](bad.md)

$$
\\href{javascript:document.title='ran'}{x} \\includegraphics{LISTENER/hit/math}
$$
`;
const hostile: Record<string, string> = {};
const hostileDiagram = `%%{init: {"securityLevel": "loose", "themeCSS": "* { background: url(LISTENER/hit/css) }"}}%%
flowchart LR
  A["<img src='LISTENER/hit/label' onerror='document.title=1'>"] --> B[Second]
  click B call alert()
  click A href "javascript:document.title='ran'"
`;

/** Long enough for every route of the control page to arrive in all three browsers. */
const SETTLE_MS = 1_200;

let server: ExhibitServer;
let listener: Listener;

const page = (body: string): Fixture => ({
  title: 'Test page',
  kind: 'html',
  entry: 'index.html',
  files: {
    'index.html': `<!doctype html><html><head></head><body>${body}</body></html>`,
    'next.html': '<!doctype html><p id="next">next page</p>',
  },
});

const probes = `<pre id="out"></pre><script>
const attempt = (use) => { try { return String(use()); } catch (error) { return error.name; } };
document.getElementById('out').textContent = JSON.stringify({
  origin: self.origin,
  storage: attempt(() => localStorage.length),
  session: attempt(() => sessionStorage.length),
  cookie: attempt(() => document.cookie),
  parent: attempt(() => parent.document.title),
  top: attempt(() => top.document.title),
  eval: attempt(() => (0, eval)('1')),
});</script>`;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(120_000);
  listener = await listen();
  const aimed = (text: string): string => text.replaceAll('LISTENER', listener.url);
  hostile['bad.md'] = aimed(hostileDocument);
  hostile['evil.svg'] = aimed(
    '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script>fetch("LISTENER/hit/svg")</script><image href="LISTENER/hit/svgimage"/></svg>',
  );
  server = await startExhibitServer({
    port: 4282,
    versions: {
      ...fixtures,
      probes: page(probes),
      plain: page('<h1>No colors of its own</h1>'),
      links: page(
        '<a id="out" href="https://example.com/a?b=c">out</a> <a id="script" href="javascript:document.title=1">script</a> <a id="in" href="next.html" target="_blank">in</a>',
      ),
      reload: page(
        `<button onclick="fetch('next.html').then(({ status }) => { document.querySelector('output').value += status + ' '; })">Load</button><output></output>`,
      ),
      drawing: {
        ...page(''),
        entry: 'drawing.svg',
        files: {
          'drawing.svg':
            '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">drawing</text><script>document.documentElement.dataset.ran = 1</script></svg>',
        },
      },
      circle: {
        title: 'Circle',
        kind: 'diagram',
        entry: 'circle.svg',
        files: {
          'circle.svg':
            '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="30" cy="30" r="20"/></svg>',
        },
      },
      hostile: { title: 'Hostile', kind: 'document', entry: 'bad.md', files: hostile },
      clicks: {
        title: 'Clicks',
        kind: 'diagram',
        entry: 'bad.mmd',
        files: { 'bad.mmd': aimed(hostileDiagram) },
      },
      calls: {
        ...page(''),
        live: { links: ['https://example.com/a?b=c'] },
        files: {
          'index.html': `<!doctype html><a id="out" href="https://example.com/a?b=c">out</a>
            <a id="made" href="https://example.com/">made</a><output></output>
            <script>document.title = 'ran'</script><button onclick="document.title = 'ran'">Run</button>
            <script src="app.js"></script>`,
          'app.js': `document.getElementById('made').href += '?secret=1';
            librechat.call('sales', {}).then((answer) => {
              document.querySelector('output').textContent = JSON.stringify(answer);
            });`,
        },
      },
      ...Object.fromEntries(
        RETURNS.map(({ script }, i) => [
          `return-${i}`,
          { ...page(''), files: returnFiles(script, listener), live: { links: [] } },
        ]),
      ),
      children: { ...page(''), files: childFiles, live: { links: [] } },
      ...Object.fromEntries(
        ROUTES.map((route) => [
          `live-${route}`,
          { ...page(''), files: leakFiles(route, listener), live: { links: [] } },
        ]),
      ),
      top: page(`<script>try { top.location = '${listener.url}/hit/top'; } catch {}</script>`),
      ...Object.fromEntries(
        ROUTES.map((route) => [
          `leak-${route}`,
          { ...page(''), files: { 'index.html': leakPage(route, listener) } },
        ]),
      ),
    },
  });
});

test.afterAll(async () => {
  await Promise.all([server?.close(), listener?.close()]);
});

async function open(tab: Page, id: string, theme = 'light'): Promise<FrameLocator> {
  await tab.goto(`${server.url}/?case=${id}&theme=${theme}`);
  return tab.frameLocator('section iframe').frameLocator('iframe');
}

const state = (tab: Page): ReturnType<Page['locator']> => tab.locator('section header span');

test('loads its own files, modules and data', async ({ page: tab }) => {
  const artifact = await open(tab, 'dashboard');
  await expect(artifact.locator('.tile')).toHaveCount(3);
  await expect(artifact.locator('.tile b').first()).toHaveText('47,400');
  await expect(artifact.locator('h1')).toHaveCSS('font-size', '22px');
  await expect(state(tab)).toHaveText('shown');
});

test('follows the theme of the host', async ({ page: tab }) => {
  const artifact = await open(tab, 'dashboard', 'dark');
  await expect(artifact.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(artifact.locator('body')).toHaveCSS('background-color', 'rgb(22, 24, 29)');
});

test('shows a page that sets no background on white, as a browser does', async ({ page: tab }) => {
  const artifact = await open(tab, 'plain', 'dark');
  await expect(artifact.locator('h1')).toHaveCSS('color', 'rgb(0, 0, 0)');
  const frame = tab.frameLocator('section iframe').locator('iframe');
  await expect(frame).toHaveCSS('background-color', 'rgb(255, 255, 255)');
});

test('shows a document with table, code, diagram, math and its own image', async ({
  page: tab,
}) => {
  const blocked: string[] = [];
  tab.on('console', (message) => {
    if (/content security policy/i.test(message.text())) blocked.push(message.text());
  });
  const reader = await open(tab, 'document');
  await expect(state(tab)).toHaveText('shown');
  await expect(reader.locator('h1')).toHaveText('Moving the seed catalogue');
  await expect(reader.locator('td')).toHaveCount(9);
  await expect(reader.locator('.hljs-keyword').first()).toHaveText('const');
  await expect(reader.locator('[data-part=diagram] svg')).toBeVisible();
  await expect(reader.locator('.katex-display')).toBeVisible();
  await expect(reader.locator('pre .katex')).toHaveCount(0);
  /** The page blocks nothing that its own reader asks for, the fonts of a formula included. */
  expect(blocked).toEqual([]);
  const image = reader.locator('img');
  await expect(image).toHaveCount(1);
  expect(await image.evaluate((img: HTMLImageElement) => img.decode().then(() => 1))).toBe(1);
  await reader.getByRole('link', { name: 'Photo of the store' }).click();
  await expect(state(tab)).toHaveText('asks to open https://example.com/store.png');
});

for (const { name, id, file, shown } of [
  { name: 'the document', id: 'document', file: '**/files/report.md', shown: 'h1' },
  { name: 'a part of the reader', id: 'document', file: '**/reader/rehype-katex*.js', shown: 'h1' },
  { name: 'the reader', id: 'document', file: '**/reader/main-*.js', shown: 'h1' },
  { name: 'Mermaid', id: 'diagram', file: '**/reader/mermaid*.js', shown: 'svg' },
]) {
  test(`says so when ${name} does not load, and recovers`, async ({ page: tab }) => {
    await tab.route(file, (route) => route.abort());
    const reader = await open(tab, id);
    await expect(state(tab)).toContainText('failed');
    await expect(reader.locator('[role=alert]')).toHaveCount(0);
    await tab.unroute(file);
    await tab.getByRole('button', { name: 'Try again' }).click();
    await expect(reader.locator(shown).first()).toBeVisible();
    await expect(state(tab)).toHaveText('shown');
  });
}

test('shows an SVG diagram as an image', async ({ page: tab }) => {
  const drawing = await open(tab, 'circle');
  await expect(drawing.locator('svg > circle')).toBeVisible();
  await expect(state(tab)).toHaveText('shown');
});

test('draws a diagram, and shows source and reason when it cannot', async ({ page: tab }) => {
  const reader = await open(tab, 'diagram', 'dark');
  await expect(reader.locator('[data-part=diagram] svg')).toContainText('Order placed');
  await expect(reader.locator('html')).toHaveClass('dark');
  const broken = await open(tab, 'broken');
  await expect(broken.getByRole('alert')).toContainText('Parse error');
  await expect(broken.locator('code')).toContainText('A[Order placed --> B');
});

test('runs and loads nothing a document or diagram asks for', async ({ page: tab }) => {
  const reader = await open(tab, 'hostile');
  await expect(reader.locator('h1')).toHaveText('Hostile');
  await expect(reader.locator('script:not([src]), iframe, [onerror]')).toHaveCount(0);
  await expect(reader.locator('a[href^="javascript"], a[href^="data"]')).toHaveCount(0);
  await expect(reader.locator('img')).toHaveAttribute('src', /\/files\/evil\.svg$/);
  const diagram = await open(tab, 'clicks');
  await expect(diagram.locator('[data-part=diagram] svg')).toContainText('Second');
  await diagram.locator('[data-part=diagram] svg').getByText('Second').click();
  await tab.waitForTimeout(SETTLE_MS);
  expect(await diagram.locator('html').evaluate(() => document.title)).toBe('');
  expect(listener.take()).toEqual([]);
});

test('has no origin, storage, cookies or access to the pages around it', async ({ page: tab }) => {
  const artifact = await open(tab, 'probes');
  const out = JSON.parse((await artifact.locator('#out').textContent()) ?? '{}');
  expect(out).toEqual({
    origin: 'null',
    storage: 'SecurityError',
    session: 'SecurityError',
    cookie: 'SecurityError',
    parent: 'SecurityError',
    top: 'SecurityError',
    eval: 'EvalError',
  });
});

test.describe('another server', () => {
  for (const route of ROUTES) {
    const tag = route === 'peer' ? '@chrome' : [];
    test(`is not reached by ${route}`, { tag }, async ({ page: tab, context }, { project }) => {
      test.skip(route === 'peer' && project.name !== 'chrome', 'Needs Connection-Allowlist');
      /** In a tab of its own, which may still be on its way to the other server when we go on. */
      const control = await context.newPage();
      await control.goto(`${listener.url}/control/${route}`);
      await expect.poll(() => listener.take(), { message: 'without our policy' }).toContain(route);
      for (const other of context.pages().filter((candidate) => candidate !== tab)) {
        await other.close();
      }
      /** A connection to a peer sends more than once. */
      listener.take();
      await open(tab, `leak-${route}`);
      await expect(state(tab)).not.toHaveText('loading');
      await tab.waitForTimeout(SETTLE_MS);
      expect(listener.take()).toEqual([]);
    });
  }

  test('is not reached by navigating the whole tab', async ({ page: tab }) => {
    await open(tab, 'top');
    await tab.waitForTimeout(SETTLE_MS);
    expect(listener.take()).toEqual([]);
    expect(tab.url()).toContain(server.url);
  });
});

test.describe('a live page', () => {
  for (const route of ROUTES) {
    test(
      `reaches no other server by ${route}`,
      { tag: route === 'peer' ? '@chrome' : [] },
      async ({ page: tab }) => {
        listener.take();
        await open(tab, `live-${route}`);
        await expect(state(tab)).not.toHaveText('loading');
        await tab.waitForTimeout(SETTLE_MS);
        expect(listener.take()).toEqual([]);
      },
    );
  }

  for (const [i, { name }] of RETURNS.entries()) {
    test(`has no peer connections through ${name}`, async ({ page: tab }) => {
      const out = (await open(tab, `return-${i}`)).locator('#out');
      await expect(out).toContainText('tried');
      await tab.waitForTimeout(SETTLE_MS);
      await expect(out).not.toContainText('opened');
    });
  }

  test('cannot use the window of a child frame', { tag: '@chrome' }, async ({ page: tab }) => {
    const artifact = await open(tab, 'children');
    const found = artifact.locator('output');
    await expect(found).not.toBeEmpty({ timeout: 15_000 });
    expect(JSON.parse(await found.innerText())).toEqual({
      'its own': true,
      'no address': false,
      'about:blank': false,
      srcdoc: false,
      'srcdoc, asking for the same origin': false,
      'no address, asking for the same origin': false,
      'a page of the artifact': false,
    });
  });

  test('runs its script files only, and gets no answer to a call yet', async ({ page: tab }) => {
    const artifact = await open(tab, 'calls');
    await expect(artifact.locator('output')).toHaveText('{"ok":false,"code":"off"}');
    await artifact.getByRole('button').click();
    expect(await artifact.locator('html').evaluate(() => document.title)).toBe('');
    await expect(state(tab)).toHaveText('shown');
  });

  test('opens only the addresses that stand in its files', async ({ page: tab }) => {
    const artifact = await open(tab, 'calls');
    await expect(artifact.locator('output')).not.toBeEmpty();
    /** The page says a second time that it is there, and the state would be that again. */
    await tab.waitForTimeout(SETTLE_MS);
    await artifact.locator('#made').click();
    await tab.waitForTimeout(SETTLE_MS);
    await expect(state(tab)).toHaveText('shown');
    await artifact.locator('#out').click();
    await expect(state(tab)).toHaveText('asks to open https://example.com/a?b=c');
  });
});

test('asks the host to open a link, and opens its own files in place', async ({ page: tab }) => {
  const artifact = await open(tab, 'links');
  await expect(state(tab)).toHaveText('shown');
  await artifact.locator('#script').click();
  await expect(state(tab)).toHaveText('shown');
  await artifact.locator('#out').click();
  await expect(state(tab)).toHaveText('asks to open https://example.com/a?b=c');
  await artifact.locator('#in').click();
  await expect(artifact.locator('#next')).toHaveText('next page');
});

test('does not open in a tab of its own', async ({ page: tab, request }) => {
  const cases: { id: string; url: string }[] = await (
    await request.get(`${server.url}/cases`)
  ).json();
  const url = cases.find(({ id }) => id === 'dashboard')?.url ?? '';
  for (const address of [url, url.replace(/view$/, 'files/index.html')]) {
    const response = await tab.goto(address);
    expect(response?.status()).toBe(404);
  }
});

test('does not open in a tab from the cache of a frame', async ({ page: tab }) => {
  const cases = [
    { id: 'dashboard', name: 'index.html', content: '.tile' },
    { id: 'drawing', name: 'drawing.svg', content: 'text' },
  ];
  for (const { id, name, content } of cases) {
    for (const reopen of ['address', 'link']) {
      await tab.goto(`${server.siblingUrl}/?case=${id}`);
      const artifact = tab.frameLocator('section iframe').frameLocator('iframe');
      await expect(artifact.locator(content).first()).toBeVisible();
      const file = tab.frames().find((frame) => frame.url().endsWith(`/files/${name}`));
      const address = file?.url() ?? '';
      expect(address).not.toBe('');
      if (reopen === 'address') {
        await tab.goto(address);
      } else {
        await tab.evaluate((href) => location.assign(href), address);
        await tab.waitForURL(address);
      }
      await expect(tab.locator('body')).toHaveText('Not found');
    }
  }
});

test('stops loading files into an open page when the access is taken away', async ({
  page: tab,
}) => {
  const artifact = await open(tab, 'reload');
  const statuses = artifact.locator('output');
  const load = artifact.getByRole('button');
  try {
    await load.click();
    await expect(statuses).toHaveText('200');
    /** The browser has the file by now, and still has to ask. */
    server.setAccess('reload', false);
    await load.click();
    await expect(statuses).toHaveText('200 404');
    server.setAccess('reload', true);
    await load.click();
    await expect(statuses).toHaveText('200 404 200');
  } finally {
    server.setAccess('reload', true);
  }
});

test('gives another site nothing that has the address', async ({ page: tab }) => {
  await open(tab, 'dashboard');
  await expect(state(tab)).toHaveText('shown');
  const address = tab.frames().find((frame) => frame.url().endsWith('/files/index.html'));
  const url = address?.url() ?? '';
  expect(url).not.toBe('');
  /** The gallery on an address that is neither LibreChat's nor the artifacts'. */
  await tab.goto(server.url.replace('localhost', '127.0.0.1'));
  await expect(tab.locator('section').first()).toBeVisible();
  const read = (target: string) =>
    tab.evaluate(
      (href) =>
        fetch(href).then(
          ({ status }) => status,
          () => 'refused',
        ),
      target,
    );
  expect([404, 'refused']).toContain(await read(url));
  expect([404, 'refused']).toContain(await read(url.replace('files/index.html', 'view')));
});

test('shows nothing for an expired address', async ({ page: tab }) => {
  await open(tab, 'expired');
  await expect(state(tab)).toHaveText('no answer');
  await expect(tab.frameLocator('section iframe').locator('body')).toHaveText('Not found');
});
