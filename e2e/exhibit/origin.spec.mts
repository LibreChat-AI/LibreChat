import { test, expect } from '@playwright/test';
import type { FrameLocator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Listener } from './leaks.mts';
import type { Fixture } from './versions.mts';
import { leakPage, listen, ROUTES } from './leaks.mts';
import { startExhibitServer } from './server.mts';
import { fixtures } from './versions.mts';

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
  listener = await listen();
  server = await startExhibitServer({
    port: 4282,
    versions: {
      ...fixtures,
      probes: page(probes),
      links: page(
        '<a id="out" href="https://example.com/a?b=c">out</a> <a id="script" href="javascript:document.title=1">script</a> <a id="in" href="next.html" target="_blank">in</a>',
      ),
      drawing: {
        ...page(''),
        entry: 'drawing.svg',
        files: {
          'drawing.svg':
            '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">drawing</text><script>document.documentElement.dataset.ran = 1</script></svg>',
        },
      },
      top: page(`<script>try { top.location = '${listener.url}/hit/top'; } catch {}</script>`),
      ...Object.fromEntries(
        ROUTES.map((route) => [
          `leak-${route}`,
          { ...page(''), files: { 'index.html': leakPage(route, listener.url) } },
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
    test(`is not reached by ${route}`, async ({ page: tab, context }) => {
      await tab.goto(`${listener.url}/control/${route}`);
      await expect.poll(() => listener.take(), { message: 'without our policy' }).toContain(route);
      for (const other of context.pages().filter((candidate) => candidate !== tab)) {
        await other.close();
      }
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

test('shows nothing for an expired address', async ({ page: tab }) => {
  await open(tab, 'expired');
  await expect(state(tab)).toHaveText('no answer');
  await expect(tab.frameLocator('section iframe').locator('body')).toHaveText('Not found');
});
