import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';

test.use({
  viewport: { width: 1280, height: 800 },
  hasTouch: false,
  isMobile: false,
});

/** The signed-in account as an administrator, on a deployment without ENABLE_INSIGHTS. */
async function asAdministrator(page: Page, insights?: boolean): Promise<void> {
  await page.route('**/api/user', async (route) => {
    const response = await route.fetch();
    const user = await response.json();
    await route.fulfill({ response, json: { ...user, role: 'ADMIN' } });
  });
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        insightsEnabled: false,
        interface: { ...config.interface, ...(insights == null ? {} : { insights }) },
      },
    });
  });
  await page.route('**/api/insights/access', (route) =>
    route.fulfill({ json: { access: true, scopes: ['all', 'agents'] } }),
  );
}

test('an administrator finds Insights without ENABLE_INSIGHTS, unless interface.insights is false @scenario:insights-admin-default', async ({
  page,
}) => {
  await asAdministrator(page);
  await page.goto('/c/new');
  await expect(page.getByTestId('nav-panel-insights')).toBeVisible();

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await asAdministrator(page, false);
  await page.reload();
  await expect(page.getByTestId('nav-panel-conversations')).toBeVisible();
  await expect(page.getByTestId('nav-panel-insights')).toHaveCount(0);
});
