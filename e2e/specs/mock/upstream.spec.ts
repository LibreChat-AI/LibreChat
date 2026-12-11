import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { watchUpstream } from './upstream';

/** Never resolved: every request to it is answered by a route below, or left hanging by one. */
const SERVICE = 'https://service.invalid';
const HOSTS = /^service\.invalid$/;
/** A host the page calls and the watcher was not asked about, as a telemetry collector is. */
const OTHER = 'https://collector.invalid';

/** Asks for `path` from the page and reports how the page saw it end. */
async function ask(page: Page, path: string, origin = SERVICE): Promise<string> {
  return page.evaluate(async (url) => {
    try {
      return String((await fetch(url, { mode: 'no-cors' })).type);
    } catch {
      return 'failed';
    }
  }, `${origin}${path}`);
}

test.describe('outside service watcher', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/api/config');
  });

  test('reports nothing while every request to the service is answered', async ({ page }) => {
    await page.route(`${SERVICE}/**`, (route) => route.fulfill({ status: 200, body: 'ok' }));
    const misses = watchUpstream(page, HOSTS);

    await ask(page, '/package.json?token=secret');

    /** A request stays open until its body has arrived, a moment after `fetch` resolves. */
    await expect.poll(() => misses()).toEqual([]);
  });

  test('reports an error status, a network failure and a request left unanswered', async ({
    page,
  }) => {
    await page.route(`${SERVICE}/missing.json*`, (route) => route.fulfill({ status: 403 }));
    await page.route(`${SERVICE}/down`, (route) => route.abort());
    /** Held until the context closes; the watcher has to count it while it is still open. */
    await page.route(`${SERVICE}/slow`, () => undefined);
    const misses = watchUpstream(page, HOSTS);

    await ask(page, '/missing.json?token=secret');
    expect(await ask(page, '/down')).toBe('failed');
    const held = page.waitForRequest(`${SERVICE}/slow`);
    await page.evaluate((url) => {
      void fetch(url, { mode: 'no-cors' }).catch(() => undefined);
    }, `${SERVICE}/slow`);
    await held;

    await expect
      .poll(() => misses())
      .toEqual([
        { url: `${SERVICE}/missing.json`, reason: 'HTTP 403' },
        { url: `${SERVICE}/down`, reason: 'net::ERR_FAILED' },
        { url: `${SERVICE}/slow`, reason: 'no response' },
      ]);
  });

  test('forgets a failure once the same request is answered', async ({ page }) => {
    let attempts = 0;
    await page.route(`${SERVICE}/package.json`, (route) => {
      attempts += 1;
      return route.fulfill(attempts === 1 ? { status: 503 } : { status: 200, body: 'ok' });
    });
    const misses = watchUpstream(page, HOSTS);

    await ask(page, '/package.json');
    await expect
      .poll(() => misses())
      .toEqual([{ url: `${SERVICE}/package.json`, reason: 'HTTP 503' }]);
    await ask(page, '/package.json');

    await expect.poll(() => misses()).toEqual([]);
  });

  test('leaves out a cancelled request and failures of hosts it was not asked about', async ({
    page,
  }) => {
    await page.route(`${SERVICE}/cancelled`, (route) => route.abort('aborted'));
    await page.route(`${OTHER}/**`, (route) => route.abort('timedout'));
    await page.route('**/api/unavailable', (route) => route.fulfill({ status: 500 }));
    await page.route(`${SERVICE}/missing.json`, (route) => route.fulfill({ status: 404 }));
    const misses = watchUpstream(page, HOSTS);

    expect(await ask(page, '/cancelled')).toBe('failed');
    expect(await ask(page, '/data', OTHER)).toBe('failed');
    await page.evaluate(() => fetch('/api/unavailable'));
    /** Asked last: once this miss is listed, the failures before it have all been reported. */
    await ask(page, '/missing.json');

    await expect
      .poll(() => misses())
      .toEqual([{ url: `${SERVICE}/missing.json`, reason: 'HTTP 404' }]);
  });
});
