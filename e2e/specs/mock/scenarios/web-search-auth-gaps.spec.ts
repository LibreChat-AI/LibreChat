import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  requestJson,
  selectMockEndpoint,
} from '../helpers';

/**
 * A user who saves only their own Firecrawl URL in the web search dialog, the key field marked
 * optional, gets web search. The server-side rules beneath it (the log line that names each
 * authentication gap, keyless Firecrawl at a URL of its own, keys that never reach a URL they were
 * not set for) are asserted by `packages/api/src/web/web.spec.ts`,
 * `packages/api/src/web/web.integration.spec.ts` and
 * `api/server/controllers/__tests__/tools.webSearchGaps.spec.js`.
 */

type WebSearchAuth = { authenticated: boolean; scraperProvider?: string };

const WEB_SEARCH_AUTH_PATH = '/api/agents/tools/web_search/auth';

async function uninstallWebSearch(page: Page, token: string): Promise<void> {
  await requestJson(page, {
    path: '/api/user/plugins',
    method: 'POST',
    token,
    body: { pluginKey: 'web_search', action: 'uninstall', auth: {} },
  });
}

test.describe('Firecrawl without a key in the web search dialog', () => {
  test('a user who saves only their own Firecrawl URL, the key field marked optional, gets web search @scenario:keyless-firecrawl-user-url-in-dialog', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    const token = await getAccessToken(page);
    /** Clears keys a run that stopped before its cleanup may have left behind. */
    await uninstallWebSearch(page, token);
    await page.goto(NEW_CHAT_PATH, { timeout: 10_000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    try {
      const unconfigured = await requestJson<WebSearchAuth>(page, {
        path: WEB_SEARCH_AUTH_PATH,
        token,
      });
      expect(unconfigured.authenticated).toBe(false);

      await page.getByRole('button', { name: 'Attach and tools' }).click();
      const palette = page.getByRole('dialog', { name: 'Attach and tools' });
      await palette.getByRole('button', { name: 'Web Search', exact: true }).click();

      const firecrawlUrl = page.getByPlaceholder('Firecrawl API URL (optional)');
      await expect(firecrawlUrl).toBeVisible();
      const dialog = page.getByRole('dialog').filter({ has: firecrawlUrl });
      await expect(
        dialog.getByPlaceholder('Enter API Key (optional for a self-hosted URL)'),
      ).toBeVisible();

      /** Keenable searches without a key, and the harness already reranks with none. */
      await dialog.getByRole('button', { name: 'Serper API', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Keenable API', exact: true }).click();
      /** A documentation address the SSRF check accepts without DNS; the badge check never calls it. */
      await firecrawlUrl.fill('https://203.0.113.10');

      const saved = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/user/plugins') && response.request().method() === 'POST',
      );
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await saved).ok()).toBe(true);

      const configured = await requestJson<WebSearchAuth>(page, {
        path: WEB_SEARCH_AUTH_PATH,
        token,
      });
      expect(configured).toMatchObject({ authenticated: true, scraperProvider: 'firecrawl' });
    } finally {
      await uninstallWebSearch(page, token);
    }
  });
});
