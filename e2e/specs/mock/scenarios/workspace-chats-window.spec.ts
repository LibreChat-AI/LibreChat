import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { clearUserConversations, deleteConversations, seedConversations } from '../db';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

/**
 * The Chats page lists conversations in a virtual grid that mounts the rows near the viewport,
 * plus the row holding focus and the rows beside it, so Tab and focus survive a scroll. A grid
 * scrolled far from its top has no reason to keep the first row, and a row left mounted there
 * stays in the DOM and the tab order the whole way down.
 */
test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

const userEmail = getE2EUser().email;
const COUNT = 300;
const title = (index: number) => `Window ${String(index).padStart(3, '0')}`;

/** Newest first, a minute apart, so the list order is the seeded order. */
async function seed(): Promise<string[]> {
  const now = Date.now();
  const convos = Array.from({ length: COUNT }, (_, index) => ({
    conversationId: randomUUID(),
    title: title(index),
    updatedAt: new Date(now - index * 60_000),
  }));
  await clearUserConversations(userEmail);
  await seedConversations(userEmail, convos);
  return convos.map((convo) => convo.conversationId);
}

async function openChats(page: Page): Promise<Locator> {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.goto('/workspace/conversations', { timeout: 15000 });
  await expect(page.locator('[data-workspace="conversations"]')).toBeVisible({ timeout: 30000 });
  const list = page.getByRole('list', { name: 'Chats', exact: true });
  await expect(list.getByTestId('convo-item').first()).toBeVisible({ timeout: 30000 });
  return list;
}

/** The list's scroller is its parent: scrolls it `share` of the way down what can scroll. */
const scrollTo = (list: Locator, share: number) =>
  list.locator('xpath=..').evaluate((node, fraction) => {
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * fraction);
  }, share);

/** Pages arrive as the end of the list comes into reach, so scroll to the bottom until the last
 *  seeded chat is there. */
async function loadAll(page: Page, list: Locator) {
  await expect(async () => {
    await scrollTo(list, 1);
    await expect(page.getByText(title(COUNT - 1), { exact: true }).first()).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 60_000 });
}

const mounted = (page: Page) =>
  page
    .locator('[data-row]')
    .evaluateAll((rows) => rows.map((row) => Number((row as HTMLElement).dataset.row)));

/** The rows mounted below the first, whose presence the scenarios assert on their own. */
const below = async (page: Page) => (await mounted(page)).filter((row) => row > 0);

test.describe('workspace chats list window', () => {
  test('a list scrolled far from its top mounts no row from the top @scenario:chats-list-scrolled-down-mounts-no-top-row', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const ids = await seed();
    try {
      const list = await openChats(page);
      expect(await mounted(page)).toContain(0);

      await loadAll(page, list);
      const last = Math.max(...(await mounted(page)));
      await scrollTo(list, 0.4);
      await expect.poll(async () => Math.max(...(await below(page)))).toBeLessThan(last * 0.7);

      expect(Math.min(...(await below(page)))).toBeGreaterThan(last * 0.2);
      await expect(list.locator('[data-row="0"]')).toHaveCount(0);
    } finally {
      await deleteConversations(ids);
    }
  });

  test('the row holding focus and its neighbours stay mounted through a scroll, and go with the focus @scenario:chats-list-keeps-the-focused-row-mounted', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const ids = await seed();
    try {
      const list = await openChats(page);
      await loadAll(page, list);
      const last = Math.max(...(await mounted(page)));
      await scrollTo(list, 0.4);
      await expect.poll(async () => Math.max(...(await below(page)))).toBeLessThan(last * 0.7);

      const tiles = list.getByTestId('convo-item');
      const tile = tiles.nth(Math.floor((await tiles.count()) / 2));
      const focused = Number(
        await tile.locator('xpath=ancestor::*[@data-row][1]').getAttribute('data-row'),
      );
      /* The window moves, so the tile is found again by its label rather than its position. */
      const label =
        (await tile.locator('[data-conversation-link]').getAttribute('aria-label')) ?? '';
      const link = list.locator(`[data-conversation-link][aria-label="${label}"]`);
      await link.focus();
      await expect(link).toBeFocused();

      await scrollTo(list, 0.1);
      await expect.poll(async () => Math.min(...(await below(page)))).toBeLessThan(last * 0.3);

      expect(await mounted(page)).toEqual(
        expect.arrayContaining([focused - 1, focused, focused + 1]),
      );
      expect(await mounted(page)).not.toContain(0);
      await expect(link).toBeFocused();

      await link.blur();
      await expect.poll(() => mounted(page)).not.toContain(focused);
      expect(await mounted(page)).not.toContain(0);
    } finally {
      await deleteConversations(ids);
    }
  });
});
