import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';
import { openPanel } from './panels';

test.use({ viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false });

const bookmarkCount = 30;

/** A bookmarks list long enough to scroll in the side panel. */
async function longBookmarks(page: Page) {
  await page.route('**/api/tags', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      json: Array.from({ length: bookmarkCount }, (_, index) => ({
        _id: `fade-fixture-${index}`,
        user: 'fade-fixture-user',
        tag: `note_${index}`,
        description: '',
        count: 0,
        position: index,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      })),
    });
  });
}

test('the edge fades of a panel cover only its padding at rest, and it never scrolls sideways @scenario:scroll-edge-fades', async ({
  page,
}) => {
  await longBookmarks(page);
  await page.goto(NEW_CHAT_PATH, { timeout: 15_000 });
  await openPanel(page, 'bookmarks', 'Bookmarks');
  const first = page.getByText('note_0', { exact: true });
  await expect(first).toBeVisible({ timeout: 10_000 });

  /** The panel's own scroller, the nearest one around its rows. Held as an element, since the
   *  list is virtualized and the row it was found from leaves the DOM once scrolled. */
  const scroller = await first.evaluateHandle(
    (node) => node.closest('.overflow-y-auto') as HTMLElement,
  );
  const edge = (side: 'top' | 'bottom') =>
    scroller.evaluate(
      (node, { side, bookmarkCount }) => {
        if (side === 'bottom') node.scrollTo({ top: node.scrollHeight });
        const fades = [...node.parentElement!.children].filter(
          (child) => child !== node && child.getAttribute('aria-hidden') === 'true',
        );
        const fade = fades[side === 'top' ? 0 : 1]?.getBoundingClientRect();
        const position = side === 'top' ? 1 : bookmarkCount;
        // The listitem is display: contents; measure its card, not the label or overscan rows.
        const card = node
          .querySelector(`[role="listitem"][aria-posinset="${position}"] > *`)
          ?.getBoundingClientRect();
        if (!fade || fade.height === 0 || !card || card.height === 0) return null;
        return {
          clearance: side === 'top' ? card.top - fade.bottom : fade.top - card.bottom,
          remaining:
            side === 'top'
              ? node.scrollTop
              : node.scrollHeight - node.scrollTop - node.clientHeight,
          x: fade.left + fade.width / 2,
          bottom: fade.bottom,
        };
      },
      { side, bookmarkCount },
    );

  /** At rest the first row starts below the top fade, so nothing reads as faded. */
  const top = await edge('top');
  expect(top).not.toBeNull();
  expect(top!.remaining).toBe(0);
  expect(top!.clearance).toBeGreaterThanOrEqual(0);

  /** Scrolling mounts and measures the final virtual rows. Re-check the live scroll extent and
   *  last card together: reaching the bottom of the estimated list is not readiness. */
  await expect(async () => {
    const bottom = await edge('bottom');
    expect(bottom, 'the last bookmark and bottom fade have layout boxes').not.toBeNull();
    expect(bottom!.remaining).toBeLessThanOrEqual(1);
    expect(bottom!.clearance).toBeGreaterThanOrEqual(0);
  }).toPass({ timeout: 10_000 });

  /** A sideways trackpad scroll leaves the column where it is. */
  await page.mouse.move(top!.x, top!.bottom + 120);
  await page.mouse.wheel(200, 0);
  await expect.poll(() => scroller.evaluate((node) => node.scrollLeft)).toBe(0);
});

test('a workspace list starts at the page bar and its first card begins just below the top fade @scenario:workspace-list-starts-at-the-bar', async ({
  page,
}) => {
  await longBookmarks(page);
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.goto('/workspace/bookmarks', { timeout: 15_000 });
  const first = page.getByText('note_0', { exact: true });
  await expect(first).toBeVisible({ timeout: 10_000 });

  const geometry = await first.evaluate((node) => {
    const scroller = node.closest('.overflow-y-auto') as HTMLElement;
    const fade = [...scroller.parentElement!.children].find(
      (child) => child !== scroller && child.getAttribute('aria-hidden') === 'true',
    );
    // The listitem is display: contents; measure its card.
    const card = node.closest('[role="listitem"]')?.firstElementChild;
    return {
      bar: document.querySelector('[data-workspace-bar]')!.getBoundingClientRect().bottom,
      scroller: scroller.getBoundingClientRect().top,
      fade: fade!.getBoundingClientRect().bottom,
      card: card!.getBoundingClientRect().top,
    };
  });

  /** The page column adds no room above a list, so its inset is the only space under the bar. */
  expect(geometry.scroller - geometry.bar).toBeLessThanOrEqual(1);
  /** At rest the first card starts below the top fade, by the few pixels the inset keeps beyond it. */
  expect(geometry.card - geometry.fade).toBeGreaterThanOrEqual(0);
  expect(geometry.card - geometry.fade).toBeLessThanOrEqual(8);
});
