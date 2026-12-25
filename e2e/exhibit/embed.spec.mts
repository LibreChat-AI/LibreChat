import { test, expect } from '@playwright/test';
import type { FrameLocator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import { startExhibitServer } from './server.mts';
import { boards, TARGETS } from './board.mts';

/** The page around an artifact is the one that would gain from it, and each browser has to stop it. */
const REAL = { tag: '@chrome' };
/** One host for all artifacts, and one for each. */
const HOSTS = { 'one host': 4288, 'own hosts': 4289 };
const servers: Record<string, ExhibitServer> = {};

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(180_000);
  for (const [name, port] of Object.entries(HOSTS)) {
    servers[name] = await startExhibitServer({
      port,
      versions: boards,
      hasOwnHosts: name === 'own hosts',
    });
    servers[name].setAccess('secret', false);
  }
});

test.afterAll(async () => {
  await Promise.all(Object.values(servers).map((server) => server.close()));
});

const heardBy = (tab: Page): Promise<string[]> => tab.evaluate(() => Reflect.get(window, 'heard'));
const place = (tab: Page, name: string): FrameLocator =>
  tab.frameLocator('iframe').frameLocator('iframe').frameLocator(`iframe[src$="${name}"]`);
const waitFor = (tab: Page, text: string): Promise<void> =>
  expect.poll(() => heardBy(tab), { timeout: 15_000 }).toContain(text);

for (const name of Object.keys(HOSTS)) {
  test.describe(name, () => {
    const open = (tab: Page, id: string) => tab.goto(`${servers[name].url}/board?case=${id}`);

    test(
      'shows an artifact with data of its own, which reaches nothing around it',
      REAL,
      async ({ page }) => {
        await open(page, 'board');
        const inner = place(page, 'sales').frameLocator('iframe');
        await expect(inner.locator('output')).toHaveText('rows of Sales');
        await waitFor(page, 'sales shown');
        expect(await heardBy(page)).toEqual(['sales shown']);
        expect(await page.evaluate(() => Reflect.get(window, 'asked'))).toEqual(['Sales']);
      },
    );

    test('has the same for every one that is not available', REAL, async ({ page }) => {
      await open(page, 'board');
      const secret = place(page, 'secret');
      await expect(secret.getByText('Not available')).toBeVisible();
      await expect(secret.locator('iframe')).toBeHidden();
      await expect(secret.locator('iframe')).toHaveCount(1);
      await expect(place(page, 'sales').locator('iframe')).toHaveCount(1);
    });

    test('lets the page around it read nothing of it', REAL, async ({ page }) => {
      await open(page, 'reader');
      await waitFor(page, 'done');
      expect((await heardBy(page)).sort()).toEqual(['done', 'sales shown']);
    });

    test('gives nothing to a page that is put in its place', REAL, async ({ page }) => {
      await open(page, 'swapper');
      await waitFor(page, 'done');
      const heard = await heardBy(page);
      expect(heard).toContain('swapped');
      /** What was meant for the page before may still arrive. It says nothing and brings no port. */
      const isGreeting = (text: string) =>
        /^caught \{"method":"exhibit\/(?:hello|ready)"\} 0$/.test(text);
      const caught = heard.filter((text) => text.startsWith('caught'));
      expect(caught.filter((text) => !isGreeting(text))).toEqual([]);
    });

    for (const target of Object.keys(TARGETS)) {
      test(`cannot be led to ${target}`, REAL, async ({ page }) => {
        const id = `lead-${target.replaceAll(' ', '-')}`;
        await open(page, id);
        await waitFor(page, 'done');
        const heard = await heardBy(page);
        /** It is the page of the place that stops it: the browser lets a page above it try. */
        expect(heard).toContain('led');
        expect(heard).not.toContain('taken');
      });
    }

    test(
      'loads nothing from the host of another but what the place shows',
      REAL,
      async ({ page }) => {
        const requests: string[] = [];
        page.on('request', (request) => requests.push(request.url()));
        await open(page, 'board');
        await expect(place(page, 'sales').frameLocator('iframe').locator('output')).toHaveText(
          'rows of Sales',
        );
        const asked = requests.filter((url) => url.includes('/embed/'));
        expect(asked).toHaveLength(2);
        const [outer] = asked.map((url) => new URL(url).host);
        const others = requests.filter(
          (url) => new URL(url).host !== outer && url.includes('/exhibit/'),
        );
        const own = name === 'own hosts' ? ['index.html', 'app.js'] : [];
        /** A script can be asked for twice, before and after our script changes its tag. */
        const files = new Set(others.flatMap((url) => url.split('/files/').slice(1)));
        expect([...files]).toEqual(own);
      },
    );
  });
}

test('the page that is used to lead a frame away tells when it is shown', async ({ page }) => {
  await page.goto(`${servers['one host'].url}/board?case=other`);
  await waitFor(page, 'taken');
});
