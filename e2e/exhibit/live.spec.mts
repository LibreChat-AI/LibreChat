import { test, expect } from '@playwright/test';
import type { FrameLocator, Locator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import { startExhibitServer } from './server.mts';
import { liveFixtures } from './live.mts';
import { reload } from './reload.mts';

const REAL = { tag: '@chrome' };
let server: ExhibitServer;
/** Consent is kept for each artifact, so each test has one of its own. */
let count = 0;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(120_000);
  const copies = Object.entries(liveFixtures).flatMap(([name, fixture]) =>
    Array.from({ length: 12 }, (_, i) => [`${name}-${i}`, fixture]),
  );
  server = await startExhibitServer({
    port: 4286,
    panel: true,
    versions: Object.fromEntries(copies),
  });
});

test.afterAll(async () => {
  await server?.close();
});

const open = async (tab: Page, name: string, theme = 'light'): Promise<string> => {
  const id = `shelved-${name}-${count++ % 12}`;
  await tab.goto(`${server.url}/panel/?state=${id}&theme=${theme}`);
  return id;
};
const artifact = (tab: Page): FrameLocator =>
  tab.frameLocator('section iframe').frameLocator('iframe');
/**
 * Waits until a click reaches the artifact. For the first frames after LibreChat uncovers it, Chrome
 * still gives a click there to LibreChat, and it is lost.
 */
const uncovered = async (tab: Page): Promise<void> => {
  await expect(tab.locator('section iframe')).not.toHaveAttribute('inert');
  await tab.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );
};
const tile = (tab: Page, name: string): Locator => artifact(tab).locator(`#${name}`);
const dialog = (tab: Page): Locator =>
  tab.getByRole('dialog', { name: 'Let this page read data for you?' });
const bar = (tab: Page): Locator => tab.locator('section p[role=status]');
const button = (tab: Page, name: string): Locator => tab.getByRole('button', { name, exact: true });
const allow = (tab: Page) => dialog(tab).getByRole('button', { name: 'Allow' }).click();
/** The names in each request for data that LibreChat got for this artifact. */
const requests = async (tab: Page, id: string): Promise<string[][]> =>
  (await (await tab.request.get(`${server.url}/api/artifacts/${id}/requests`)).json()).map(
    (names: string[]) => names.sort(),
  );

