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
  const field = page.getByRole('textbox', { name: 'Display name' });
  const save = field.locator('..').getByRole('button', { name: 'Save' });
  await expect(field).toBeEnabled();
  const original = getE2EUser().name;
  await expect(field).toHaveValue(original);
  try {
    await field.fill('  Renée 王  ');
    await save.click();
    await expect(field).toHaveValue('Renée 王');
    await openAccount(page);
    await expect(field).toHaveValue('Renée 王');
  } finally {
    await field.fill(original);
    await save.click();
    await expect(save).toBeDisabled();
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
  await expect(page.getByRole('textbox', { name: 'Display name' })).toHaveCount(0);
});
