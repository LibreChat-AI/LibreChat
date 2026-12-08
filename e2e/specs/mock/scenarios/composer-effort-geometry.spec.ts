import { expect, test } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

const LONG_AGENT_NAME =
  'Benachrichtigungseinstellungen — Aleksandra Wiśniewska-Kowalczyk (Senior Product Design Engineer, Platform Infrastructure)';

test.describe('composer placeholder and startup geometry', () => {
  test('Long agent placeholder stays single-line at 320px without breaking multiline composition @scenario:composer-long-placeholder-multiline', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    const input = page.getByTestId('text-input');
    await expect(input).toBeVisible();

    // Apply a worst-case long agent placeholder and trigger autosize recalculation
    await input.evaluate((el, longName) => {
      el.setAttribute('placeholder', `Message ${longName}`);
      window.dispatchEvent(new Event('resize'));
    }, LONG_AGENT_NAME);
    await page.waitForTimeout(150);

    const emptyHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    expect(emptyHeight).toBeLessThanOrEqual(64);
    await expect(page.getByRole('button', { name: 'Collapse Chat' })).toHaveCount(0);

    // Multiline typing expands normally and exposes Collapse Chat
    await input.fill('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
    await expect(page.getByRole('button', { name: 'Collapse Chat' })).toBeVisible();
    const multilineHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    expect(multilineHeight).toBeGreaterThan(emptyHeight + 40);

    // Clearing back to empty returns to a single row and hides Collapse Chat
    await input.fill('');
    await expect(page.getByRole('button', { name: 'Collapse Chat' })).toHaveCount(0);
    const clearedHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    expect(clearedHeight).toBeLessThanOrEqual(64);
  });

  test('Startup DraftField geometry remains stable across endpoint resolution on desktop and mobile @scenario:composer-startup-draft-geometry', async ({
    browser,
    baseURL,
    storageState,
  }) => {
    const viewports = [
      { viewport: { width: 1280, height: 800 }, hasTouch: false },
      { viewport: { width: 390, height: 844 }, hasTouch: true },
    ];

    for (const config of viewports) {
      const context = await browser.newContext({
        baseURL,
        storageState,
        viewport: config.viewport,
        hasTouch: config.hasTouch,
      });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.removeItem('lastConvoSetup');
      });

      let releaseEndpoints!: () => void;
      const endpointsGate = new Promise<void>((resolve) => {
        releaseEndpoints = resolve;
      });
      await page.route('**/api/endpoints', async (route) => {
        await endpointsGate;
        await route.continue();
      });

      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await expect(page.getByTestId('composer-surface')).toBeVisible();
      await expect(page.getByTestId('composer-field-placeholder')).toBeVisible();
      await expect(page.getByTestId('text-input')).toHaveCount(0);
      await expect(page.getByTestId('send-button')).toHaveCount(0);

      const before = await page.evaluate(() => ({
        surfaceH: document
          .querySelector('[data-testid="composer-surface"]')!
          .getBoundingClientRect().height,
        plusY: document
          .querySelector('[data-testid="composer-palette-button"]')!
          .getBoundingClientRect().y,
      }));

      releaseEndpoints();
      await expect(page.getByTestId('text-input')).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('composer-field-placeholder')).toHaveCount(0);

      const after = await page.evaluate(() => ({
        surfaceH: document
          .querySelector('[data-testid="composer-surface"]')!
          .getBoundingClientRect().height,
        plusY: document
          .querySelector('[data-testid="composer-palette-button"]')!
          .getBoundingClientRect().y,
      }));

      expect(Math.abs(after.surfaceH - before.surfaceH)).toBeLessThanOrEqual(1);
      expect(Math.abs(after.plusY - before.plusY)).toBeLessThanOrEqual(1);

      const input = page.getByTestId('text-input');
      await input.fill('Ready after endpoint resolves');
      await expect(page.getByTestId('send-button')).toBeEnabled();
      await context.close();
    }
  });
});