test.describe('in Chrome', REAL, () => {
  test.beforeEach(({ browser, browserName }) => {
    const isAble = browserName === 'chromium' && parseInt(browser.version(), 10) >= 152;
    test.skip(!isAble, 'Live data is not shown in this browser.');
  });

  test('shows data once it is allowed, and only what is allowed', async ({ page: tab }) => {
    const id = await open(tab, 'live');
    await expect(dialog(tab).getByText('Let this page read data for you?')).toBeFocused();
    await expect(tile(tab, 'sales')).toHaveText('…');
    await expect(dialog(tab).getByRole('button', { name: 'Allow' })).toBeDisabled();
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    await expect(tile(tab, 'tickets')).toHaveText('declined');
    await expect(bar(tab)).toHaveText('This page asks for data that you have not allowed.');
    /** Usually the first two share a request, but not on a slow computer. */
    expect((await requests(tab, id)).flat()).toEqual(['sales', 'tickets', 'sales']);
    await expect(button(tab, 'Access')).toBeFocused();
  });

  test('asks once for a page that is opened ten times, and reads once', async ({ page: tab }) => {
    const id = await open(tab, 'live-allowed');
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    const total = await tile(tab, 'sales').innerText();
    for (let i = 0; i < 10; i++) {
      await button(tab, 'Close artifact').click();
      await expect(tab.locator('section')).toHaveCount(0);
      await button(tab, 'Back').click();
      await expect(tile(tab, 'sales')).toHaveText(total);
    }
    await expect(bar(tab)).toHaveText(/^Live data, read at /);
    expect(await requests(tab, id)).toEqual([['sales'], ['sales']]);
    await expect(dialog(tab)).toHaveCount(0);

    /** With an answer from before, one request is all that an opening needs. */
    await tab.reload();
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    expect(await requests(tab, id)).toHaveLength(3);

    /** The longest value that a version can declare reaches LibreChat, a longer one does not. */
    const isAnswered = (length: number) =>
      tile(tab, 'sales').evaluate(async (_element, size) => {
        const page = Reflect.get(window, 'librechat');
        return (await page.call('sales', { note: 'x'.repeat(size) })).ok;
      }, length);
    expect(await isAnswered(2_048)).toBe(true);
    expect(await isAnswered(2_049)).toBe(false);
  });

  test('has nothing to do for a person who says no', async ({ page: tab }) => {
    const id = await open(tab, 'live');
    await expect(dialog(tab)).toBeVisible();
    await tab.keyboard.press('Escape');
    await expect(tile(tab, 'sales')).toHaveText('declined');
    await artifact(tab).locator('#fresh').click();
    await tab.waitForTimeout(500);
    await expect(dialog(tab)).toHaveCount(0);
    expect((await requests(tab, id)).flat()).toEqual(['sales', 'tickets']);

    /** They can still change their mind. */
    await button(tab, 'Access').click();
    const access = tab.getByRole('dialog', { name: 'What this page may read for you' });
    await access.getByRole('checkbox', { name: /run_report/ }).check();
    await reload(tab, () => access.getByRole('button', { name: 'Save' }).click());
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
  });

  test('takes back what was allowed', async ({ page: tab }) => {
    await open(tab, 'live-allowed');
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    await button(tab, 'Access').click();
    await reload(tab, () => button(tab, 'Take everything back').click());
    await expect(tile(tab, 'sales')).toHaveText('declined');
    await expect(dialog(tab)).toHaveCount(0);
    await tab.reload();
    await expect(dialog(tab)).toBeVisible();
  });

  test('shows a long query whole, with what is hidden in it, on a phone', async ({ page: tab }) => {
    await tab.setViewportSize({ width: 360, height: 640 });
    for (const theme of ['light', 'dark']) {
      await open(tab, 'live-hidden', theme);
      await expect(dialog(tab).getByText('U+202E')).toBeVisible();
      await expect(dialog(tab).getByText('U+200B')).toBeVisible();
      await expect(dialog(tab).getByText('Scroll to see all of it')).toBeVisible();
      await expect(dialog(tab).getByRole('button', { name: 'Allow' })).toBeInViewport({ ratio: 1 });
      const isTooWide = await dialog(tab).evaluate((element) =>
        [element, ...element.querySelectorAll('*')].some(
          (node) =>
            node.clientWidth > 0 &&
            node.scrollWidth > node.clientWidth + 1 &&
            getComputedStyle(node).display !== 'inline' &&
            !node.classList.contains('sr-only'),
        ),
      );
      expect(isTooWide).toBe(false);
    }
  });

  test('does not take the click on another question for a yes', async ({ page: tab }) => {
    await open(tab, 'live-double');
    await uncovered(tab);
    await artifact(tab).getByRole('button').click();
    await expect(dialog(tab)).toBeVisible();
    /** Only now, as a script of the page would: a dialog on top hides the question from `dialog`. */
    await artifact(tab)
      .getByRole('link')
      .evaluate((element: HTMLElement) => element.click());
    const link = tab.getByRole('dialog', { name: 'Open this link?' });
    await expect(link).toBeVisible();
    /** The one below has been there for longer than its button waits. */
    await tab.waitForTimeout(1_200);
    await link.getByRole('button', { name: 'Cancel' }).click();
    const yes = dialog(tab).getByRole('button', { name: 'Allow' });
    await expect(yes).toBeDisabled({ timeout: 900 });
    await expect(yes).toBeEnabled();
  });

  test('says why a link was not opened', async ({ page: tab }) => {
    await open(tab, 'live-allowed');
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    await artifact(tab).getByRole('link').click();
    await expect(tab.getByText('This link was not opened.')).toBeVisible();
    await expect(tab.getByRole('dialog')).toHaveCount(0);
  });

  test('has the way to the company sign-in, which leads back to the page', async ({
    page: tab,
  }) => {
    await tab.route('**/oauth/openid', (route) => route.fulfill({ body: 'the sign-in' }));
    const id = await open(tab, 'live-company');
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText('needs_connection');
    await expect(bar(tab)).toHaveText('Sign in with your company account to see this data.');
    await tab.getByRole('button', { name: 'Sign in' }).click();
    await tab.waitForURL('**/oauth/openid');
    expect(await tab.evaluate(() => sessionStorage.getItem('post_login_redirect_to'))).toBe(
      `/a/${id}?v=1`,
    );
  });

  test('says what is wrong, and keeps the rest', async ({ page: tab }) => {
    await open(tab, 'live-failed');
    await allow(tab);
    await expect(tile(tab, 'sales')).toHaveText(/^\d+$/);
    await expect(bar(tab)).toHaveText('Some data could not be loaded: stock');
    await open(tab, 'live-busy');
    await allow(tab);
    await expect(bar(tab)).toHaveText('Too many requests at the moment. Refresh in a minute.');
    await open(tab, 'live-missing');
    await expect(bar(tab)).toHaveText(
      'This page asks for data from servers that you cannot use here.',
    );
    await expect(tab.getByRole('dialog')).toHaveCount(0);
  });
});

test('reads nothing in a browser that cannot keep it, and says why', async ({
  page: tab,
  browserName,
}) => {
  test.skip(browserName === 'chromium', 'Whether Chromium can is a matter of its version.');
  const id = await open(tab, 'live');
  await expect(tile(tab, 'sales')).toHaveText('off');
  await expect(bar(tab)).toHaveText(/^Live data works in Chrome and Edge for now\./);
  await expect(tab.getByRole('dialog')).toHaveCount(0);
  expect(await requests(tab, id)).toEqual([]);
});
