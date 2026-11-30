import type { Page } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import { expect, test } from '../fixtures';

async function openAccount(page: Page) {
  await page.goto('/c/new');
  await page.getByTestId('nav-user').click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Account' }).click();
}

test.use({ viewport: { width: 1280, height: 800 } });

test('a display name can be saved and reopened @scenario:account-display-name', async ({
  page,
}) => {
  await openAccount(page);
  const edit = page.getByRole('button', { name: 'Edit display name' });
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Edit display name' });
  const field = dialog.getByRole('textbox', { name: 'Display name' });
  const save = dialog.getByRole('button', { name: 'Save' });
  const original = getE2EUser().name;
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(original);
  await expect(save).toBeDisabled();
  await field.fill('<invalid>');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(save).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(edit).toBeFocused();
  await edit.click();
  await expect(field).toHaveValue(original);
  await field.press('Escape');
  await expect(edit).toBeFocused();
  await edit.click();
  try {
    await field.fill('  Renée 王  ');
    await field.press('Enter');
    await expect(edit).toBeFocused();
    await edit.press('Escape');
    await expect(page.getByTestId('nav-user').getByRole('img', { name: /Renée 王/ })).toBeVisible();
    await openAccount(page);
    await edit.click();
    await expect(field).toHaveValue('Renée 王');
  } finally {
    if (!(await dialog.isVisible())) {
      await openAccount(page);
      await edit.click();
    }
    await field.fill(original);
    if (await save.isEnabled()) {
      await save.click();
      await expect(dialog).toBeHidden();
    }
  }
});

test('account settings hide disabled name editing @scenario:account-display-name-hidden', async ({
  page,
}) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), allowNameChange: false } });
  });
  await openAccount(page);
  await expect(page.getByRole('button', { name: 'Delete account' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit display name' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Display name' })).toHaveCount(0);
});
