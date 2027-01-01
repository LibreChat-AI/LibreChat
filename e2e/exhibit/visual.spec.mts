import { test, expect } from '@playwright/test';
import type { FrameLocator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Listener } from './leaks.mts';
import { leakScript, listen, ROUTES } from './leaks.mts';
import { startExhibitServer } from './server.mts';

/** Long enough for every route of `leaks.mts` to arrive where nothing stops it. */
const SETTLE_MS = 1_200;

let server: ExhibitServer;
let listener: Listener;

test.beforeAll(async () => {
  /** Builds the page with LibreChat's own component, which takes longer than a test. */
  test.setTimeout(180_000);
  [server, listener] = await Promise.all([
    startExhibitServer({ port: 4288, panel: true }),
    listen(),
  ]);
});
test.afterAll(async () => {
  await Promise.all([server?.close(), listener?.close()]);
});

const drawingIn = (tab: Page, index = 0): FrameLocator =>
  tab.locator('.message-render iframe').nth(index).contentFrame().frameLocator('iframe');

async function open(tab: Page, pages: string[], theme = 'light'): Promise<FrameLocator> {
  const text = encodeURIComponent(JSON.stringify(pages));
  await tab.goto(`${server.url}/panel/?drawn&theme=${theme}#${text}`);
  return drawingIn(tab);
}
const words = (tab: Page) => tab.locator('.message-render p:visible:not(.sr-only)');

