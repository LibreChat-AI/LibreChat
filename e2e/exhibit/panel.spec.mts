import { test, expect } from '@playwright/test';
import type { FrameLocator, Locator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Fixture } from './versions.mts';
import { startExhibitServer } from './server.mts';
import { BUNDLER, FOCUSING } from './panel/states.mts';
import { traceDisplay } from './trace.mts';
import { liveFixtures } from './live.mts';
import { fixtures } from './versions.mts';

const LINK = 'https://example.com/a?secret=1';

/** Sends what it likes over the channel that the first script of a page was given. */
const forge = (reports: string) => `<script>
addEventListener('message', ({ ports }) => {
  for (const params of ${reports}) ports[0].postMessage({ method: 'exhibit/report', params });
});
</script><p>text</p>`;
const FORGED = `[
  { status: 'ok', errors: [{ message: '<img src=x onerror=alert(1)> **b** ' + 'a'.repeat(9000), html: '<b>' }], failedRequests: Array(90).fill({ url: 'x', reason: 'y' }), violations: 'none', signals: { textLength: 1, elements: 1, emptyCanvases: 0, overflows: false }, user: 'ben' },
  { status: 'great' }, { status: 'ok' }, null,
]`;

const page = (body: string): Fixture => ({
  title: 'Test page',
  kind: 'html',
  entry: 'index.html',
  files: { 'index.html': `<!doctype html><html><body>${body}</body></html>` },
});

const focusing = page(FOCUSING);

let server: ExhibitServer;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(120_000);
  server = await startExhibitServer({
    port: 4284,
    panel: true,
    versions: {
      ...fixtures,
      ...liveFixtures,
      drawing: {
        ...page(''),
        entry: 'drawing.svg',
        files: {
          'drawing.svg':
            '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">drawing</text></svg>',
        },
      },
      picture: page('<p>text</p><img src="late.png">'),
      forged: page(forge(FORGED)),
      loop: page(
        `<p>text</p><script>const draw = () => { requestAnimationFrame(draw); missing(); }; draw();</script>
        <script>console.error('Failed', { code: 5 }, new TypeError('bad')); Promise.reject(new Error('late'));
        new XMLHttpRequest().open('GET', 'never.json');</script>`,
      ),
      boxes: page('<div style="width:90px;height:90px;background:rgb(200, 10, 0)"></div>'),
      backdrop: page('<div style="height:100vh;background:#eee"><canvas></canvas></div>'),
      drawn: page(
        `<canvas></canvas><canvas></canvas><canvas style="display:none"></canvas><script>const [first, second] = document.querySelectorAll('canvas'); first.getContext('2d').fillRect(5, 5, 1, 1); second.getContext('2d');</script>`,
      ),
      patient: page(
        `<div id="app"></div><script>setTimeout(() => { document.getElementById('app').textContent = 'data'; }, 1100)</script>`,
      ),
      garbled: page(
        forge(`[{ status: 'ok', errors: [{ message: 7 }] }, { status: 'great' }, null]`),
      ),
      later: page(`<p>text</p><script>setTimeout(() => missing(), 4000)</script>`),
      handled: page(
        `<p>text</p><script>const end = new AbortController(); fetch('index.html', { signal: end.signal }).catch(() => {}); end.abort();
        </script>`,
      ),
      resizing: page(
        `<p>text</p><script>new ResizeObserver(([{ target }]) => { target.style.width = target.offsetWidth + 1 + 'px'; }).observe(document.querySelector('p'));</script>`,
      ),
      leaving: {
        ...page('<a href="other.html">other</a><script>setTimeout(() => missing(), 4000)</script>'),
        files: {
          'index.html':
            '<!doctype html><a href="other.html">other</a><script>setTimeout(() => missing(), 9000)</script>',
          'other.html': '<!doctype html><p>other page</p><script>elsewhere()</script>',
        },
      },
      redirect: {
        ...page(''),
        files: {
          'index.html': `<!doctype html><script>location.replace('other.html')</script>`,
          'other.html': '<!doctype html><p>other page</p><script src="other.js"></script>',
          'other.js': 'elsewhere()',
        },
      },
      links: page(`<a href="${LINK}">out</a>`),
      grabbing: page(
        `<a href="${LINK}">out</a><input><script>addEventListener('blur', () => setTimeout(() => { window.focus(); document.querySelector('input').focus(); }, 50));</script>`,
      ),
      focusing,
      form: page(`<input aria-label="Own"><button>Last</button>`),
      eager: page(
        `<a href="${LINK}">out</a><p>idle</p><script>setInterval(() => document.querySelector('a').click(), 100)</script>`,
      ),
    },
  });
});

