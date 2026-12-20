import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  withMongo,
  deleteProjects,
  seedProjects,
  seedConversations,
  deleteConversations,
  clearUserConversations,
} from '../db';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

/**
 * The full-page Chats and Projects sections lead with a visible page name, the section's search
 * and actions, and underline tabs that narrow the one list beneath them.
 */
const userEmail = getE2EUser().email;

async function openPage(page: Page, section: string) {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.goto(`/workspace/${section}`, { timeout: 15000 });
  await expect(page.locator(`[data-workspace="${section}"]`)).toBeVisible({ timeout: 30000 });
}

test.describe('workspace full page tabs', () => {
  test('the Chats tabs narrow the list to pinned and archived chats, and an unpinned chat leaves Pinned @scenario:chats-tabs-narrow-the-list', async ({
    page,
  }) => {
    const now = Date.now();
    const convos = ['Plain chat', 'Pinned chat', 'Archived chat'].map((title, index) => ({
      conversationId: randomUUID(),
      title,
      updatedAt: new Date(now - index * 60_000),
    }));
    const ids = convos.map((convo) => convo.conversationId);
    await clearUserConversations(userEmail);
    await seedConversations(userEmail, convos);
    await withMongo(async (db) => {
      const chats = db.collection('conversations');
      await chats.updateOne({ conversationId: ids[1] }, { $set: { pinned: true } });
      await chats.updateOne({ conversationId: ids[2] }, { $set: { isArchived: true } });
    });
    try {
      await openPage(page, 'conversations');
      await expect(page.getByRole('heading', { level: 1, name: 'Chats' })).toBeVisible();
      const list = page.getByRole('list', { name: 'Chats', exact: true });
      await expect(list.getByText('Plain chat')).toBeVisible({ timeout: 30000 });
      await expect(list.getByText('Pinned chat')).toBeVisible();
      await expect(list.getByText('Archived chat')).toHaveCount(0);

      await page.getByRole('tab', { name: 'Pinned' }).click();
      await expect(page.getByRole('tab', { name: 'Pinned' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(list.getByText('Pinned chat')).toBeVisible();
      await expect(list.getByText('Plain chat')).toHaveCount(0);

      const pinned = list.getByRole('listitem').filter({ hasText: 'Pinned chat' });
      await pinned.hover();
      await pinned.getByRole('button', { name: 'Conversation Menu Options' }).click();
      await page.getByRole('menu').getByRole('menuitem', { name: 'Unpin' }).click();
      await expect(list.getByText('Pinned chat')).toHaveCount(0);

      await page.getByRole('tab', { name: 'Archived' }).click();
      await expect(list.getByText('Archived chat')).toBeVisible();
      await expect(list.getByText('Pinned chat')).toHaveCount(0);

      await page.getByRole('tab', { name: 'All' }).click();
      await expect(list.getByText('Plain chat')).toBeVisible();
      await expect(list.getByText('Pinned chat')).toBeVisible();
      await expect(list.getByText('Archived chat')).toHaveCount(0);
    } finally {
      await deleteConversations(ids);
    }
  });

  test('the Projects page names itself, creates from its bar and opens a row @scenario:projects-page-bar-and-rows', async ({
    page,
  }) => {
    const name = `Fullscreen ${randomUUID().slice(0, 8)}`;
    const ids = await seedProjects(userEmail, [name]);
    try {
      await openPage(page, 'projects');
      await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible();
      await expect(page.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tab', { name: 'Mine' })).toBeVisible();

      await page.getByRole('button', { name: 'New Project', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'New Project' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'New Project' })).toHaveCount(0);

      await page.getByRole('link', { name }).click();
      await expect(page).toHaveURL(new RegExp(`/workspace/projects/${ids[0]}$`));
    } finally {
      await deleteProjects(ids);
    }
  });
});
