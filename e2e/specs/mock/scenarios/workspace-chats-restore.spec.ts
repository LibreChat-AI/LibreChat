import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { clearUserConversations, deleteConversations, seedConversations } from '../db';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

/**
 * Opening a chat from the Chats page and coming back reopens the list where the reader left it,
 * not at the top. The page unmounts when a chat opens, so the place is kept outside it and put
 * back when the same listing mounts again.
 */
test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

const userEmail = getE2EUser().email;
const COUNT = 300;
const title = (index: number) => `Restore ${String(index).padStart(3, '0')}`;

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

const chatsList = (page: Page) => page.getByRole('list', { name: 'Chats', exact: true });

async function openChats(page: Page): Promise<Locator> {
  await page.goto('/workspace/conversations', { timeout: 15000 });
  await expect(page.locator('[data-workspace="conversations"]')).toBeVisible({ timeout: 30000 });
  const list = chatsList(page);
  await expect(list.getByTestId('convo-item').first()).toBeVisible({ timeout: 30000 });
  return list;
}

const scroller = (list: Locator) => list.locator('xpath=..');

/** Scrolls the list `share` of the way down what can scroll. */
const scrollTo = (list: Locator, share: number) =>
  scroller(list).evaluate((node, fraction) => {
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * fraction);
  }, share);

const scrollTop = (list: Locator) => scroller(list).evaluate((node) => node.scrollTop);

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

test.describe('workspace chats list place', () => {
  test('returning to the Chats page reopens the list where the reader left it @scenario:chats-list-reopens-where-it-was-left', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });
    const ids = await seed();
    try {
      let list = await openChats(page);
      await loadAll(page, list);
      const last = Math.max(...(await mounted(page)));
      await scrollTo(list, 0.5);
      await expect.poll(async () => Math.max(...(await mounted(page)))).toBeLessThan(last * 0.8);

      const left = await scrollTop(list);
      expect(left).toBeGreaterThan(1000);
      const tiles = list.getByTestId('convo-item');
      const tile = tiles.nth(Math.floor((await tiles.count()) / 2));
      const opened =
        (await tile
          .getByText(/^Restore \d{3}$/)
          .first()
          .textContent()) ?? '';
      const before = await tile.boundingBox();
      expect(before).not.toBeNull();
      await tile.click();
      await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}/);

      await page.goBack();
      list = chatsList(page);
      await expect(page.locator('[data-workspace="conversations"]')).toBeVisible({
        timeout: 30000,
      });
      const again = list.getByTestId('convo-item').filter({ hasText: opened });
      await expect(again).toBeVisible({ timeout: 30000 });

      /* The same chat is back where it was on screen, not just somewhere near the same offset. */
      const top = before?.y ?? 0;
      await expect
        .poll(async () => Math.abs(((await again.boundingBox())?.y ?? Infinity) - top))
        .toBeLessThan(4);
      await expect.poll(async () => Math.abs((await scrollTop(list)) - left)).toBeLessThan(4);
    } finally {
      await deleteConversations(ids);
    }
  });
});