test.afterAll(async () => {
  await server?.close();
});

const open = (tab: Page, state: string) => tab.goto(`${server.url}/panel/?state=${state}`);
const artifact = (tab: Page): FrameLocator =>
  tab.frameLocator('section iframe').frameLocator('iframe');
const dialog = (tab: Page): Locator => tab.getByRole('dialog', { name: 'Open this link?' });
/** Right after it is uncovered, the browser may still give the mouse to the page around it. */
const clickLink = async (tab: Page) => {
  const link = artifact(tab).locator('a');
  await expect(async () => {
    await tab.mouse.move(0, 0);
    await link.hover();
    expect(await link.evaluate((element) => element.matches(':hover'))).toBe(true);
  }).toPass();
  await link.click();
};
const retry = (tab: Page): Locator => tab.getByRole('button', { name: 'Retry' });

test('shows an artifact, also when its first address has expired', async ({ page: tab }) => {
  for (const state of ['page', 'renewed']) {
    await open(tab, state);
    await expect(artifact(tab).locator('.tile')).toHaveCount(3);
    await expect(tab.getByText('Loading artifact')).toHaveCount(0);
  }
});

test('covers the artifact until there is something to see', async ({ page: tab }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await tab.route(/report\.md$|late\.png$/, async (route) => {
    await held;
    await route.continue();
  });
  const { steps, note } = await traceDisplay(tab, /report\.md$/);
  await tab.goto(`${server.url}/panel/?state=document`, { waitUntil: 'domcontentloaded' });
  await expect(tab.locator('section iframe')).toHaveAttribute('inert', '');
  await tab.waitForTimeout(1_500);
  await expect(tab.getByText('Loading artifact')).toBeVisible();

  /** A slow image does not keep the rest of a page covered. */
  const other = await tab.context().newPage();
  await other.route(/late\.png$/, () => held);
  await other.goto(`${server.url}/panel/?state=picture`, { waitUntil: 'domcontentloaded' });
  await expect(other.getByText('Loading artifact')).toHaveCount(0);
  await expect(artifact(other).locator('p')).toHaveText('text');
  await other.close();

  note('the test lets the file through');
  release();
  try {
    await expect(tab.getByText('Loading artifact')).toHaveCount(0);
  } catch (error) {
    note('the test fails');
    /** Tells a display that is late from one that never comes. */
    await tab.waitForTimeout(10_000);
    note('the test ends');
    console.log(steps.join('\n'));
    throw error;
  }
  await expect(artifact(tab).locator('h1')).toBeVisible();
});

test('shows a file that is not a page', async ({ page: tab }) => {
  await open(tab, 'drawing');
  await expect(tab.getByText('Loading artifact')).toHaveCount(0);
  await expect(artifact(tab).locator('text')).toHaveText('drawing');
});

test('says why there is nothing to see', async ({ page: tab }) => {
  const messages = {
    loading: 'Loading artifact',
    expired: 'This view has expired',
    away: 'The artifact cannot be reached',
    failed: 'This artifact cannot be displayed',
    gone: 'This artifact is not available',
    error: 'The artifact could not be opened',
  };
  for (const [state, message] of Object.entries(messages)) {
    await open(tab, state);
    await expect(tab.getByText(message)).toBeVisible();
    await expect(retry(tab)).toHaveCount(['loading', 'gone'].includes(state) ? 0 : 1);
  }
  await retry(tab).click();
  await expect(artifact(tab).locator('.tile')).toHaveCount(3);
});

