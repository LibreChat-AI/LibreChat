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

test('the edge fades of a panel cover only its padding at rest, and it never scrolls sideways @scenario:scroll-edge-fades', async ({
  page,
}) => {
  await longMemories(page);
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  await openPanel(page, 'memories', 'Memories');
  const first = page.getByText('note_0', { exact: true });
  const last = page.getByText('note_29', { exact: true });
  await expect(first).toBeVisible({ timeout: 10_000 });

  const scroller = page
    .locator('[aria-busy="false"].overflow-y-auto')
    .filter({ visible: true })
    .first();
  const fades = scroller.locator('xpath=..').locator(':scope > [aria-hidden="true"]');
  const box = async (locator: typeof first) => (await locator.boundingBox())!;

  /** At rest the first row starts below the top fade, so nothing reads as faded. */
  const top = await box(fades.nth(0));
  expect((await box(first)).y).toBeGreaterThanOrEqual(top.y + top.height);

  /** Scrolled to the end, the last row ends above the bottom fade. */
  await scroller.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  const bottom = await box(fades.nth(1));
  const end = await box(last);
  expect(end.y + end.height).toBeLessThanOrEqual(bottom.y);

  /** A sideways trackpad scroll leaves the column where it is. */
  await page.mouse.move(top.x + top.width / 2, top.y + 120);
  await page.mouse.wheel(200, 0);
  await expect.poll(() => scroller.evaluate((node) => node.scrollLeft)).toBe(0);
});
