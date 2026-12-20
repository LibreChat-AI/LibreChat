import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

test.describe('full pages under /workspace', () => {
  test('old Insights, Automations and marketplace links land under /workspace with their query @scenario:workspace-old-page-links-redirect', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });

    await page.goto('/agents/all?q=invoice', { timeout: 15000 });
    await expect(page).toHaveURL(/\/workspace\/marketplace\/all\?q=invoice$/);
    await expect(page.getByRole('main')).toBeVisible();

    await page.goto('/automations?scope=everyone', { timeout: 15000 });
    await expect(page).toHaveURL(/\/workspace\/automations\/activity\?scope=everyone$/);

    await page.goto('/insights', { timeout: 15000 });
    await expect(page).toHaveURL(/\/workspace\/insights$|\/c\/new/);
  });
});