test('draws in the colors and the height of its place, and follows the theme', async ({
  page: tab,
}) => {
  const drawing = await open(tab, [
    '<style>div { height: 233px; color: var(--accent) }</style><div>Gears</div>',
  ]);
  await expect(drawing.locator('div')).toBeVisible();
  const box = tab.locator('.message-render iframe');
  await expect.poll(async () => (await box.boundingBox())?.height).toBe(237);
  const text = () => drawing.locator('body').evaluate((body) => getComputedStyle(body).color);
  const chat = () => tab.locator('main').evaluate((main) => getComputedStyle(main).color);
  expect(await text()).toBe(await chat());
  const before = await text();
  await tab.evaluate(() => document.documentElement.classList.add('dark'));
  await expect.poll(text).not.toBe(before);
  expect(await text()).toBe(await chat());
  await expect(drawing.locator('body')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('runs its scripts as one, with their handlers and names that a browser keeps', async ({
  page: tab,
}) => {
  const drawing = await open(tab, [
    `<button onclick="turns++; show()">Turn</button><output></output>
     <script>const top = 'Turns: '; let turns = 1;</script>
     <script>function show() { document.querySelector('output').textContent = top + turns; } show();</script>`,
  ]);
  await expect(drawing.locator('output')).toHaveText('Turns: 1');
  await drawing.getByRole('button').click();
  await expect(drawing.locator('output')).toHaveText('Turns: 2');
});

test('has its handlers before its scripts run', async ({ page: tab }) => {
  const drawing = await open(tab, [
    `<button onclick="count()">Turn</button><output></output>
     <script>let turns = 0; const count = () => { document.querySelector('output').textContent = ++turns; };</script>
     <script>document.querySelector('button').click();</script>`,
  ]);
  await expect(drawing.locator('output')).toHaveText('1');
});

test('runs where the browser has no hash function, as on plain http', async ({ page: tab }) => {
  await tab.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
  const drawing = await open(tab, [
    `<output></output><script>document.querySelector('output').textContent = 'Grüße, 世界 🌍';</script>`,
  ]);
  await expect(drawing.locator('output')).toHaveText('Grüße, 世界 🌍');
});

test('scrolls inside where it is higher than it may be', async ({ page: tab }) => {
  const drawing = await open(tab, ['<div style="height:3000px">High</div>']);
  await expect(drawing.locator('div')).toBeVisible();
  const box = tab.locator('.message-render iframe');
  await expect.poll(async () => (await box.boundingBox())?.height).toBe(800);
  await expect(drawing.locator('html')).toHaveCSS('overflow-y', 'auto');
});

test('keeps the text of a drawing large enough to read on a phone', async ({ page: tab }) => {
  await tab.setViewportSize({ width: 375, height: 700 });
  const drawing = await open(tab, [
    '<svg viewBox="0 0 640 200"><text x="10" y="40" font-size="14">Small</text></svg>',
  ]);
  const text = drawing.locator('text');
  await expect(text).toBeVisible();
  await expect
    .poll(() => text.evaluate((node: SVGTextElement) => 14 * (node.getScreenCTM()?.a ?? 0)))
    .toBeGreaterThanOrEqual(11.9);
  const page = tab.locator('html');
  expect(await page.evaluate(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)).toBe(0);
});

test('has no origin, storage, cookies or access to the pages around it', async ({
  page: tab,
  context,
}) => {
  await context.addCookies(
    ['localhost', 'artifacts.localhost'].map((domain) => ({
      domain,
      path: '/',
      name: 'session',
      value: 'secret',
    })),
  );
  const drawing = await open(tab, [
    `<pre></pre><script>const attempt = (use) => { try { return String(use()); } catch (error) { return error.name; } };
     document.querySelector('pre').textContent = JSON.stringify([
       self.origin, attempt(() => localStorage.length), attempt(() => document.cookie),
       attempt(() => parent.document.title), attempt(() => window.top.document.title),
       attempt(() => (0, eval)('1')),
     ]);</script>`,
  ]);
  const found = JSON.parse((await drawing.locator('pre').textContent()) ?? '');
  /** WebKit says that there are none instead of refusing. */
  const cookies = expect.stringMatching(/^(SecurityError)?$/);
  expect(found).toEqual([
    'null',
    'SecurityError',
    cookies,
    'SecurityError',
    'SecurityError',
    'EvalError',
  ]);
});

for (const route of ROUTES) {
  test(`reaches no other server by ${route}`, async ({ page: tab }) => {
    listener.take();
    /** Where the browser refuses at once, the script fails and words take its place. */
    const hasRun = tab.waitForEvent('console', (message) => message.text() === 'Runs');
    await open(tab, [`<script>console.log('Runs'); ${leakScript(route, listener)}</script>`]);
    await hasRun;
    await tab.waitForTimeout(SETTLE_MS);
    expect(listener.take()).toEqual([]);
    expect(tab.url()).toContain(server.url);
  });
}

test('is read as text when its script fails before anything is drawn', async ({ page: tab }) => {
  await open(tab, ['<p>Half</p><script>missing();</script>']);
  await expect(words(tab)).toHaveText('What it shows.');
  await expect(tab.getByRole('button', { name: 'Show' })).toHaveCount(0);
  await expect(tab.locator('body')).not.toContainText('missing');
});

test('is read as text when its script cannot be read at all', async ({ page: tab }) => {
  await open(tab, ['<p>Gears</p><script>let let = 1 1</script>']);
  await expect(words(tab)).toHaveCount(1);
  await expect(tab.locator('.message-render iframe')).toHaveCount(0);
});

const LATE = {
  'when the page is ready': "document.addEventListener('DOMContentLoaded', () => missing());",
  'in the next frame': 'requestAnimationFrame(() => missing());',
  'in a promise': '(async () => { await 0; missing(); })();',
};
for (const [when, script] of Object.entries(LATE)) {
  for (const place of ['<canvas></canvas>', '<svg viewBox="0 0 360 200"></svg>']) {
    test(`is read as text when it fails ${when} and leaves an empty ${place.slice(1, 4)}`, async ({
      page: tab,
    }) => {
      await open(tab, [`${place}<script>${script}</script>`]);
      await expect(words(tab)).toHaveText('What it shows.');
    });
  }
}

test('stays there when it fails after a part is drawn', async ({ page: tab }) => {
  const label = `<svg viewBox="0 0 360 200"><text x="20" y="40">Gears</text></svg>`;
  const drawing = await open(tab, [
    `<svg viewBox="0 0 360 200"><circle r="40" cx="90" cy="90" /></svg><script>${LATE['in the next frame']}</script>`,
    `<canvas></canvas><script>document.querySelector('canvas').getContext('2d').fillRect(0, 0, 50, 50); ${LATE['in the next frame']}</script>`,
  ]);
  await expect(drawing.locator('circle')).toBeVisible();
  await tab.waitForTimeout(SETTLE_MS);
  await expect(drawing.locator('circle')).toBeVisible();
  await expect(drawingIn(tab, 1).locator('canvas')).toBeVisible();

  const text = await open(await tab.context().newPage(), [
    `${label}<script>${LATE['in the next frame']}</script>`,
  ]);
  await tab.waitForTimeout(SETTLE_MS);
  await expect(text.getByText('Gears')).toBeVisible();
});

test('stays there when a canvas of it cannot be read', async ({ page: tab }) => {
  const drawing = await open(tab, [
    `<canvas></canvas><script>HTMLCanvasElement.prototype.toDataURL = () => missing(); ${LATE['in the next frame']}</script>`,
  ]);
  await expect(drawing.locator('canvas')).toBeVisible();
  await tab.waitForTimeout(3 * SETTLE_MS);
  await expect(drawing.locator('canvas')).toBeVisible();
  await expect(tab.getByRole('button', { name: 'Show' })).toHaveCount(0);
});

test('is drawn although something else in the browser fails next to it', async ({ page: tab }) => {
  await tab.addInitScript(() => {
    const fail = () => {
      throw new Error('Not of the drawing');
    };
    if (location.href === 'about:srcdoc') {
      document.addEventListener('readystatechange', fail, { once: true });
    }
  });
  const drawing = await open(tab, ['<button>Turn</button>']);
  await expect(drawing.getByRole('button', { name: 'Turn' })).toBeVisible();
});

test('goes on when it is busy for a while now and then', async ({ page: tab }) => {
  const drawing = await open(tab, [
    `<output>0</output><script>let rounds = 0; const work = () => {
      const end = Date.now() + 700; while (Date.now() < end) {}
      document.querySelector('output').textContent = ++rounds; setTimeout(work, 300);
    }; setTimeout(work, 300);</script>`,
  ]);
  await expect(drawing.locator('output')).toHaveText('8', { timeout: 20_000 });
});

test('stays there when a button of it fails later', async ({ page: tab }) => {
  const drawing = await open(tab, ['<button onclick="missing()">Break</button>']);
  await drawing.getByRole('button').click();
  await tab.waitForTimeout(2_000);
  await expect(drawing.getByRole('button')).toBeVisible();
});

test('gets no focus from somebody who is writing', async ({ page: tab }) => {
  await open(tab, [
    `<input autofocus><dialog>Asks</dialog><script>
      const take = () => { document.querySelector('input').focus(); document.querySelector('dialog').showModal(); };
      take(); setInterval(take, 50);
    </script>`,
  ]);
  const field = tab.getByLabel('Message');
  await field.click();
  await field.pressSequentially('Everything arrives here', { delay: 40 });
  await expect(field).toHaveValue('Everything arrives here');
});

test('can be used with the keyboard and the mouse', async ({ page: tab }) => {
  const drawing = await open(tab, [
    `<input aria-label="Speed"><button onclick="this.textContent = 'Done'">Go</button>`,
  ]);
  await drawing.getByLabel('Speed').click();
  await tab.keyboard.type('12');
  await expect(drawing.getByLabel('Speed')).toHaveValue('12');
  await tab.keyboard.press('Tab');
  await tab.keyboard.press('Enter');
  await expect(drawing.getByRole('button')).toHaveText('Done');
});

test(
  'is closed when its script does not end, and the one that shared its process can be shown again',
  { tag: '@chrome' },
  async ({ page: tab }, { project }) => {
    test.skip(project.name !== 'chrome', 'The others may run it in the process of the chat');
    await open(tab, ['<p>Busy</p><script>while (true) {}</script>', '<p>Calm</p>']);
    const show = tab.getByRole('button', { name: 'Show' });
    await expect(show).toHaveCount(2, { timeout: 10_000 });
    await expect(words(tab)).toHaveCount(2);
    await show.nth(1).click();
    await expect(drawingIn(tab).getByText('Calm')).toBeVisible();
    await expect(show).toHaveCount(1);
  },
);

test('does not stop the tab again after a reload when it did so once', async ({ page: tab }, {
  project,
}) => {
  test.skip(project.name === 'chrome', 'Runs it in a process of its own');
  await open(tab, [
    '<p>Slow</p><script>const end = Date.now() + 4000; while (Date.now() < end) {}</script>',
  ]);
  await expect(drawingIn(tab).getByText('Slow')).toBeVisible({ timeout: 15_000 });
  await tab.waitForTimeout(3_000);
  await tab.reload();
  await tab.getByRole('button', { name: 'Show' }).click();
  await expect(drawingIn(tab).getByText('Slow')).toBeVisible({ timeout: 15_000 });
});

test('a third one of the same answer is read as text', async ({ page: tab }) => {
  await open(tab, ['<p>1</p>', '<p>2</p>', '<p>3</p>']);
  await expect(drawingIn(tab, 1).getByText('2')).toBeVisible();
  await expect(tab.locator('.message-render iframe')).toHaveCount(2);
  await expect(words(tab)).toHaveCount(1);
});

test('is printed as its sentence', async ({ page: tab }) => {
  await open(tab, ['<p>Drawn</p>']);
  await tab.emulateMedia({ media: 'print' });
  await expect(tab.locator('.message-render iframe')).toBeHidden();
  await expect(words(tab)).toHaveText('What it shows.');
});
