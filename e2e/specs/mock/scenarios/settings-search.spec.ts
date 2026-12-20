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

test('search opens Langfuse and retries a failed connection @scenario:settings-langfuse-retry', async ({
  page,
}) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), langfuseConnectionAccess: true },
    });
  });
  await page.route('**/api/admin/langfuse/connection', (route) =>
    route.fulfill({
      json: {
        configured: true,
        enabled: true,
        destination: 'eu',
        publicKey: 'pk-lf-example',
        secretKeyPreview: 'sk-lf-...test',
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        promptSync: { available: false, enabled: false },
      },
    }),
  );
  let attempts = 0;
  await page.route('**/api/admin/langfuse/connection/test', (route) =>
    route.fulfill({
      json:
        ++attempts === 1 ? { success: false, errorCode: 'invalid_credentials' } : { success: true },
    }),
  );
  await page.goto(NEW_CHAT_PATH);
  await openSidebar(page);
  await page.getByTestId('nav-user').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog');
  await expect(settings.getByRole('tab', { name: 'Langfuse' })).toHaveCount(0);
  await settings.getByRole('textbox', { name: 'Search settings' }).fill('tracing');
  await settings.getByTestId('integration-langfuse').click();
  const dialog = page.getByRole('dialog', { name: 'Langfuse' });
  await expect(dialog.getByTestId('langfuse-connection-status')).toHaveText('Failed');
  await dialog.getByRole('button', { name: /Edit Secret key/i }).click();
  await dialog.getByLabel('Secret key', { exact: true }).fill('sk-lf-example');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByTestId('langfuse-connection-status')).toHaveText('Connected');
});
