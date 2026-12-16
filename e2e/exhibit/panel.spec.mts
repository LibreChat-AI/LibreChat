import { test, expect } from '@playwright/test';
import type { FrameLocator, Locator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Fixture } from './versions.mts';
import { startExhibitServer } from './server.mts';
import { fixtures } from './versions.mts';

const LINK = 'https://example.com/a?secret=1';

const page = (body: string): Fixture => ({
  title: 'Test page',
  kind: 'html',
  entry: 'index.html',
  files: { 'index.html': `<!doctype html><html><body>${body}</body></html>` },
});

let server: ExhibitServer;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(120_000);
  server = await startExhibitServer({
    port: 4284,
    panel: true,
    versions: {
      ...fixtures,
      drawing: {
        ...page(''),
        entry: 'drawing.svg',
        files: {
          'drawing.svg':
            '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">drawing</text></svg>',
        },
      },
      picture: page('<p>text</p><img src="late.png">'),
      links: page(`<a href="${LINK}">out</a>`),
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

  release();
  await expect(tab.getByText('Loading artifact')).toHaveCount(0);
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

test('asks before it opens a link', async ({ page: tab }) => {
  await tab.context().route(`${LINK}*`, (route) => route.fulfill({ body: 'elsewhere' }));
  await open(tab, 'links');
  await artifact(tab).locator('a').click();
  await expect(dialog(tab).getByText(LINK)).toBeFocused();
  expect(tab.context().pages()).toHaveLength(1);

  await tab.keyboard.press('Escape');
  await expect(dialog(tab)).toHaveCount(0);
  await expect(tab.locator('section')).toHaveCount(1);

  await tab.waitForTimeout(1_100);
  await artifact(tab).locator('a').click();
  const opened = tab.context().waitForEvent('page');
  await dialog(tab).getByRole('link', { name: 'Open link' }).click();
  const other = await opened;
  await other.waitForURL(LINK);
  expect(await other.evaluate(() => window.opener)).toBeNull();
  await expect(dialog(tab)).toHaveCount(0);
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
