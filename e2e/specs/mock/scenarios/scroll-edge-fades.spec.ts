import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';
import { openPanel } from './panels';

test.use({ viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false });

/** A memories list long enough to scroll in the side panel. */
async function longMemories(page: Page) {
  await page.route('**/api/roles/*', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const data = (await response.json()) as Record<string, unknown>;
    const permissions = (data.permissions as Record<string, unknown> | undefined) ?? {};
    await route.fulfill({
      response,
      json: {
        ...data,
        permissions: {
          ...permissions,
          MEMORIES: { USE: true, CREATE: true, UPDATE: true, READ: true, OPT_OUT: true },
        },
      },
    });
  });
  await page.route('**/api/memories', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      json: {
        memories: Array.from({ length: 30 }, (_, index) => ({
          _id: `memory-${index}`,
          key: `note_${index}`,
          value: `Remembered detail number ${index}`,
          updated_at: '2026-12-04T00:00:00.000Z',
          tokenCount: 10,
        })),
        totalTokens: 300,
        tokenLimit: 10000,
        usagePercentage: 3,
      },
    });
  });
}

test('a scrolled panel fades the edge it continues past, top as well as bottom @scenario:scroll-edge-fades', async ({
  page,
}) => {
  await longMemories(page);
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  await openPanel(page, 'memories', 'Memories');
  await expect(page.getByText('note_0', { exact: true })).toBeVisible({ timeout: 10_000 });

  const scroller = page
    .locator('[aria-busy="false"].overflow-y-auto')
    .filter({ visible: true })
    .first();
  const fades = scroller.locator('xpath=..').locator(':scope > [aria-hidden="true"]');
  const opacity = (index: number) =>
    fades.nth(index).evaluate((node) => getComputedStyle(node).opacity);

  await expect.poll(() => opacity(0)).toBe('0');
  await expect.poll(() => opacity(1)).toBe('1');

  await scroller.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
  await expect.poll(() => opacity(0)).toBe('1');
  await expect.poll(() => opacity(1)).toBe('0');
});
