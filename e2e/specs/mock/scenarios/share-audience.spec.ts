import { cleanupAgent, createAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import { NEW_CHAT_PATH, getAccessToken } from '../helpers';
import { expect, test } from '../fixtures';

test('the share button names who has access and follows a save @scenario:share-button-audience', async ({
  page,
}) => {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const name = uniqueAgentName('E2E Audience');
  const { id } = await createAgent(page, await getAccessToken(page), name);

  try {
    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name }).click();

    const share = form.getByRole('button', { name: `Share ${name}` });
    await expect(share).toHaveText('Only you');
    await expect(share).toHaveAccessibleName(`Share ${name}: Only you have access`);

    await share.click();
    const dialog = page.getByRole('dialog', { name: `Share ${name}` });
    await expect(dialog.getByText('Only you have access')).toBeVisible();
    await dialog.getByRole('switch', { name: 'All users' }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Close' }).click();

    await expect(share).toHaveText('All users');
    await expect(share).toHaveAccessibleName(`Share ${name}: Shared with all users`);
  } finally {
    await cleanupAgent(page, id);
  }
});