test('keeps offering to try again', async ({ page: tab }) => {
  await open(tab, 'expired');
  for (let attempt = 0; attempt < 2; attempt++) {
    await retry(tab).click();
    await expect(tab.getByText('Loading artifact')).toBeVisible();
    await expect(tab.getByText('This view has expired')).toBeVisible();
  }
});

test('works with the keyboard and gives focus back', async ({ page: tab }) => {
  await tab.goto(`${server.url}/panel/`);
  const opener = tab.getByRole('button', { name: 'Page', exact: true });
  await opener.focus();
  await tab.keyboard.press('Enter');
  await expect(tab.getByRole('heading', { name: fixtures.dashboard.title })).toBeFocused();
  await expect(artifact(tab).locator('.tile')).toHaveCount(3);

  const skip = tab.getByRole('button', { name: 'Skip past the artifact' });
  await skip.focus();
  await expect(skip).toBeInViewport();
  await tab.keyboard.press('Enter');
  await expect(skip).not.toBeFocused();
  await tab.keyboard.press('Escape');
  await expect(tab.locator('section')).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('keeps the way to close it in view beside a narrow chat', async ({ page: tab }) => {
  await open(tab, 'older');
  const close = tab.getByRole('button', { name: 'Close artifact' });
  const title = tab.locator('section h2');
  const menu = (await tab.locator('nav').boundingBox())?.width ?? 0;
  for (const width of [640, 270, 150]) {
    await tab.setViewportSize({ width: menu + width, height: 800 });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(title).not.toHaveCSS('width', '0px');
  }
});

test('follows a change of theme', async ({ page: tab }) => {
  await open(tab, 'page');
  await expect(artifact(tab).locator('html')).toHaveAttribute('data-theme', 'light');
  await tab.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(artifact(tab).locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('asks before it opens a link', { tag: '@chrome' }, async ({ page: tab }) => {
  await tab.context().route(`${LINK}*`, (route) => route.fulfill({ body: 'elsewhere' }));
  await open(tab, 'links');
  await clickLink(tab);
  await expect(dialog(tab).getByText(LINK)).toBeFocused();
  expect(tab.context().pages()).toHaveLength(1);

  await tab.keyboard.press('Escape');
  await expect(dialog(tab)).toHaveCount(0);
  await expect(tab.locator('section')).toHaveCount(1);

  await tab.waitForTimeout(1_100);
  await clickLink(tab);
  const opened = tab.context().waitForEvent('page');
  await dialog(tab).getByRole('link', { name: 'Open link' }).click();
  const other = await opened;
  await other.waitForURL(LINK);
  expect(await other.evaluate(() => window.opener)).toBeNull();
  await expect(dialog(tab)).toHaveCount(0);
});

test(
  'keeps the keys in the question, also when the page wants them',
  { tag: '@chrome' },
  async ({ page: tab }) => {
    await open(tab, 'shelved-grabbing');
    await clickLink(tab);
    await expect(dialog(tab)).toBeVisible();
    /** Long enough for the page to try more than once. */
    await tab.waitForTimeout(500);
    await expect(dialog(tab).getByText(LINK)).toBeFocused();
    await tab.keyboard.press('Escape');
    await expect(dialog(tab)).toHaveCount(0);
  },
);

for (const key of ['Enter', 'Space']) {
  test(
    `takes no ${key} that is typed while the question appears for an answer`,
    { tag: '@chrome' },
    async ({ page: tab }) => {
      await tab.context().route(`${LINK}*`, (route) => route.fulfill({ body: 'elsewhere' }));
      await open(tab, 'shelved-grabbing');
      await clickLink(tab);
      /** Not awaited: the browser may never confirm a key when the artifact closes before it. */
      for (let time = 0; time < 20; time++) {
        void tab.keyboard.press(key).catch(() => undefined);
        await tab.waitForTimeout(20);
      }
      await expect(tab.getByText('The artifact is closed for now').first()).toBeAttached();
      await expect(dialog(tab).getByText(LINK)).toBeFocused();
      await tab.keyboard.press(key);
      expect(tab.context().pages()).toHaveLength(1);
    },
  );
}

test.describe('while a person types beside an artifact', { tag: '@chrome' }, () => {
  const SECRET = 'abcdefghijklmnopqrst';
  const settings = (tab: Page, state: string) =>
    tab.goto(`${server.url}/panel/?state=${state}&settings`);
  const away = (tab: Page) => tab.getByText(/^The (artifact|interactive view) is closed for now$/);
  const keysOf = (tab: Page): string[] => {
    const keys: string[] = [];
    tab.on('console', (message) => {
      if (message.text().startsWith('page key')) {
        keys.push(message.text());
      }
    });
    return keys;
  };

  /** In Firefox a click or a Tab first gets only as far as the frame, on any page. */
  const reach = (place: Locator, step: () => Promise<void>) =>
    expect(async () => {
      await step();
      await expect(place).toBeFocused({ timeout: 500 });
    }).toPass();

  /** One of the library, one that is written into a message, and the interactive view of a tool. */
  const VIEWS = [
    { state: 'shelved-focusing', frame: 'section iframe', shown: artifact },
    {
      state: 'quoted',
      frame: 'iframe[title="Sandpack Preview"]',
      shown: (tab: Page) => tab.frameLocator('iframe[title="Sandpack Preview"]'),
    },
    {
      state: 'viewed',
      frame: 'iframe[title^="MCP HTML Resource"]',
      shown: (tab: Page) => tab.frameLocator('iframe[title^="MCP HTML Resource"]'),
    },
  ];
  test.beforeEach(async ({ page: tab }) => {
    const body = focusing.files['index.html'];
    await tab.route(`${BUNDLER}**`, (route) => route.fulfill({ contentType: 'text/html', body }));
  });

  const DIALOGS = ['Settings in a dialog', 'Settings in the other dialog'];
  const PLACES = ['Settings', ...DIALOGS];
  for (const { place, state, frame, shown } of VIEWS.flatMap((view) =>
    PLACES.map((place) => ({ ...view, place })),
  )) {
    test(`a secret stays in its field, hidden or shown: ${place}, ${state}`, async ({
      page: tab,
    }) => {
      const keys = keysOf(tab);
      await settings(tab, state);
      await expect(shown(tab).getByLabel('Own')).toBeFocused();
      await tab.getByRole('button', { name: place, exact: true }).click();
      const field = tab.getByLabel('Key', { exact: true });
      await field.click();
      await tab.keyboard.type(SECRET, { delay: 30 });
      await expect(field).toHaveValue(SECRET);
      await expect(tab.locator(frame)).toHaveCount(0);
      await expect(away(tab).first()).toBeAttached();
      await expect(field).toBeFocused();

      await tab.getByRole('button', { name: 'Show secret' }).click();
      await expect(field).toHaveAttribute('type', 'text');
      await tab.waitForTimeout(300);
      await expect(tab.locator(frame)).toHaveCount(0);
      await field.click();
      await tab.keyboard.press('End');
      await tab.keyboard.type(SECRET, { delay: 30 });
      await expect(field).toHaveValue(SECRET + SECRET);

      const other = tab.getByLabel('Password');
      await other.click();
      await tab.keyboard.type(SECRET, { delay: 30 });
      await expect(other).toHaveValue(SECRET);
      expect(keys).toEqual([]);

      await tab.getByRole('button', { name: 'Done' }).click();
      await expect(shown(tab).getByLabel('Own')).toBeVisible();
      await expect(away(tab)).toHaveCount(0);
    });
  }

  test('says without taking the focus that the artifact is closed', async ({ page: tab }) => {
    await settings(tab, 'shelved-form');
    await expect(artifact(tab).getByLabel('Own')).toBeVisible();
    await tab.getByRole('button', { name: 'Settings in a dialog' }).click();
    const said = tab.locator('[aria-live="polite"]', { hasText: 'closed for now' });
    await tab.getByLabel('Key', { exact: true }).focus();
    await expect(said).toHaveCount(1);
    expect(await said.evaluate((region) => region.closest('[aria-hidden="true"]'))).toBeNull();
    await expect(tab.getByLabel('Key', { exact: true })).toBeFocused();
  });

  for (const place of DIALOGS) {
    test(`a dialog in front closes with Escape: ${place}`, async ({ page: tab }) => {
      await settings(tab, 'shelved-focusing');
      await expect(artifact(tab).getByLabel('Own')).toBeFocused();
      for (let round = 0; round < 5; round++) {
        await tab.getByRole('button', { name: place }).click();
        await expect(tab.getByRole('dialog').getByLabel('Name')).toBeVisible();
        await tab.waitForTimeout(600);
        await tab.keyboard.press('Escape');
        await expect(tab.getByRole('dialog')).toHaveCount(0);
      }
      await expect(artifact(tab).getByLabel('Own')).toBeVisible();
    });

    for (const { state, shown } of VIEWS) {
      test(`a dialog in front keeps what is typed: ${place}, ${state}`, async ({ page: tab }) => {
        await settings(tab, state);
        await expect(shown(tab).getByLabel('Own')).toBeFocused();
        await tab.getByRole('button', { name: place }).click();
        await expect(away(tab).first()).toBeAttached();
        const name = tab.getByLabel('Name');
        await name.click();
        await tab.keyboard.type(SECRET, { delay: 30 });
        await expect(name).toHaveValue(SECRET);
      });
    }
  }

  test('the artifact can still be used by mouse, also after a dialog', async ({ page: tab }) => {
    await settings(tab, 'shelved-form');
    const own = artifact(tab).getByLabel('Own');
    await reach(own, () => own.click());
    await tab.keyboard.type('by mouse');
    await expect(own).toHaveValue('by mouse');

    await tab.getByRole('button', { name: 'Settings in a dialog' }).click();
    await tab.keyboard.press('Escape');
    await expect(tab.getByRole('dialog')).toHaveCount(0);
    await expect(own).toHaveValue('by mouse');
    await reach(own, () => own.click());
    await tab.keyboard.press('End');
    await tab.keyboard.type(' again');
    await expect(own).toHaveValue('by mouse again');
  });

  test('the artifact can still be used by keyboard', async ({ page: tab }) => {
    await settings(tab, 'shelved-form');
    const own = artifact(tab).getByLabel('Own');
    await expect(own).toBeVisible();
    const before = tab.getByRole('button', { name: 'Skip past the artifact' });
    await before.focus();
    await reach(own, () => tab.keyboard.press('Tab'));
    await tab.keyboard.type('by keyboard');
    await expect(own).toHaveValue('by keyboard');
    await reach(before, () => tab.keyboard.press('Shift+Tab'));
  });
});

test('does not let a script ask by itself or trap a person in questions', async ({ page: tab }) => {
  /** The page itself notes whether it was asked. A look from here counts as activity, as a click
   *  would, and the script, which asks ten times a second, may use it before the look is over. */
  await tab.addInitScript(() => {
    setTimeout(() => {
      const { length } = document.querySelectorAll('[role="dialog"]');
      document.documentElement.setAttribute('data-asked', String(length));
    }, 3_000);
  });
  await open(tab, 'eager');
  await tab.waitForTimeout(3_500);
  await expect(tab.locator('html')).toHaveAttribute('data-asked', '0');

  await expect(dialog(tab)).toBeVisible();
  await dialog(tab).getByRole('button', { name: 'Cancel' }).click();
  await tab.getByRole('button', { name: 'Close artifact' }).click();
  await expect(tab.locator('section')).toHaveCount(0);
});

test('opens, compares and restores versions', async ({ page: tab }) => {
  await open(tab, 'older');
  const heading = artifact(tab).locator('h1');
  await expect(heading).toHaveText('Garden shop, with a chart');
  await expect(tab.getByText('This is version 3. The newest is version 6.')).toBeVisible();

  await tab.getByRole('button', { name: 'Version 3' }).click();
  await expect(tab.getByRole('menuitemradio', { name: /^Version 3 · Sent to Ana/ })).toHaveCount(0);
  await tab.getByRole('menuitem', { name: 'Show older versions' }).click();
  await expect(tab.getByRole('menuitemradio', { name: /^Version 3 · Sent to Ana/ })).toBeChecked();
  await tab.keyboard.press('Escape');
  await expect(tab.getByRole('menu')).toHaveCount(0);
  await expect(tab.locator('section')).toHaveCount(1);

  const restore = tab.getByRole('button', { name: 'Restore this version' });
  await restore.click();
  await tab.keyboard.press('Escape');
  await expect(tab.getByRole('dialog')).toHaveCount(0);
  await expect(restore).toBeFocused();
  await restore.click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Restore this version' }).click();
  await expect(tab.getByRole('button', { name: 'Version 7' })).toBeVisible();
  await expect(heading).toHaveText('Garden shop, with a chart');
  await expect(restore).toHaveCount(0);
});

test('shows the files as text and keeps the artifact as it was', async ({ page: tab }) => {
  await open(tab, 'files');
  const heading = artifact(tab).getByRole('heading');
  await heading.evaluate((element) => (element.textContent = 'Changed by hand'));
  await tab.getByRole('button', { name: 'Show code' }).click();
  await expect(tab.getByLabel('Content of index.html')).toContainText('<!doctype html>');
  await expect(tab.locator('pre .hljs-tag').first()).toBeVisible();
  await expect(tab.locator('section iframe')).toBeHidden();

  const choose = async (path: string) => {
    await tab.getByRole('button', { name: 'choose another' }).click();
    await tab.getByRole('menuitemradio', { name: path }).click();
  };
  await choose('lib/numbers.js');
  await expect(tab.getByLabel('Content of lib/numbers.js')).toContainText('export');
  await choose('photo.png');
  await expect(tab.getByText('This file is not text')).toBeVisible();
  await choose('visits.csv');
  await expect(tab.getByText('This file is too large')).toBeVisible();

  await tab.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(heading).toHaveText('Changed by hand');
});

test('keeps a version that someone else has overtaken, and says so', async ({ page: tab }) => {
  await open(tab, 'contested');
  await expect(artifact(tab).locator('h1')).toBeVisible();
  await tab.getByRole('button', { name: 'Restore this version' }).click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Restore this version' }).click();
  await expect(tab.getByText('This is version 3. The newest is version 7.')).toBeVisible();
  await expect(tab.getByText(/Someone else changed this artifact/).first()).toBeVisible();

  await open(tab, 'visitor');
  await expect(artifact(tab).locator('h1')).toBeVisible();
  await expect(tab.getByRole('button', { name: 'Restore this version' })).toHaveCount(0);
  await open(tab, 'pruned');
  await tab.getByRole('button', { name: 'Show the newest version' }).click();
  await expect(artifact(tab).locator('h1')).toBeVisible();
});

test('draws a page while it is written, without its scripts', async ({ page: tab }) => {
  await open(tab, 'writing-page');
  await expect(tab.getByText('Waiting for something to show')).toBeVisible();
  /** The state on display, which the next one covers once it is loaded. */
  const shown = tab.frameLocator('section iframe.z-10');
  const heading = shown.getByRole('heading', { name: 'Garden shop', includeHidden: true });
  await expect(heading).toHaveCount(1);
  expect(await heading.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
  await expect(shown.locator('tr')).toHaveCount(8, { timeout: 15_000 });
  await expect(shown.locator('body')).not.toContainText('a script ran');
  await expect(tab.locator('section iframe')).toHaveCount(2);
});

test('lets nothing out of a page that is being written', async ({ page: tab }) => {
  /** Not the `request` event: that one also tells of requests that the page's policy has stopped. */
  const asked: string[] = [];
  await tab.route('https://example.com/**', (route) => {
    asked.push(route.request().url());
    return route.abort();
  });
  await open(tab, 'writing-eager');
  const shown = tab.frameLocator('section iframe.z-10');
  await expect(shown.getByText('Only this text may be seen.')).toHaveCount(1, { timeout: 10_000 });
  await expect(shown.locator('button')).toHaveCount(1, { timeout: 10_000 });
  await tab.waitForTimeout(1_000);
  await expect(shown.locator('body')).not.toContainText('ran');
  expect(asked).toEqual([]);
  await tab.keyboard.press('Tab');
  await expect(tab.locator('iframe:focus')).toHaveCount(0);
});

test('keeps a page that is written and sets no colors readable in the dark', async ({
  page: tab,
}) => {
  await tab.goto(`${server.url}/panel/?state=writing-eager&theme=dark`);
  const shown = tab.frameLocator('section iframe.z-10');
  await expect(shown.locator('button')).toHaveCount(1, { timeout: 10_000 });
  const box = await tab.locator('section iframe.z-10').boundingBox();
  const { x = 0, y = 0, width = 0, height = 0 } = box ?? {};
  const corner = { x: x + width - 20, y: y + height - 20, width: 4, height: 4 };
  const picture = (await tab.screenshot({ clip: corner })).toString('base64');
  const color = await tab.evaluate(async (source) => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const context = document.createElement('canvas').getContext('2d');
    context?.drawImage(image, 0, 0);
    return Array.from(context?.getImageData(1, 1, 1, 1).data ?? []);
  }, picture);
  expect(color).toEqual([255, 255, 255, 255]);
});

test('draws documents and diagrams while they are written', async ({ page: tab }) => {
  await open(tab, 'writing-document');
  await expect(tab.getByRole('heading', { name: 'What we do not know' })).toBeInViewport({
    timeout: 15_000,
  });
  await open(tab, 'writing-diagram');
  await expect(tab.getByRole('img', { name: 'From order to door' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(tab.locator('section iframe')).toHaveCount(0);
});

test('keeps showing an artifact while a call changes it', async ({ page: tab }) => {
  await open(tab, 'changing');
  await expect(tab.getByRole('status').getByText('Updating...')).toBeVisible();
  await expect(artifact(tab).locator('.tile')).toHaveCount(3);
});

interface Kept {
  status: string;
  errors: { message: string; path?: string; line?: number }[];
  failedRequests: { url: string; reason: string }[];
  violations: { directive: string; url: string }[];
  signals: { emptyCanvases: number; textLength: number };
}

/** What LibreChat was told last about an artifact since this was asked for. */
function follow(tab: Page): Kept[] {
  const kept: Kept[] = [];
  tab.on('request', (request) => {
    if (request.url().endsWith('/report')) {
      kept.push(request.postDataJSON());
    }
  });
  return kept;
}
const told = async (tab: Page, name: string): Promise<Kept> => {
  const kept = follow(tab);
  await open(tab, `shelved-${name}`);
  await expect.poll(() => kept.length).toBeGreaterThan(0);
  return kept[0];
};
/** Not the status that says it is loading, which can still be there. */
const problems = (tab: Page): Locator => tab.getByRole('region').locator('p[role="status"]');

test('says what is wrong with a page, and tells LibreChat', async ({ page: tab }) => {
  const kept = follow(tab);
  await open(tab, 'faulty');
  await expect(problems(tab)).toHaveText('1 error, 2 missing files, 1 blocked request');
  const list = tab.getByRole('region').getByRole('listitem');
  await expect(list).toHaveCount(0);
  await tab.getByRole('button', { name: 'Details' }).click();
  await expect(list).toHaveCount(4);
  await expect(list.nth(0)).toContainText('rows.map is not a function');
  await expect(list.nth(0)).toContainText('stock.js:3');
  await expect(list.filter({ hasText: 'photo.png' })).toContainText('not part of the artifact');
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({
    status: 'errors',
    errors: [{ path: 'stock.js', line: 3 }],
    violations: [{ directive: 'connect-src', url: 'https://api.example.com/stock' }],
  });
  /** In the order in which the answers came. */
  expect(new Set(kept[0].failedRequests)).toEqual(
    new Set([
      { url: 'photo.png', reason: 'not_in_artifact' },
      { url: 'stock.json', reason: 'not_in_artifact' },
    ]),
  );
  expect(JSON.stringify(kept[0])).not.toContain('/exhibit/');
});

/**
 * WebKit tells a page without an origin only that a script written into it has failed. It says
 * more about scripts in files of their own, which 'says what is wrong with a page' covers.
 */
const isMute = (name: string): boolean => name === 'webkit';

/** One test for each: every page waits until it is quiet before it reports. */
for (const name of [
  'dashboard',
  'document',
  'diagram',
  'boxes',
  'patient',
  'handled',
  'resizing',
]) {
  test(`finds nothing wrong where nothing is: ${name}`, async ({ page: tab, browserName }) => {
    test.skip(name === 'resizing' && isMute(browserName), 'WebKit does not say what failed');
    expect(await told(tab, name)).toMatchObject({
      status: 'ok',
      errors: [],
      failedRequests: [],
      violations: [],
    });
    await expect(problems(tab)).toHaveCount(0);
  });
}

test('knows an empty page from a drawn one', async ({ page: tab }) => {
  expect(await told(tab, 'blank')).toMatchObject({ status: 'blank' });
  await expect(problems(tab)).toHaveText('This artifact shows nothing');
  const empty = { status: 'blank', signals: { emptyCanvases: 1 } };
  expect(await told(tab, 'backdrop')).toMatchObject(empty);
  expect(await told(tab, 'drawn')).toMatchObject({ status: 'ok', signals: { emptyCanvases: 1 } });
});

test('names the line of a diagram that cannot be drawn', async ({ page: tab }) => {
  const { errors } = await told(tab, 'broken');
  expect(errors).toEqual([
    { message: expect.stringContaining('Parse error'), path: 'flow.mmd', line: expect.any(Number) },
  ]);
});

test('tells each thing once, from every place a script can fail', async ({
  page: tab,
  browserName,
}) => {
  const uncaught = isMute(browserName) ? 'Script error.' : 'missing';
  const { errors } = await told(tab, 'loop');
  const messages = errors.map(({ message }) => message);
  expect(messages.filter((message) => message.includes(uncaught))).toHaveLength(1);
  expect(messages).toContain('Failed {"code":5} TypeError: bad');
  expect(messages).toContain('Error: late');
  expect(messages).toHaveLength(3);
});

test('tells again what goes wrong later, but only then', async ({ page: tab }) => {
  test.setTimeout(45_000);
  const kept = follow(tab);
  await open(tab, 'shelved-later');
  await expect(problems(tab)).toHaveText('1 error', { timeout: 15_000 });
  expect(kept.map(({ status }) => status)).toEqual(['ok', 'errors']);
  kept.length = 0;
  await open(tab, 'versions');
  await tab.waitForTimeout(12_000);
  expect(kept).toHaveLength(1);
});

test('cuts what a page makes up and shows it as text', async ({ page: tab }) => {
  const kept = follow(tab);
  await open(tab, 'shelved-forged');
  await expect(problems(tab)).toHaveText('1 error, 20 missing files');
  await tab.getByRole('button', { name: 'Details' }).click();
  const first = tab.getByRole('region').getByRole('listitem').first();
  await expect(first).toContainText('<img src=x onerror=alert(1)> **b** aaa');
  await expect(first.locator('img, b, strong')).toHaveCount(0);
  expect(kept[0].status).toBe('errors');
  expect(kept[0].errors[0].message).toHaveLength(500);
  expect(Object.keys(kept[0].errors[0])).toEqual(['message']);
  expect(kept[0]).not.toHaveProperty('user');
  await open(tab, 'shelved-garbled');
  await expect(artifact(tab).getByText('text')).toBeVisible();
  await tab.waitForTimeout(3_000);
  expect(kept).toHaveLength(1);
});

test('tells about the page it opened, not one that a link leads to', async ({ page: tab }) => {
  const kept = follow(tab);
  await open(tab, 'shelved-leaving');
  await expect.poll(() => kept.length).toBe(1);
  await artifact(tab).getByRole('link').click();
  await expect(artifact(tab).getByText('other page')).toBeVisible();
  await tab.waitForTimeout(3_000);
  expect(kept.map(({ status }) => status)).toEqual(['ok']);
  const { errors } = await told(tab, 'redirect');
  expect(errors[0]).toMatchObject({ path: 'other.js' });
});

test('says so when a page does not answer in time, and again once it has', async ({
  page: tab,
}) => {
  test.setTimeout(45_000);
  const kept = follow(tab);
  await open(tab, 'shelved-slow');
  await expect.poll(() => kept.length, { timeout: 30_000 }).toBe(2);
  expect(kept.map(({ status }) => status)).toEqual(['timeout', 'ok']);
  await expect(problems(tab)).toHaveCount(0);
});
