import type { Page } from '@playwright/test';
import { installCodeMocks, openCodeChat, singleMachine } from './codeWorkspaceMocks';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';
import { expect, test } from '../fixtures';

const MODEL_BUTTON = '[data-testid="model-selector-button"]';
const PRESETS_BUTTON = '#presets-button';
const COMPOSER_ACTIONS = '[data-testid="composer-surface"] div.ms-auto.flex.shrink-0';
const TOKEN_USAGE = '[data-testid="token-usage"]';

async function delayApi(page: Page, pattern: string, ms: number): Promise<void> {
  await page.route(pattern, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue();
  });
}

test.describe('toolbar and usage control stability', () => {
  test('model selector holds header geometry across slow loads, warm reload, and errors @scenario:toolbar-model-selector-geometry', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.addInitScript(() => {
      window.localStorage.removeItem('modelSelectorTriggerWidth');
    });
    await delayApi(page, '**/api/config', 200);
    await delayApi(page, '**/api/endpoints', 320);
    await delayApi(page, '**/api/models*', 480);

    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    const trigger = page.locator(MODEL_BUTTON);
    const presets = page.locator(PRESETS_BUTTON);
    await expect(trigger).toBeVisible({ timeout: 15000 });
    const initialPresets = await presets.boundingBox();
    expect(initialPresets).not.toBeNull();

    await expect(trigger).not.toHaveText('Select a model', { timeout: 15000 });
    const settledPresets = await presets.boundingBox();
    expect(settledPresets).not.toBeNull();
    expect(Math.abs((settledPresets?.x ?? 0) - (initialPresets?.x ?? 0))).toBeLessThanOrEqual(1);

    /** Narrow mobile viewport stays aligned without collapsing the loading trigger. */
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => window.localStorage.removeItem('modelSelectorTriggerWidth'));
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15000 });
    const mobileInitial = await presets.boundingBox();
    await expect(trigger).not.toHaveText('Select a model', { timeout: 15000 });
    const mobileSettled = await presets.boundingBox();
    const mobileModel = await trigger.boundingBox();
    const mobileSidebar = await page.getByTestId('header-open-sidebar-button').boundingBox();
    expect(mobileInitial).not.toBeNull();
    expect(mobileSettled).not.toBeNull();
    expect(mobileModel).not.toBeNull();
    expect(mobileSidebar).not.toBeNull();
    expect(Math.abs((mobileSettled?.x ?? 0) - (mobileInitial?.x ?? 0))).toBeLessThanOrEqual(1);
    expect(mobileModel?.x ?? 0).toBeGreaterThanOrEqual(
      (mobileSidebar?.x ?? 0) + (mobileSidebar?.width ?? 0) - 1,
    );
    expect((mobileModel?.x ?? 0) + (mobileModel?.width ?? 0)).toBeLessThanOrEqual(
      (mobileSettled?.x ?? 0) + 1,
    );

    /** Warm reload remembers the measured width for a non-default provider selection. */
    await page.setViewportSize({ width: 1280, height: 900 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem('modelSelectorTriggerWidth')))
      .not.toBeNull();

    /** Endpoint failures clear the loading skeleton instead of hanging indefinitely. */
    await page.route('**/api/endpoints', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Failed' }),
      }),
    );
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('model-selector-skeleton')).toHaveCount(0, { timeout: 5000 });
    await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
  });

  test('token usage mounts without shifting composer actions and animates cleanly @scenario:toolbar-token-usage-stability', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const actions = page.locator(COMPOSER_ACTIONS);
    await expect(actions).toBeVisible();
    const beforeActions = await actions.boundingBox();
    expect(beforeActions).not.toBeNull();

    const response = await sendMessage(page, 'hello');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    const gauge = page.locator(TOKEN_USAGE);
    await expect(gauge).toBeVisible({ timeout: 20000 });
    const afterActions = await actions.boundingBox();
    expect(afterActions).not.toBeNull();
    expect(Math.abs((afterActions?.x ?? 0) - (beforeActions?.x ?? 0))).toBeLessThanOrEqual(1);

    const fillTransition = await gauge.evaluate((el) => {
      const fill = el.querySelectorAll('circle')[1];
      return fill ? getComputedStyle(fill).transitionProperty : null;
    });
    expect(fillTransition).toBe('stroke-dashoffset, stroke');

    /** Hover opens and survives pointer travel across the gutter into the card. */
    const gBox = await gauge.boundingBox();
    expect(gBox).not.toBeNull();
    await page.mouse.move(
      (gBox?.x ?? 0) + (gBox?.width ?? 0) / 2,
      (gBox?.y ?? 0) + (gBox?.height ?? 0) / 2,
    );
    const dialog = page.getByRole('dialog', { name: 'Context usage' });
    await expect(dialog).toBeVisible({ timeout: 5000 });

    const styles = await page.evaluate(() => {
      const pop = document.querySelector('[data-usage-popover]');
      const meter = document.querySelector('[data-usage-popover] [role="progressbar"]');
      const segments = meter
        ? Array.from(meter.children).map((el) => getComputedStyle(el).transitionProperty)
        : [];
      return {
        duration: pop ? getComputedStyle(pop).transitionDuration : null,
        timing: pop ? getComputedStyle(pop).transitionTimingFunction : null,
        stageCount: document.querySelectorAll('[data-usage-popover] [data-usage-stage]').length,
        meterTransform: meter ? getComputedStyle(meter).transform : null,
        segments,
      };
    });
    expect(styles.duration).toBe('0.18s, 0.18s');
    expect(styles.timing).toContain('cubic-bezier(0.23, 1, 0.32, 1)');
    expect(styles.stageCount).toBe(0);
    expect(styles.meterTransform).toBe('none');
    expect(styles.segments.length).toBeGreaterThan(0);
    expect(styles.segments.every((prop) => prop === 'opacity')).toBe(true);

    const dBox = await dialog.boundingBox();
    expect(dBox).not.toBeNull();
    await page.mouse.move((gBox?.x ?? 0) + (gBox?.width ?? 0) / 2, (gBox?.y ?? 0) - 4, {
      steps: 3,
    });
    await page.mouse.move(
      (dBox?.x ?? 0) + (dBox?.width ?? 0) / 2,
      (dBox?.y ?? 0) + (dBox?.height ?? 0) - 20,
      { steps: 4 },
    );
    await page.waitForTimeout(250);
    await expect(dialog).toBeVisible();

    /** Rapid open/close/reopen reversal leaves the popover open and interactive. */
    await page.mouse.move(10, 10);
    await expect(dialog).toBeHidden({ timeout: 5000 });
    await gauge.click();
    await expect(dialog).toBeVisible({ timeout: 5000 });
    await gauge.click();
    await page.waitForTimeout(50);
    await gauge.click();
    await page.waitForTimeout(250);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 5000 });
  });

  test('composer chip menus follow popover origin in LTR and RTL and honor reduced motion @scenario:toolbar-chip-menu-origin-and-reduced-motion', async ({
    page,
  }) => {
    await installCodeMocks(page, { environments: [singleMachine()] });
    await openCodeChat(page);

    const approval = page.getByTestId('code-approval-mode');
    await approval.click();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();

    const ltr = await menu.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        originVar: cs.getPropertyValue('--popover-transform-origin').trim(),
        origin: cs.transformOrigin,
        timing: cs.transitionTimingFunction,
      };
    });
    expect(ltr.originVar).not.toBe('');
    expect(ltr.timing).toBe('cubic-bezier(0.23, 1, 0.32, 1)');
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    await approval.click();
    await expect(menu).toBeVisible();
    const rtl = await menu.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        originVar: cs.getPropertyValue('--popover-transform-origin').trim(),
        origin: cs.transformOrigin,
      };
    });
    expect(rtl.originVar).not.toBe('');
    expect(rtl.origin).not.toBe(ltr.origin);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await approval.click();
    await expect(menu).toBeVisible();
    const reduced = await menu.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        duration: cs.transitionDuration,
        property: cs.transitionProperty,
        scale: cs.scale,
      };
    });
    expect(reduced.duration).toBe('0s');
    expect(reduced.property).toBe('none');
    expect(['none', '1', '1 1']).toContain(reduced.scale);
    await page.keyboard.press('Escape');
  });
});
