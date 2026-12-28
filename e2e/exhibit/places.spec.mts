import { get } from 'node:http';
import { test, expect } from '@playwright/test';
import type { Frame, FrameLocator, Locator, Page, Request } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Listener } from './leaks.mts';
import { carrierFixtures, placeFixtures } from './places.mts';
import { startExhibitServer } from './server.mts';
import { listen, ROUTES } from './leaks.mts';
import { reload } from './reload.mts';

const REAL = { tag: '@chrome' };
/** What a person has allowed is kept for each artifact, so each test has artifacts of its own. */
const COPIES = 6;
let server: ExhibitServer;
let listener: Listener;
let count = 0;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(180_000);
  listener = await listen();
  const fixtures = { ...placeFixtures, ...carrierFixtures(listener) };
  const copies = Object.entries(fixtures).flatMap(([name, fixture]) =>
    Array.from({ length: COPIES }, (_, i) => [
      `${name}-${i}`,
      {
        ...fixture,
        embeds: fixture.embeds?.map((embed) => ({
          ...embed,
          artifactId: `${embed.artifactId}-${i}`,
        })),
      },
    ]),
  );
  server = await startExhibitServer({
    port: 4287,
    panel: true,
    versions: Object.fromEntries(copies),
  });
  for (let i = 0; i < COPIES; i++) {
    server.setAccess(`shelved-secret-${i}`, false);
  }
});
test.afterAll(async () => {
  await Promise.all([server?.close(), listener?.close()]);
});

/** Counts what LibreChat asks the server for the places of the page. */
async function open(tab: Page, name: string, theme = 'light'): Promise<string[]> {
  const asked: string[] = [];
  tab.on('request', (request) => {
    if (request.url().endsWith('/api/artifacts/embeds')) {
      asked.push(String(request.postDataJSON().ticket));
    }
  });
  const id = `shelved-${name}-${count++ % COPIES}`;
  await tab.goto(`${server.url}/panel/?state=${id}&theme=${theme}`);
  return asked;
}
/** For a page that hangs: which place it is at, and what its frames and requests are waiting for. */
function watch(tab: Page): () => Promise<string> {
  const waiting = new Set<Request>();
  tab.on('request', (request) => waiting.add(request));
  tab.on('requestfinished', (request) => waiting.delete(request));
  tab.on('requestfailed', (request) => waiting.delete(request));
  const read = (frame: Frame) =>
    Promise.race([
      frame
        .evaluate(() => `${document.readyState}, place ${document.body?.dataset.made ?? '-'}`)
        .catch(String),
      new Promise<string>((resolve) => setTimeout(resolve, 2_000, 'no answer')),
    ]);
  return async () => {
    const frames = await Promise.all(
      tab.frames().map(async (frame) => `${frame.url()}: ${await read(frame)}`),
    );
    const requests = [...waiting].map((request) => `waiting for ${request.url()}`);
    return [...frames, ...requests].join('\n');
  };
}
const page = (tab: Page): FrameLocator => tab.frameLocator('section iframe').frameLocator('iframe');
const place = (tab: Page, name: string): FrameLocator =>
  page(tab).locator(`librechat-artifact[name=${name}]`).last().frameLocator('iframe');
const artifact = (tab: Page, name: string): FrameLocator => place(tab, name).frameLocator('iframe');
const bar = (tab: Page): Locator => tab.locator('section p[role=status]');
const dialog = (tab: Page): Locator =>
  tab.getByRole('dialog', { name: 'Let this page read data for you?' });

test('shows artifacts inside a page, by what the person may open', REAL, async ({ page: tab }) => {
  const asked = await open(tab, 'wall');
  await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
  await expect(place(tab, 'secret').getByRole('status')).toHaveText(
    'This artifact is not available to you',
  );
  await expect(place(tab, 'secret').getByRole('button')).toHaveCount(0);
  /** A live one is shown still here, and nobody is asked about it. */
  await expect(artifact(tab, 'orders').locator('#orders')).toHaveText('off');
  await expect(bar(tab)).toHaveCount(0);
  await expect(tab.getByRole('dialog')).toHaveCount(0);
  expect(asked).toHaveLength(3);
});

