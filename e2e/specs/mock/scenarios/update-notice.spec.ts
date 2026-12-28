import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { closeContext, expect, test } from '../fixtures';

/** The point is a page a worker controls: an update must not be answered from its cache. */
test.use({ serviceWorkers: 'allow', viewport: { width: 1280, height: 800 } });

const HEADER = 'x-app-revision';
const NEW_FILES = 'ffffffffffff';
const SETTINGS = { code: 'eeeeeeeeeeee', value: 'dddddddddddd' };
const ENTRY = /index\.([\w-]+)\.js/g;
const NEW_ENTRY = /index\.next-([\w-]+)\.js/g;
const MINUTE = 60_000;
const DRAFT = 'Keep my unsent text';
const LOST = 'Your unsent message will be lost. Copy it first.';
/** The app takes seconds longer to open under the fake clock than under the real one. */
const OPENING = { timeout: 30_000 };

interface Front {
  origin: string;
  /** Which build the front answers with; `both` takes turns, as during a rollout. */
  build: 'old' | 'new' | 'both';
  /** `code` names other settings and sends the same; `value` sends other settings too. */
  settings: 'old' | 'code' | 'value';
  /** Paths asked for since the test cleared it. */
  asked: string[];
  close: () => Promise<void>;
}

/**
 * Stands in front of the test server and plays a second build of it: the same app with an entry
 * file, a worker and codes of its own. The old build does not know the new entry, and the new one
 * no longer has the old, as after a real deploy.
 */
async function openFront(upstream: string): Promise<Front> {
  const target = new URL(upstream);
  const front: Front = {
    origin: '',
    build: 'old',
    settings: 'old',
    asked: [],
    close: async () => undefined,
  };

  let turn = 0;
  const mark = (value: string) => {
    const [app, settings] = value.split('.');
    turn += 1;
    const files = front.build === 'new' || (front.build === 'both' && turn % 2) ? NEW_FILES : app;
    if (!settings) {
      return files;
    }
    return `${files}.${front.settings === 'old' ? settings : SETTINGS[front.settings]}`;
  };

  const rewrite = (path: string, body: string) => {
    if (path === '/api/config' && front.settings === 'value') {
      const config = JSON.parse(body);
      return JSON.stringify({ ...config, helpAndFaqURL: 'https://example.com/new-help' });
    }
    if (front.build === 'old') {
      return body;
    }
    if (/^\/assets\/index\.[\w-]+\.js$/.test(path)) {
      return `window.__e2eBuild = 'new';\n${body}`;
    }
    return body
      .replace(ENTRY, 'index.next-$1.js')
      .replace(/(<meta name="app-revision" content=")[^"]*/, `$1${NEW_FILES}`);
  };

  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', upstream).pathname;
    front.asked.push(path);
    const isEntry = /^\/assets\/index\..*\.js$/.test(path);
    const isNewEntry = isEntry && path.includes('index.next-');
    if (isEntry && isNewEntry !== (front.build === 'new')) {
      res.writeHead(404).end();
      return;
    }
    const upstreamRequest = http.request(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: (req.url ?? '/').replace(NEW_ENTRY, 'index.$1.js'),
        headers: { ...req.headers, 'accept-encoding': 'identity', 'if-none-match': '' },
      },
      (reply) => {
        const headers: OutgoingHttpHeaders = { ...reply.headers };
        const code = headers[HEADER];
        if (typeof code === 'string') {
          headers[HEADER] = mark(code);
        }
        const isPage = String(headers['content-type']).includes('text/html');
        if (!isPage && !isEntry && path !== '/sw.js' && path !== '/api/config') {
          res.writeHead(reply.statusCode ?? 502, headers);
          reply.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        reply.on('data', (chunk: Buffer) => chunks.push(chunk));
        reply.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const body = reply.statusCode === 200 ? rewrite(path, text) : text;
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          delete headers.etag;
          res.writeHead(reply.statusCode ?? 502, headers);
          res.end(body);
        });
      },
    );
    upstreamRequest.on('error', () => res.destroy());
    req.pipe(upstreamRequest);
  };

  const server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  front.origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  front.close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return front;
}

