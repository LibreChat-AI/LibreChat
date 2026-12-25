import { expect, test } from '@playwright/test';
import { openAgentBuilder } from '../agents.helpers';

/** A menu inside a dialog has to stay in it, or the dialog takes the focus back from the rows. */
test('the Tool Library create menu is driven with the keyboard @scenario:tool-library-create-menu-keys', async ({
  page,
}) => {
  const form = await openAgentBuilder(page);
  await form.getByRole('button', { name: 'Add tools', exact: true }).click();
  const library = page.getByRole('dialog').last();
  const create = library.getByRole('button', { name: 'Create new' });
  const servers = page.getByRole('menuitem', { name: 'MCP servers' });
  const actions = page.getByRole('menuitem', { name: 'Actions' });

  await create.focus();
  await page.keyboard.press('Enter');
  await expect(servers).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(actions).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(servers).toBeHidden();
  await expect(create).toBeFocused();
  await expect(library).toBeVisible();

  await page.keyboard.press('ArrowDown');
  await expect(servers).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add MCP Server' })).toBeVisible();
});
