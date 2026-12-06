import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';

const LONG_AGENT_NAME =
  'Benachrichtigungseinstellungen — Aleksandra Wiśniewska-Kowalczyk (Senior Product Design Engineer, Platform Infrastructure)';

const trigger = (page: Page) => page.getByTestId('composer-thinking-button');
const popover = (page: Page) => page.getByRole('dialog', { name: /^Thinking: / });

async function openThinkingOnMockA(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await expect(trigger(page)).toHaveAccessibleName('Thinking: Auto');
  await trigger(page).click();
  const rg = popover(page).getByRole('radiogroup', { name: 'Thinking' });
  await expect(rg).toBeVisible();
  return rg;
}

test.describe('composer effort drag, zoom clipping, placeholder, and startup geometry', () => {
  test('Effort slider uses compositor leaf transforms with zero parent CSS vars across drag, cancel, keyboard, and RTL @scenario:composer-effort-drag-compositor', async ({
    page,
  }) => {
    const rg = await openThinkingOnMockA(page);

    const styleAudit = await page.evaluate(() => {
      const group = document.querySelector('[role="radiogroup"]');
      const fill = group?.querySelector('.composer-effort-fill');
      const thumb = group?.querySelector('.composer-effort-thumb');
      const glides = group ? Array.from(group.querySelectorAll('.composer-effort-glide')) : [];
      const slot = document.querySelector('[data-testid="composer-thinking-button"] span');
      return {
        fillProp: fill ? getComputedStyle(fill).transitionProperty : '',
        thumbProp: thumb ? getComputedStyle(thumb).transitionProperty : '',
        glideProps: glides.map((el) => getComputedStyle(el).transitionProperty),
        hasSlotResize: Boolean(document.querySelector('.composer-slot-resize')),
        slotInlineWidth: slot?.style.width ?? '',
      };
    });

    expect(styleAudit.fillProp).toBe('transform, opacity');
    expect(styleAudit.thumbProp).toBe('transform');
    expect(styleAudit.glideProps).toEqual(['transform', 'transform']);
    expect(styleAudit.hasSlotResize).toBe(false);
    expect(styleAudit.slotInlineWidth).toBe('');

    // Drag across track: verify direct leaf transform updates, 0ms drag lag, zero parent vars
    const box = await rg.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + 14;
    const endX = box!.x + box!.width - 14;
    const midY = box!.y + box!.height / 2;

    await page.mouse.move(startX, midY);
    await page.mouse.down();
    await page.mouse.move(startX + (endX - startX) * 0.65, midY, { steps: 10 });

    const midDrag = await page.evaluate(() => {
      const group = document.querySelector('[role="radiogroup"]') as HTMLElement | null;
      const fill = group?.querySelector('.composer-effort-fill') as HTMLElement | null;
      const thumb = group?.querySelector('.composer-effort-thumb') as HTMLElement | null;
      return {
        leanVar: group?.style.getPropertyValue('--effort-lean') ?? '',
        stretchVar: group?.style.getPropertyValue('--effort-stretch') ?? '',
        squashVar: group?.style.getPropertyValue('--effort-squash') ?? '',
        fillDragDur: fill ? getComputedStyle(fill).transitionDuration : '',
        thumbDragDur: thumb ? getComputedStyle(thumb).transitionDuration : '',
        thumbTransform: thumb?.style.transform ?? '',
        fillTransform: fill?.style.transform ?? '',
      };
    });

    expect(midDrag.leanVar).toBe('');
    expect(midDrag.stretchVar).toBe('');
    expect(midDrag.squashVar).toBe('');
    expect(midDrag.fillDragDur).toBe('0s, 0.1s');
    expect(midDrag.thumbDragDur).toBe('0s');
    expect(midDrag.thumbTransform).toContain('translate3d(');
    expect(midDrag.fillTransform).toContain('translate3d(');

    await page.mouse.up();

    // Pointer cancel aborts uncommitted drag and leaves leaf transforms clean; rapid re-grab commits
    const gestureRecovery = await page.evaluate(async () => {
      const group = document.querySelector('[role="radiogroup"]') as HTMLElement;
      const rect = group.getBoundingClientRect();
      const emit = (type: string, pointerId: number, clientX: number) => {
        group.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId,
            pointerType: 'touch',
            isPrimary: true,
            clientX,
            clientY: rect.top + rect.height / 2,
          }),
        );
      };
      const beforeCancel = document
        .querySelector('[data-testid="composer-thinking-button"]')
        ?.getAttribute('aria-label');
      emit('pointerdown', 21, rect.left + 14);
      emit('pointercancel', 21, rect.left + 14);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const afterCancel = document
        .querySelector('[data-testid="composer-thinking-button"]')
        ?.getAttribute('aria-label');

      emit('pointerdown', 22, rect.left + 14);
      emit('pointermove', 22, rect.right - 14);
      emit('pointerup', 22, rect.right - 14);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const afterRegrab = document
        .querySelector('[data-testid="composer-thinking-button"]')
        ?.getAttribute('aria-label');
      const thumb = group.querySelector('.composer-effort-thumb') as HTMLElement;
      return {
        beforeCancel,
        afterCancel,
        afterRegrab,
        thumbTransformAfterUp: thumb.style.transform,
      };
    });

    expect(gestureRecovery.afterCancel).toBe(gestureRecovery.beforeCancel);
    expect(gestureRecovery.afterRegrab).toBe('Thinking: Max');
    expect(gestureRecovery.thumbTransformAfterUp).toBe('');

    // Verify exact thumb and fill alignment in LTR and RTL
    const radios = rg.getByRole('radio');
    const count = await radios.count();
    for (const dir of ['ltr', 'rtl'] as const) {
      await page.evaluate((nextDir) => {
        document.documentElement.dir = nextDir;
      }, dir);
      await radios.nth(count - 1).click();
      await page.waitForTimeout(240);
      const alignment = await page.evaluate((stopIndex) => {
        const group = document.querySelector('[role="radiogroup"]')!;
        const stops = group.querySelectorAll('[data-testid="composer-thinking-stop"]');
        const stopRect = stops[stopIndex].getBoundingClientRect();
        const stopCenter = stopRect.left + stopRect.width / 2;
        const thumbRect = group.querySelector('.composer-effort-thumb')!.getBoundingClientRect();
        const thumbCenter = thumbRect.left + thumbRect.width / 2;
        const fillRect = group.querySelector('.composer-effort-fill')!.getBoundingClientRect();
        return {
          thumbError: Math.abs(thumbCenter - stopCenter),
          fillError: Math.abs(fillRect.right - stopCenter),
        };
      }, count - 1);
      expect(alignment.thumbError).toBeLessThanOrEqual(1);
      expect(alignment.fillError).toBeLessThanOrEqual(1);
    }

    // Keyboard radio navigation + Escape focus restoration
    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
    });
    await radios.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
    await expect(radios.nth(1)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popover(page)).toBeHidden();
    await expect(trigger(page)).toBeFocused();
  });

  test('Thinking pill label never clips at 200% zoom @scenario:composer-thinking-zoom-no-clip', async ({
    page,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    await expect(trigger(page)).toHaveAccessibleName('Thinking: Auto');

    await page.evaluate(() => {
      document.documentElement.style.setProperty('--ui-scale', '2');
      document.documentElement.style.fontSize = '32px';
    });
    await page.waitForTimeout(100);

    const closedMetrics = await page.evaluate(() => {
      const slot = document.querySelector(
        '[data-testid="composer-thinking-button"] span',
      ) as HTMLElement;
      return {
        inlineWidth: slot.style.width,
        clientWidth: slot.clientWidth,
        scrollWidth: slot.scrollWidth,
      };
    });
    expect(closedMetrics.inlineWidth).toBe('');
    expect(closedMetrics.scrollWidth).toBeLessThanOrEqual(closedMetrics.clientWidth + 1);

    await trigger(page).click();
    await popover(page).getByRole('radio', { name: 'High', exact: true }).click();
    await expect(trigger(page)).toHaveAccessibleName('Thinking: High');

    const openMetrics = await page.evaluate(() => {
      const slot = document.querySelector(
        '[data-testid="composer-thinking-button"] span',
      ) as HTMLElement;
      return {
        inlineWidth: slot.style.width,
        clientWidth: slot.clientWidth,
        scrollWidth: slot.scrollWidth,
      };
    });
    expect(openMetrics.inlineWidth).toBe('');
    expect(openMetrics.scrollWidth).toBeLessThanOrEqual(openMetrics.clientWidth + 1);
  });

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