const line = (page: Page) => page.getByTestId('update-line');
const input = (page: Page) => page.getByRole('textbox', { name: 'Message input' });

/** The fake clock hides that a page load is a reload, by which a tab knows its own draft. */
async function installClock(page: Page) {
  await page.addInitScript(() => {
    const entries = performance.getEntriesByType.bind(performance);
    Object.assign(window, { __e2eEntries: entries });
  });
  await page.clock.install();
  await page.addInitScript(() => {
    performance.getEntriesByType = Reflect.get(window, '__e2eEntries');
  });
}

async function openChat(page: Page, front: Front) {
  await installClock(page);
  await page.goto(`${front.origin}${NEW_CHAT_PATH}`);
  await expect(input(page)).toBeVisible(OPENING);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state))
    .toBe('activated');
  await page.evaluate(() => {
    Object.assign(window, { __e2eTab: true });
  });
}

/** Opens a panel for the first time, which reads from a route that has this person's settings. */
async function openPanel(page: Page, panel: string, path: string) {
  const reply = page.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith(path),
  );
  await page.getByTestId(`nav-panel-${panel}`).click();
  expect((await reply).headers()[HEADER]).toContain('.');
}

/** Asks the server something the way a signed-in tab does while nobody touches it. */
async function hear(page: Page) {
  const health = page.waitForResponse('**/health');
  await page.clock.fastForward(10 * MINUTE);
  await health;
}

/** False once the page has loaded again. */
const isSameTab = (page: Page) => page.evaluate(() => '__e2eTab' in window);
const build = (page: Page) => page.evaluate(() => Reflect.get(window, '__e2eBuild') ?? 'old');

