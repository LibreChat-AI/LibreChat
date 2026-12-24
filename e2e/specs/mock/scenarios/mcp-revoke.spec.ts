import { expect, test } from '@playwright/test';
import { probeStyle } from './style.helpers';

test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false, isMobile: false });

test('removing the sign-in of an MCP server requires confirmation @scenario:mcp-revoke-confirm', async ({
  page,
}) => {
  const server = 'e2e-memory';
  const requests: string[] = [];
  await page.route('**/api/mcp/connection/status', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: { [server]: { connectionState: 'disconnected', requiresOAuth: true } },
      },
    }),
  );
  await page.route('**/api/user/plugins', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON().action);
    await route.fulfill({ json: { message: 'Success' } });
  });
  await page.goto('/c/new');
  const settings = page.getByRole('button', { name: 'MCP Servers', exact: true });
  if ((await settings.getAttribute('aria-pressed')) !== 'true') await settings.click();
  const card = page.getByRole('listitem').filter({ hasText: 'E2E Memory' });
  await card.hover();
  await card.getByRole('button', { name: 'More options' }).click();
  const remove = page.getByRole('menuitem', { name: 'Remove sign-in', exact: true });
  await remove.click();
  const dialog = page.getByRole('alertdialog', { name: 'Remove sign-in?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  expect(requests).toEqual([]);
  await remove.press('Enter');
  const confirm = dialog.getByRole('button', { name: 'Remove', exact: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(
      (dark) => document.documentElement.classList.toggle('dark', dark),
      theme === 'dark',
    );
    const red = await probeStyle(page, 'bg-surface-destructive', 'background-color');
    await expect(confirm, `${theme} confirm fill`).toHaveCSS('background-color', red);
  }
  await confirm.click();
  await expect.poll(() => requests).toEqual(['uninstall']);
});
