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
  await expect(first).toBeVisible({ timeout: 10_000 });

  /** The panel's own scroller, the nearest one around its rows. Held as an element, since the
   *  list is virtualized and the row it was found from leaves the DOM once scrolled. */
  const scroller = await first.evaluateHandle(
    (node) => node.closest('.overflow-y-auto') as HTMLElement,
  );
  /** The fades are the scroller's decorative siblings: top, then bottom. */
  const fade = (index: number) =>
    scroller.evaluate((node, at) => {
      const fades = [...node.parentElement!.children].filter(
        (child) => child !== node && child.getAttribute('aria-hidden') === 'true',
      );
      const rect = fades[at].getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width };
    }, index);
  /** Where the rows start and end on screen: each row is its card, padding and background
   *  included, not only its label. */
  const rows = () =>
    scroller.evaluate((node) => {
      const cards = [...node.querySelectorAll('.rounded-lg')].map((card) =>
        card.getBoundingClientRect(),
      );
      return {
        top: Math.min(...cards.map((rect) => rect.top)),
        bottom: Math.max(...cards.map((rect) => rect.bottom)),
      };
    });

  /** At rest the first row starts below the top fade, so nothing reads as faded. */
  const top = await fade(0);
  expect((await rows()).top).toBeGreaterThanOrEqual(top.bottom);

  /** Scrolled to the end, the last row ends above the bottom fade. The list is virtualized, so
   *  its height settles as rows are measured on the way down. */
  await expect(async () => {
    await scroller.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
    expect(
      await scroller.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight),
    ).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 10_000 });
  expect((await rows()).bottom).toBeLessThanOrEqual((await fade(1)).top);

  /** A sideways trackpad scroll leaves the column where it is. */
  await page.mouse.move(top.left + top.width / 2, top.bottom + 120);
  await page.mouse.wheel(200, 0);
  await expect.poll(() => scroller.evaluate((node) => node.scrollLeft)).toBe(0);
});
