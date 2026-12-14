import { expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';
import { openSidebar } from './sidebar';

test('settings search finds archived chats on Data controls @scenario:search-finds-archived-chats', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH);
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await expect(page.getByRole('menuitem', { name: 'Archived chats' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Settings' }).click();

  const settings = page.getByRole('dialog');
  await settings.getByRole('textbox', { name: 'Search settings' }).fill('restore');
  await expect(settings.getByText('Data controls', { exact: false }).first()).toBeVisible();
  await settings.getByRole('button', { name: 'Archived chats' }).click();

  const archived = page.getByRole('dialog', { name: 'Archived chats' });
  await expect(archived.getByRole('heading', { name: 'Archived chats' })).toBeVisible();
});