test.describe('update notice', () => {
  let front: Front;

  /** Each test loads the whole app two to four times. */
  test.setTimeout(120_000);

  test.beforeEach(async ({ baseURL }) => {
    front = await openFront(baseURL ?? '');
  });

  test.afterEach(async ({ context }) => {
    await context.close();
    await front.close();
  });

  test('an old tab gets the new build with one click and keeps its draft', async ({ page }) => {
    await openChat(page, front);
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeHidden();
    await input(page).fill(DRAFT);

    front.build = 'new';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toContainText('was updated');
    await expect(line(page)).not.toContainText('lost');
    expect(await isSameTab(page)).toBe(true);
    expect(await build(page)).toBe('old');

    await line(page).getByRole('button', { name: 'Update' }).click();
    await expect.poll(() => build(page)).toBe('new');
    await expect(input(page)).toHaveValue(DRAFT, OPENING);
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeHidden();
  });

  /** The sentence is true: the words are gone after the reload it stands beside. */
  async function expectWarning(page: Page) {
    front.build = 'new';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toContainText('was updated');
    await expect(line(page)).not.toContainText(LOST);
    await input(page).fill(DRAFT);
    await page.clock.runFor(1000);
    await expect(line(page)).toContainText(LOST);
    await line(page).getByRole('button', { name: 'Update' }).click();
    await expect.poll(() => build(page)).toBe('new');
    await expect(input(page)).toHaveValue('', OPENING);
  }

  test('says that the message will be lost to somebody who does not save drafts', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('saveDrafts', 'false'));
    await openChat(page, front);
    await expectWarning(page);
    expect(await page.evaluate(() => localStorage.getItem('saveDrafts'))).toBe('false');
  });

  test('says that the message will be lost in a temporary chat', async ({ page }) => {
    await openChat(page, front);
    await page.getByRole('button', { name: 'Temporary chat', exact: true }).click();
    await expectWarning(page);
  });

  test('while servers with both builds answer, a tab in use stays quiet', async ({ page }) => {
    await openChat(page, front);
    front.build = 'both';
    for (let i = 0; i < 6; i += 1) {
      for (const panel of ['bookmarks', 'conversations']) {
        await page.getByTestId(`nav-panel-${panel}`).click();
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      }
      await page.clock.runFor(MINUTE / 2);
      await expect(line(page)).toBeHidden();
    }
    front.build = 'new';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeVisible();
  });

  test('a rollback takes the notice back, and offers the old build to newer tabs', async ({
    page,
  }) => {
    await openChat(page, front);
    front.build = 'new';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeVisible();
    front.build = 'old';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeHidden();
    expect(await isSameTab(page)).toBe(true);

    front.build = 'new';
    await page.reload();
    await expect.poll(() => build(page)).toBe('new');
    await expect(input(page)).toBeVisible(OPENING);
    front.build = 'old';
    await hear(page);
    await page.clock.runFor(MINUTE);
    await line(page).getByRole('button', { name: 'Update' }).click();
    await expect.poll(() => build(page)).toBe('old');
  });

  test('an update that lands on the old build again does not ask again at once', async ({
    page,
  }) => {
    await openChat(page, front);
    front.build = 'new';
    await hear(page);
    await page.clock.runFor(MINUTE);
    front.build = 'old';
    await line(page).getByRole('button', { name: 'Update' }).click();
    await expect.poll(() => isSameTab(page).catch(() => true)).toBe(false);
    await expect(input(page)).toBeVisible(OPENING);
    front.build = 'new';
    /* The health check of a fresh page comes half a second after it is ready. */
    const health = page.waitForResponse('**/health');
    await page.clock.runFor(1000);
    await health;
    await page.clock.runFor(2 * MINUTE);
    await expect(line(page)).toBeHidden();
    await hear(page);
    await expect(line(page)).toBeVisible();
  });

  test('changed settings show it, a change that means nothing to this person does not', async ({
    page,
  }) => {
    await openChat(page, front);
    await page.clock.runFor(MINUTE);
    front.asked = [];
    front.settings = 'code';
    await openPanel(page, 'skills', '/api/skills');
    await page.clock.runFor(MINUTE);
    await expect.poll(() => front.asked.filter((path) => path === '/api/config')).toHaveLength(1);
    await expect.poll(() => front.asked).toContain('/api/endpoints');
    await page.clock.runFor(3 * MINUTE);
    await expect(line(page)).toBeHidden();

    front.asked = [];
    front.settings = 'value';
    await hear(page);
    await openPanel(page, 'automations', '/api/schedules');
    await page.clock.runFor(MINUTE);
    await expect.poll(() => front.asked.filter((path) => path === '/api/config')).toHaveLength(1);
    await page.clock.runFor(MINUTE);
    await expect(line(page)).toBeVisible();
    expect(front.asked).not.toContain('/api/endpoints');
    expect(await isSameTab(page)).toBe(true);

    await line(page).getByRole('button', { name: 'Later' }).click();
    await expect(line(page)).toBeHidden();
    await page.clock.fastForward(23 * 60 * MINUTE);
    await expect(line(page)).toBeHidden();
  });

  test('a sign-in page somebody returns to asks once and offers the reload', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      serviceWorkers: 'allow',
      storageState: { cookies: [], origins: [] },
    });
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(`${front.origin}/login`);
    await expect(page.getByLabel('Email')).toBeVisible(OPENING);
    front.build = 'new';
    await page.clock.fastForward(30 * MINUTE);
    front.asked = [];
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(1000);
    await expect(page.getByTestId('update-sign-in')).toContainText('was updated');
    expect(front.asked.filter((path) => /^\/(api|health)\b/.test(path))).toEqual(['/health']);
    await page.getByRole('button', { name: 'Reload this page' }).click();
    await expect.poll(() => build(page).catch(() => 'loading')).toBe('new');
    await expect(page.getByLabel('Email')).toBeVisible(OPENING);
    await closeContext(context);
  });
});
