import type { Page } from '@playwright/test';
import { installCodeMocks, openCodeChat, singleMachine } from './codeWorkspaceMocks';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';
import { expect, test, unroute } from '../fixtures';

const MODEL_BUTTON = '[data-testid="model-selector-button"]';
const ADD_MULTI_CONVO = '[data-testid="add-multi-convo-button"]';
const TOKEN_USAGE = '[data-testid="token-usage"]';
const LONG_LTR_MODEL = 'gpt-5-enterprise-ultra-long-model-identifier-2026-12-01-preview';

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
    const initialViewport = page.viewportSize() ?? { width: 1280, height: 900 };
    const isDesktop = initialViewport.width >= 768;

    await page.addInitScript(() => {
      if (!window.sessionStorage.getItem('__toolbarStabilitySeeded')) {
        window.localStorage.removeItem('modelSelectorTriggerWidth');
        window.sessionStorage.setItem('__toolbarStabilitySeeded', '1');
      }
    });
    await delayApi(page, '**/api/config', 150);
    await delayApi(page, '**/api/endpoints', 250);
    await delayApi(page, '**/api/models*', 350);

    /** Initial load settles and persists the measured trigger width. */
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    const trigger = page.locator(MODEL_BUTTON);
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await expect(trigger).not.toHaveText('Select a model', { timeout: 15000 });
    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem('modelSelectorTriggerWidth')))
      .not.toBeNull();

    /** Warm reload preserves trigger width and adjacent header button x across slow APIs. */
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15000 });
    const warmInitialTrigger = await trigger.boundingBox();
    const sibling = page.locator(ADD_MULTI_CONVO);
    const warmInitialSibling = isDesktop ? await sibling.boundingBox() : null;
    expect(warmInitialTrigger).not.toBeNull();
    if (isDesktop) {
      expect(warmInitialSibling).not.toBeNull();
    }

    await expect(trigger).not.toHaveText('Select a model', { timeout: 15000 });
    await expect(page.getByTestId('model-selector-skeleton')).toHaveCount(0);
    const warmSettledTrigger = await trigger.boundingBox();
    const warmSettledSibling = isDesktop ? await sibling.boundingBox() : null;
    expect(warmSettledTrigger).not.toBeNull();
    expect(
      Math.abs((warmSettledTrigger?.width ?? 0) - (warmInitialTrigger?.width ?? 0)),
    ).toBeLessThanOrEqual(1);
    if (isDesktop) {
      expect(warmSettledSibling).not.toBeNull();
      expect(
        Math.abs((warmSettledSibling?.x ?? 0) - (warmInitialSibling?.x ?? 0)),
      ).toBeLessThanOrEqual(1);
    }

    /** Switching to a non-default provider persists and holds width on reload. */
    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);
    const nonDefaultWidth = await trigger.boundingBox();
    expect(nonDefaultWidth).not.toBeNull();
    await expect
      .poll(() =>
        page.evaluate(() => Number(window.localStorage.getItem('modelSelectorTriggerWidth'))),
      )
      .toBeGreaterThanOrEqual(128);

    /** Narrow 320px viewport keeps the trigger clear of adjacent controls without overflow. */
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await expect(trigger).not.toHaveText('Select a model', { timeout: 15000 });
    const narrowSidebarLocator = page.getByTestId('header-open-sidebar-button');
    await expect(narrowSidebarLocator).toBeVisible({ timeout: 5000 });
    const narrowModel = await trigger.boundingBox();
    const narrowSidebar = await narrowSidebarLocator.boundingBox();
    expect(narrowModel).not.toBeNull();
    expect(narrowSidebar).not.toBeNull();
    expect(narrowModel?.x ?? 0).toBeGreaterThanOrEqual(
      (narrowSidebar?.x ?? 0) + (narrowSidebar?.width ?? 0) - 1,
    );
    expect((narrowModel?.x ?? 0) + (narrowModel?.width ?? 0)).toBeLessThanOrEqual(320);

    /** Long LTR model identifiers truncate at the end (not start) under an RTL app. */
    await page.setViewportSize(initialViewport);
    await unroute(page, '**/api/config');
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        modelSpecs?: { list?: Array<{ name?: string; label?: string }> };
      };
      const specs = body.modelSpecs?.list;
      if (Array.isArray(specs)) {
        for (const spec of specs) {
          if (spec.name === 'e2e-soft-default') {
            spec.label = LONG_LTR_MODEL;
          }
        }
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    await page.goto(`${NEW_CHAT_PATH}?spec=e2e-soft-default`, { waitUntil: 'domcontentloaded' });
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await expect(trigger).toContainText(LONG_LTR_MODEL, { timeout: 15000 });
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    const rtlTruncation = await trigger.evaluate((btn) => {
      const span = btn.querySelector(':scope > span:not(.sr-only)');
      const icon = btn.querySelector(':scope > div');
      const textNode = span?.firstChild;
      if (!span || !textNode || textNode.nodeType !== Node.TEXT_NODE || !textNode.textContent) {
        return null;
      }
      const spanRect = span.getBoundingClientRect();
      const iconRect = icon ? icon.getBoundingClientRect() : null;
      const startRange = document.createRange();
      startRange.setStart(textNode, 0);
      startRange.setEnd(textNode, 5);
      const startRect = startRange.getBoundingClientRect();
      const endRange = document.createRange();
      endRange.setStart(textNode, textNode.textContent.length - 7);
      endRange.setEnd(textNode, textNode.textContent.length);
      const endRect = endRange.getBoundingClientRect();
      return {
        btnDir: getComputedStyle(btn).direction,
        spanDirAttr: span.getAttribute('dir'),
        spanDir: getComputedStyle(span).direction,
        truncated: span.scrollWidth > span.clientWidth,
        startVisible: startRect.left >= spanRect.left - 1 && startRect.right <= spanRect.right + 1,
        endClipped: endRect.right > spanRect.right + 1,
        iconAtInlineStart: iconRect ? iconRect.left >= spanRect.right - 1 : true,
      };
    });
    expect(rtlTruncation).toEqual({
      btnDir: 'rtl',
      spanDirAttr: 'auto',
      spanDir: 'ltr',
      truncated: true,
      startVisible: true,
      endClipped: true,
      iconAtInlineStart: true,
    });
    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
    });
    await unroute(page, '**/api/config');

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

  test('token usage keeps fixed bounds and animates popover and meter cleanly @scenario:toolbar-token-usage-stability', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const response = await sendMessage(page, 'hello');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    /** Reload with delayed token-config so gauge hydrates with stable geometry. */
    await delayApi(page, '**/api/endpoints/token-config*', 400);
    await page.reload({ waitUntil: 'domcontentloaded' });

    const gauge = page.locator(TOKEN_USAGE);
    await expect(gauge).toBeVisible({ timeout: 20000 });
    const initialGaugeBox = await gauge.boundingBox();
    expect(initialGaugeBox).not.toBeNull();

    await expect(gauge.getByRole('meter')).toHaveAttribute('aria-valuenow', /[1-9]/, {
      timeout: 20000,
    });
    const settledGaugeBox = await gauge.boundingBox();
    expect(settledGaugeBox).not.toBeNull();
    expect(
      Math.abs((settledGaugeBox?.width ?? 0) - (initialGaugeBox?.width ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs((settledGaugeBox?.x ?? 0) - (initialGaugeBox?.x ?? 0))).toBeLessThanOrEqual(1);

    const gaugeGeometry = await gauge.evaluate((el) => {
      const slot = el.closest('.grid');
      const meter = el.querySelector('[role="meter"]');
      const svg = el.querySelector('svg');
      const fill = svg?.querySelectorAll('circle')[1];
      return {
        slotMinWidth: slot ? parseFloat(getComputedStyle(slot).minWidth) : 0,
        meterWidth: meter ? Math.round(meter.getBoundingClientRect().width) : 0,
        svgWidth: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
        fillTransition: fill ? getComputedStyle(fill).transitionProperty : null,
      };
    });
    expect(gaugeGeometry.slotMinWidth).toBeGreaterThanOrEqual(36);
    expect(gaugeGeometry.meterWidth).toBe(20);
    expect(gaugeGeometry.svgWidth).toBe(20);
    expect(gaugeGeometry.fillTransition).toBe('stroke-dashoffset, stroke');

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