test('hands on the theme, also when it changes', async ({ page: tab }) => {
  await open(tab, 'wall', 'dark');
  await expect(artifact(tab, 'note').locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(place(tab, 'secret').locator('html')).toHaveAttribute('data-theme', 'dark');
  await tab.getByRole('button', { name: 'Light', exact: true }).click();
  await expect(artifact(tab, 'note').locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(place(tab, 'secret').locator('html')).toHaveAttribute('data-theme', 'light');
});

test('asks before it opens a link of an artifact inside', async ({ page: tab }) => {
  await open(tab, 'wall');
  await artifact(tab, 'note').getByRole('link', { name: 'Map' }).click();
  await expect(tab.getByRole('dialog')).toContainText('https://example.com/');
});

test('ends after one level, with a way to open the artifact by itself', async ({ page: tab }) => {
  const asked = await open(tab, 'outer');
  const line = artifact(tab, 'wall').getByRole('link', { name: 'This contains another artifact' });
  await expect(line).toHaveCount(3);
  await line.first().click();
  await expect(tab.getByRole('dialog')).toContainText('/a/shelved-wall-');
  expect(asked).toHaveLength(1);
});

test(
  'says so when a place has no answer or a failed one, and can try again',
  REAL,
  async ({ page: tab }) => {
    await open(tab, 'troubled');
    const flaky = place(tab, 'flaky');
    await expect(flaky.getByRole('status')).toContainText('This artifact could not be loaded');
    /** At once, although the page itself would have to wait before it can ask again. */
    await flaky.getByRole('button', { name: 'Retry' }).click();
    await expect(artifact(tab, 'flaky').getByText('Monday to Friday')).toBeVisible();
    await expect(place(tab, 'late').getByRole('button', { name: 'Retry' })).toBeVisible({
      timeout: 12_000,
    });
    /** An answer that comes after all is shown in place of the words. */
    await expect(artifact(tab, 'late').getByText('Monday to Friday')).toBeVisible();
    await expect(place(tab, 'late').getByRole('status')).toHaveCount(0);
  },
);

for (const { what, address, silent } of [
  { what: 'the server', address: '**/api/artifacts/embeds', silent: 1 },
  /** The first is the page itself. */
  { what: 'the artifact', address: '**/files/index.html', silent: 2 },
]) {
  test(`offers to try again when ${what} does not answer`, REAL, async ({ page: tab }) => {
    let loads = 0;
    await tab.route(address, async (route) => {
      loads++;
      if (loads !== silent) {
        await route.continue();
      }
    });
    await open(tab, 'alone');
    const note = place(tab, 'note');
    await expect(note.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 12_000 });
    await expect(note.getByRole('status')).toContainText('This artifact could not be loaded');
    await note.getByRole('button', { name: 'Retry' }).click();
    await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
    await expect(note.getByRole('status')).toHaveCount(0);
  });
}

test('says so when an artifact inside cannot be drawn', async ({ page: tab }) => {
  await open(tab, 'broken');
  await expect(place(tab, 'report').getByRole('status')).toContainText(
    'This artifact could not be loaded',
  );
  await expect(place(tab, 'report').getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
});

test(
  'loads the page again from a place that is first seen after its address has ended',
  REAL,
  async ({ page: tab }) => {
    let loads = 0;
    tab.on('request', (request) => {
      loads += /\/exhibit\/[^/]+\/view$/.test(request.url()) ? 1 : 0;
    });
    /** The page is there by now. For its places the address is as good as ended. */
    const id = `shelved-alone-${count % COPIES}`;
    await tab.route(
      /\/embed\/note$/,
      async (route) => {
        server.setAccess(id, false);
        await route.continue();
      },
      { times: 1 },
    );
    await open(tab, 'alone', 'dark');
    const note = place(tab, 'note');
    await expect(note.getByRole('status')).toContainText('This artifact could not be loaded');
    await expect(note.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(loads).toBe(1);
    server.setAccess(id, true);
    await reload(tab, () => note.getByRole('button', { name: 'Retry' }).click());
    await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
    expect(loads).toBe(2);
  },
);

test('asks once for each place, whatever the page does', REAL, async ({ page: tab }) => {
  /** A hundred pages in one, which takes a slow machine a while. */
  test.slow();
  const state = watch(tab);
  const asked = await open(tab, 'greedy');
  try {
    await expect(page(tab).getByRole('heading', { name: 'done' })).toBeVisible({ timeout: 60_000 });
  } catch (error) {
    throw new Error(`The page has not come to its end:\n${await state()}`, { cause: error });
  }
  /** More than LibreChat has open at once (`MAX_OPEN`), or the page has not asked for enough. */
  const loaded = await page(tab).locator('body').getAttribute('data-loaded');
  expect(Number(loaded)).toBeGreaterThan(60);
  await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
  expect(asked).toHaveLength(2);
  expect(asked.filter((ticket) => ticket.startsWith('made-up'))).toEqual([]);
});

test('tells a page nothing for a ticket that it got from outside', REAL, async ({ page: tab }) => {
  await open(tab, 'wall');
  await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
  const address = await page(tab)
    .locator('librechat-artifact[name=note] iframe')
    .evaluate((frame: HTMLIFrameElement) => frame.src);
  const { host, port, pathname } = new URL(address);
  const loaded = await new Promise<string>((resolve, reject) => {
    const headers = { host, 'sec-fetch-dest': 'iframe' };
    get({ port, headers, path: pathname, host: '127.0.0.1' }, async (response) => {
      resolve((await response.setEncoding('utf8').toArray()).join(''));
    }).once('error', reject);
  });
  const [, ticket] = /data-ticket="([^"]+)"/.exec(loaded) ?? [];
  expect(ticket).toBeTruthy();
  /** A frame of the page itself, with that ticket and a channel of its own. */
  await page(tab)
    .locator('body')
    .evaluate((body, proof) => {
      const params = JSON.stringify({ ticket: proof, name: 'note' });
      const frame = document.createElement('iframe');
      frame.id = 'forged';
      frame.srcdoc = `<script>const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => parent.postMessage({ heard: data }, '*');
        window.navigation?.addEventListener('navigate', ({ destination }) => parent.postMessage({ heard: destination.url }, '*'));
        top.postMessage({ method: 'exhibit/embed', params: ${params} }, '*', [port2]);
        parent.postMessage({ heard: 'asked' }, '*');<${'/script'}>`;
      addEventListener('message', ({ data }) => {
        if (data?.heard) {
          body.dataset.heard = `${body.dataset.heard ?? ''}${JSON.stringify(data.heard)}`;
        }
      });
      addEventListener('securitypolicyviolation', ({ blockedURI }) => {
        body.dataset.heard = `${body.dataset.heard ?? ''}${blockedURI}`;
      });
      body.append(frame);
    }, ticket);
  /** It is led to our page, which shows the artifact there. */
  const forged = page(tab).frameLocator('#forged').frameLocator('iframe');
  await expect(forged.getByText('Monday to Friday')).toBeVisible();
  await expect(page(tab).locator('body')).toHaveAttribute('data-heard', '"asked"');
});

test('lets an artifact inside read nothing around it', REAL, async ({ page: tab }) => {
  await open(tab, 'nosy');
  await expect(artifact(tab, 'curious').locator('output')).toHaveText('itself');
  /** It could not lead the page away either. */
  await expect(page(tab).getByRole('heading', { name: 'Nosy' })).toBeVisible();
  await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
});

test('lets the keyboard through all places and back', async ({ page: tab }) => {
  await open(tab, 'keys');
  const stops = [
    artifact(tab, 'first').getByRole('button', { name: 'One' }),
    place(tab, 'flaky').getByRole('button', { name: 'Retry' }),
    artifact(tab, 'last').getByRole('button', { name: 'Three' }),
  ];
  for (const stop of stops) {
    await expect(stop).toBeVisible();
  }
  const reach = async (stop: Locator, key: string) => {
    const isThere = () =>
      stop.evaluate((element) => element === document.activeElement && document.hasFocus());
    /** A browser may stop at a frame as well. */
    for (let i = 0; i < 8 && !(await isThere()); i++) {
      await tab.keyboard.press(key);
    }
    expect(await isThere()).toBe(true);
  };
  await stops[0].focus();
  await reach(stops[1], 'Tab');
  await reach(stops[2], 'Tab');
  await reach(stops[1], 'Shift+Tab');
  await reach(stops[0], 'Shift+Tab');
});

test('tells the agent about a place that is not declared', async ({ page: tab }) => {
  const told = tab.waitForRequest((request) => request.url().endsWith('/report'));
  await open(tab, 'misspelt');
  expect((await told).postDataJSON().errors[0].message).toContain('"nota" is not declared');
});

test.describe('with live data', REAL, () => {
  test.beforeEach(({ browser, browserName }) => {
    const isAble = browserName === 'chromium' && parseInt(browser.version(), 10) >= 152;
    test.skip(!isAble, 'Live data is not shown in this browser.');
  });

  test('asks for each artifact by itself, one after the other', async ({ page: tab }) => {
    await open(tab, 'live');
    const allow = async (title: string) => {
      await expect(dialog(tab)).toContainText(title);
      await expect(dialog(tab)).toContainText('Shown insideShop today');
      await expect(tab.getByRole('dialog')).toHaveCount(1);
      await dialog(tab).getByRole('button', { name: 'Allow' }).click();
    };
    await expect(dialog(tab)).toBeVisible();
    const isOrders = (await dialog(tab).innerText()).includes('Orders');
    const [first, second] = isOrders ? ['orders', 'stock'] : ['stock', 'orders'];
    const titles: Record<string, string> = { orders: 'Orders', stock: 'Stock' };
    await allow(titles[first]);
    await expect(artifact(tab, first).locator(`#${first}`)).toHaveText(/^\d+$/);
    /** A no to one leaves the other as it is. */
    await expect(dialog(tab)).toContainText(titles[second]);
    await tab.keyboard.press('Escape');
    await expect(artifact(tab, second).locator(`#${second}`)).toHaveText('declined');
    await expect(artifact(tab, first).locator(`#${first}`)).toHaveText(/^\d+$/);

    /** The one line speaks for both, and the list has both. */
    await expect(bar(tab)).toHaveText('This page asks for data that you have not allowed.');
    await tab.getByRole('button', { name: 'Access', exact: true }).click();
    await expect(tab.getByRole('menuitem')).toHaveCount(2);
    await tab.getByRole('menuitem', { name: titles[second] }).click();
    const access = tab.getByRole('dialog', { name: 'What this page may read for you' });
    await access.getByRole('checkbox').check();
    await reload(tab, () => access.getByRole('button', { name: 'Save' }).click());
    await expect(artifact(tab, second).locator(`#${second}`)).toHaveText(/^\d+$/);
    await expect(artifact(tab, first).locator(`#${first}`)).toHaveText(/^\d+$/);
    await expect(bar(tab)).toHaveText(/^Live data, read at /);
    await expect(tab.getByRole('dialog')).toHaveCount(0);
  });

  test('lets nothing out that the page hands to a still one', async ({ page: tab }) => {
    /** Places load when they come near, and all of them have to. */
    await tab.setViewportSize({ width: 1280, height: 4000 });
    listener.take();
    await open(tab, 'hands');
    await expect(page(tab).locator('h1')).toHaveText([...ROUTES].sort().join(' '));
    await tab.waitForTimeout(2_000);
    expect(listener.take()).toEqual([]);
  });

  test('says what cannot be shown there', async ({ page: tab }) => {
    await open(tab, 'live');
    await expect(place(tab, 'scripted').getByRole('status')).toHaveText(
      'This artifact cannot be shown on a page with live data',
    );
    await expect(artifact(tab, 'note').getByText('Monday to Friday')).toBeVisible();
  });
});
