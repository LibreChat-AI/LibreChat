import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

/**
 * The labeled rail opens with the brand and its toggle on one row, lists Agent Marketplace with
 * the other destinations, and shows account usage as a card above the user row. The icon rail
 * keeps the logo, a reachable toggle and the compact usage row.
 */
test.use({ serviceWorkers: 'block' });

async function open(page: Page, labels: boolean, tokenCredits = 80000) {
  await page.addInitScript((value) => {
    localStorage.setItem('sidebarLabels', JSON.stringify(value ? 'labels' : 'icons'));
  }, labels);
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: { ...config, balance: { enabled: true, startBalance: 100000, display: 'percent' } },
    });
  });
  await page.route('**/api/roles/*', async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    role.permissions = {
      ...role.permissions,
      MARKETPLACE: { ...role.permissions?.MARKETPLACE, USE: true },
    };
    await route.fulfill({ response, json: role });
  });
  await page.route('**/api/balance', (route) =>
    route.fulfill({
      json: {
        tokenCredits,
        autoRefillEnabled: true,
        refillMode: 'reset',
        refillAmount: 100000,
        refillIntervalValue: 7,
        refillIntervalUnit: 'days',
        lastRefill: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      },
    }),
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByTestId('account-usage-button')).toBeVisible({ timeout: 30000 });
}

test.describe('desktop rail', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('labeled rail pairs the brand with the toggle, lists the marketplace and shows the usage card @scenario:sidebar-header-usage-labels', async ({
    page,
  }) => {
    await open(page, true, 6000);
    const rail = page.locator('aside [data-sidebar-labels]');
    const header = rail.locator('img[src$="assets/logo.svg"]').locator('..');
    await expect(header.getByText('LibreChat')).toBeVisible();
    const close = header.getByTestId('close-sidebar-button');
    await expect(close).toBeVisible();
    const market = page.getByTestId('nav-agents-marketplace-button');
    await expect(market).toBeVisible();
    const list = page.locator('[data-testid^="nav-panel-"]').first().locator('..');
    await expect(list.getByTestId('nav-agents-marketplace-button')).toBeVisible();

    const card = page.getByTestId('account-usage-button');
    await expect(card).toContainText('Current usage');
    await expect(card).toContainText('94% used');
    await expect(card).toContainText(/resets in \d+ days?/i);
    await card.hover();
    await expect(page.getByRole('dialog', { name: 'Account usage' })).toHaveCount(0);
    await card.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[id^="headlessui-dialog-panel-"]')).toBeVisible();
    await page.keyboard.press('Escape');

    const axe = await new AxeBuilder({ page }).include('aside').analyze();
    expect(axe.violations).toEqual([]);
  });

  test('icon rail leads with the expand toggle in place of the logo, keyboard reachable, and the compact usage row @scenario:sidebar-header-usage-icons', async ({
    page,
  }) => {
    await open(page, false);
    const rail = page.locator('aside [data-sidebar-labels]');
    await expect(rail.locator('img[src$="assets/logo.svg"]')).toHaveCount(0);
    await expect(rail.getByText('LibreChat')).toHaveCount(0);
    const toggle = rail.getByRole('button', { name: /sidebar$/i }).first();
    await toggle.focus();
    await expect(toggle).toBeFocused();
    const gauge = page.getByTestId('account-usage-button');
    await expect(gauge).not.toContainText('Current usage');
    await gauge.hover();
    await expect(page.getByTestId('balance-value')).toHaveText(/^\d+% used$/);
    const axe = await new AxeBuilder({ page }).include('aside').analyze();
    expect(axe.violations).toEqual([]);
  });
});
