import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { accountButton, reachableInSidebar } from './ui-scale.helpers';
import { NEW_CHAT_PATH, modelSelectorTrigger } from '../helpers';

test.use({ serviceWorkers: 'block' });

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

/** Enable balance credits and help links on the live mock server response so Credits and HelpSubmenu mount. */
async function enableBalanceAndHelp(page: Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        helpAndFaqURL: config.helpAndFaqURL || 'https://docs.librechat.ai',
        balance: { enabled: true, startBalance: 100000, display: 'credits' },
      },
    });
  });
  await page.route('**/api/balance', (route) =>
    route.fulfill({
      json: { tokenCredits: 72000, autoRefillEnabled: false },
    }),
  );
}

/** Parse a CSS `transform-origin` (`"Xpx Ypx"`) into numeric coordinates. */
function parseOrigin(value: string): [number, number] {
  const parts = value.trim().split(/\s+/).map(parseFloat);
  if (parts.length !== 2 || parts.some(Number.isNaN)) {
    throw new Error(
      `Expected two px coordinates in transform-origin, got ${JSON.stringify(value)}`,
    );
  }
  return [parts[0], parts[1]];
}

/** Verify computed `transform-origin` resolves a CSS custom property to its actual pixel coordinates. */
async function readOriginMatch(locator: Locator, cssVar: string) {
  return locator.evaluate((el, varName) => {
    const cs = getComputedStyle(el);
    const rawVar = cs.getPropertyValue(varName).trim();
    // Clone the element's unscaled CSS box geometry (subpixel-accurate, immune to `scale()` transforms) so `%` and `calc()` match browser math.
    const probe = document.createElement('div');
    probe.style.position = 'fixed';
    probe.style.visibility = 'hidden';
    probe.style.boxSizing = cs.boxSizing;
    probe.style.width = cs.width;
    probe.style.height = cs.height;
    probe.style.padding = cs.padding;
    probe.style.borderWidth = cs.borderWidth;
    probe.style.borderStyle = cs.borderStyle;
    probe.style.transformOrigin = rawVar;
    document.body.append(probe);
    const expected = getComputedStyle(probe).transformOrigin;
    const probeRect = probe.getBoundingClientRect();
    probe.remove();
    return {
      rawVar,
      expected,
      actual: cs.transformOrigin,
      width: probeRect.width,
      height: probeRect.height,
      animationTimingFunction: cs.animationTimingFunction,
      animationName: cs.animationName,
      transitionProperty: cs.transitionProperty,
      transitionDuration: cs.transitionDuration,
      transitionTimingFunction: cs.transitionTimingFunction,
      translate: cs.translate,
      runningAnims: document.getAnimations().filter((anim) => anim.effect?.target === el).length,
    };
  }, cssVar);
}

/** Assert computed `transform-origin` matches the resolved CSS variable coordinates within sub-pixel precision. */
function expectOriginMatches(result: Awaited<ReturnType<typeof readOriginMatch>>) {
  expect(result.rawVar).not.toBe('');
  const [ax, ay] = parseOrigin(result.actual);
  const [ex, ey] = parseOrigin(result.expected);
  expect(ax).toBeCloseTo(ex, 1);
  expect(ay).toBeCloseTo(ey, 1);
}

test.describe('tooltip and popover motion, positioning, and reduced motion', () => {
  test.setTimeout(90_000);

  test('tooltip uses GPU CSS motion with trigger-relative origin, instant warm/keyboard paths, and reduced-motion opt-out @scenario:tooltip-motion-and-reduced-motion', async ({
    page,
    isMobile,
  }) => {
    await enableBalanceAndHelp(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });

    const usageBtn = await reachableInSidebar(
      page,
      page.getByTestId('account-usage-button'),
      'the account usage button',
    );

    // Keyboard focus shows instantaneously (0s) with trigger-relative origin and dismisses cleanly on Escape.
    await page.keyboard.press('Tab');
    await usageBtn.focus();
    const kbdTooltip = page.getByRole('tooltip');
    await expect(kbdTooltip).toBeVisible();
    await expect(kbdTooltip).toHaveAttribute('data-instant', '');
    await expect(kbdTooltip).toHaveCSS('transition-duration', '0s');
    const kbdOrigin = await readOriginMatch(kbdTooltip, '--popover-transform-origin');
    expectOriginMatches(kbdOrigin);
    await page.keyboard.press('Escape');
    await expect(kbdTooltip).toBeHidden();

    if (!isMobile) {
      // Wait past skipTimeout so the pointer hover is cold.
      await page.waitForTimeout(400);
      await page.mouse.move(10, 10);
      const usageBox = await usageBtn.boundingBox();
      expect(usageBox).not.toBeNull();
      await page.mouse.move(usageBox!.x + usageBox!.width / 2, usageBox!.y + usageBox!.height / 2, {
        steps: 4,
      });

      const coldTooltip = page.getByRole('tooltip');
      await expect(coldTooltip).toBeVisible({ timeout: 3000 });
      await expect(coldTooltip).not.toHaveAttribute('data-instant', '');
      await expect(coldTooltip).toHaveAttribute('data-side', 'right');
      await expect(coldTooltip).toHaveCSS('transition-duration', '0.125s, 0.125s');
      await expect(coldTooltip).toHaveCSS('transition-timing-function', `${EASE_OUT}, ${EASE_OUT}`);
      // Must not drive transform via inline JS styles (Framer Motion main-thread rAF).
      const inlineTransform = await coldTooltip.evaluate(
        (el) => (el as HTMLElement).style.transform,
      );
      expect(inlineTransform).toBe('');

      const coldOrigin = await readOriginMatch(coldTooltip, '--popover-transform-origin');
      expectOriginMatches(coldOrigin);

      // Warm sweep to top-edge Model Selector button: instant (0s), single tooltip (no overlap), flipped data-side="bottom".
      const modelBtn = modelSelectorTrigger(page);
      const modelBox = await modelBtn.boundingBox();
      expect(modelBox).not.toBeNull();
      await page.mouse.move(modelBox!.x + modelBox!.width / 2, modelBox!.y + modelBox!.height / 2, {
        steps: 3,
      });

      const warmTooltip = page.getByRole('tooltip');
      await expect(warmTooltip).toHaveCount(1);
      await expect(warmTooltip).toBeVisible();
      await expect(warmTooltip).toHaveAttribute('data-instant', '');
      await expect(warmTooltip).toHaveAttribute('data-side', 'bottom');
      await expect(warmTooltip).toHaveCSS('transition-duration', '0s');
      const flippedOrigin = await readOriginMatch(warmTooltip, '--popover-transform-origin');
      expectOriginMatches(flippedOrigin);

      // Reduced motion disables cold tooltip transition completely.
      await page.mouse.move(600, 450, { steps: 3 });
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await page.waitForTimeout(400);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.mouse.move(usageBox!.x + usageBox!.width / 2, usageBox!.y + usageBox!.height / 2, {
        steps: 4,
      });
      await expect(coldTooltip).toBeVisible({ timeout: 3000 });
      await expect(coldTooltip).toHaveCSS('transition-duration', '0s');
      await expect(coldTooltip).toHaveCSS('transform', 'none');
      const rmRunning = await coldTooltip.evaluate(
        (el) => document.getAnimations().filter((a) => a.effect?.target === el).length,
      );
      expect(rmRunning).toBe(0);

      // RTL mirrors side="right" to data-side="left" with right-edge trigger-relative origin.
      await page.keyboard.press('Escape');
      await expect(coldTooltip).toBeHidden();
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      await page.keyboard.press('Tab');
      await usageBtn.focus();
      const rtlTooltip = page.getByRole('tooltip');
      await expect(rtlTooltip).toBeVisible();
      await expect(rtlTooltip).toHaveAttribute('data-side', 'left');
      const rtlTooltipOrigin = await readOriginMatch(rtlTooltip, '--popover-transform-origin');
      expectOriginMatches(rtlTooltipOrigin);
      await page.keyboard.press('Escape');
      await expect(rtlTooltip).toBeHidden();
    } else {
      // Pressing Escape above also dismisses the mobile sidebar drawer; wait for it to finish closing before reopening.
      await expect(page.getByTestId('close-sidebar-button').first()).toBeHidden();
      const mobileUsageBtn = await reachableInSidebar(
        page,
        page.getByTestId('account-usage-button'),
        'the account usage button',
      );
      // Touch tap on mobile opens the popover without leaving a stuck tooltip behind, and touch dismiss closes cleanly.
      await mobileUsageBtn.tap();
      const dialog = page.getByRole('dialog', { name: 'Account usage' });
      await expect(dialog).toBeVisible();
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await page.touchscreen.tap(10, 500);
      await expect(dialog).toBeHidden();
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    }
  });

  test('Radix PopoverContent anchors transform-origin to its trigger across placements, RTL, and reduced motion @scenario:radix-popover-origin-and-motion', async ({
    page,
    isMobile,
  }) => {
    await enableBalanceAndHelp(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });

    const trigger = await reachableInSidebar(
      page,
      page.getByTestId('account-usage-button'),
      'the account usage button',
    );
    await trigger.click();

    const usage = page.getByRole('dialog', { name: 'Account usage' });
    await expect(usage).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const ltrOrigin = await readOriginMatch(usage, '--radix-popover-content-transform-origin');
    expectOriginMatches(ltrOrigin);
    // Must not fall back to exact geometric center of the popover box.
    const [ox, oy] = parseOrigin(ltrOrigin.actual);
    expect(Math.abs(ox - ltrOrigin.width / 2) > 1 || Math.abs(oy - ltrOrigin.height / 2) > 1).toBe(
      true,
    );
    expect(ltrOrigin.animationTimingFunction).toBe(EASE_OUT);
    expect(ltrOrigin.transitionDuration).toBe('0s');

    // Escape closes and restores focus & aria-expanded.
    await page.keyboard.press('Escape');
    await expect(usage).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Reduced motion disables animation completely.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await trigger.click();
    await expect(usage).toBeVisible();
    await expect(usage).toHaveCSS('animation-name', 'none');
    await page.keyboard.press('Escape');
    await expect(usage).toBeHidden();

    // RTL placement mirrors origin to the trigger-relative edge.
    if (!isMobile) {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      await trigger.click();
      await expect(usage).toBeVisible();
      const rtlOrigin = await readOriginMatch(usage, '--radix-popover-content-transform-origin');
      expectOriginMatches(rtlOrigin);
      expect(rtlOrigin.actual).not.toBe(ltrOrigin.actual);
      await page.keyboard.press('Escape');
      await expect(usage).toBeHidden();
    }
  });

  test('Ariakit popovers and submenus resolve trigger-relative origins, avoid snapping translate, and respect reduced motion and keyboard modality @scenario:ariakit-popover-origin-submenu-and-reduced-motion', async ({
    page,
    isMobile,
  }) => {
    await enableBalanceAndHelp(page);
    await page.goto(NEW_CHAT_PATH);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });

    // 1. Model Selector (.animate-popover)
    const modelBtn = modelSelectorTrigger(page);
    await modelBtn.click();
    const modelMenu = page.locator('.animate-popover').first();
    await expect(modelMenu).toBeVisible();

    const modelOrigin = await readOriginMatch(modelMenu, '--popover-transform-origin');
    expectOriginMatches(modelOrigin);
    expect(modelOrigin.transitionTimingFunction).toBe(`${EASE_OUT}, ${EASE_OUT}`);
    await page.keyboard.press('Escape');
    await expect(modelMenu).toBeHidden();

    // 2. Account Menu (.popover-ui) + Help Submenu (.popover-ui.popover-from-left)
    const acctBtn = await accountButton(page);
    await acctBtn.click();
    const acctMenu = page.getByRole('menu').filter({ has: page.getByTestId('nav-settings') });
    await expect(acctMenu).toBeVisible();
    // The portaled submenu is positioned from the Help item's scaled rect. Wait for the
    // parent entrance to settle before opening it so both bounds use the same geometry.
    await expect(acctMenu).toHaveCSS('scale', '1');

    const helpTrigger = acctMenu.getByRole('menuitem', { name: 'Help' });
    await helpTrigger.click();
    const helpSubmenu = page.locator('.popover-from-left').first();
    await expect(helpSubmenu).toBeVisible();

    const helpOrigin = await readOriginMatch(helpSubmenu, '--popover-transform-origin');
    expectOriginMatches(helpOrigin);
    expect(helpOrigin.translate).toBe('none');
    expect(helpOrigin.transitionTimingFunction).toBe(EASE_OUT);

    // Desktop LTR submenu opens to the right of the parent menu.
    if (!isMobile) {
      const parentBox = await acctMenu.boundingBox();
      const subBox = await helpSubmenu.boundingBox();
      expect(parentBox).not.toBeNull();
      expect(subBox).not.toBeNull();
      expect(subBox!.x).toBeGreaterThanOrEqual(parentBox!.x + parentBox!.width - 4);
    }

    await page.keyboard.press('Escape');
    await expect(helpSubmenu).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(acctMenu).toBeHidden();

    // 3. Keyboard modality disables unnecessary popover motion on Tab-driven open.
    if (!isMobile) {
      await page.keyboard.press('Tab');
      await modelBtn.focus();
      await page.keyboard.press('Enter');
      await expect(modelMenu).toBeVisible();
      await expect(modelMenu).toHaveCSS('transition-duration', '0s');
      await page.keyboard.press('Escape');
      await expect(modelMenu).toBeHidden();
    }

    // 4. Reduced motion disables transitions on both .animate-popover and .popover-ui.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // Escape on the account menu also dismisses the mobile sidebar drawer; wait for it to finish closing.
    if (isMobile) {
      await expect(page.getByTestId('close-sidebar-button').first()).toBeHidden();
    }
    await modelBtn.click();
    await expect(modelMenu).toBeVisible();
    await expect(modelMenu).toHaveCSS('transition-duration', '0s');
    const rmModelAnims = await modelMenu.evaluate(
      (el) => document.getAnimations().filter((a) => a.effect?.target === el).length,
    );
    expect(rmModelAnims).toBe(0);
    await page.keyboard.press('Escape');
    await expect(modelMenu).toBeHidden();

    // 5. RTL flips Help submenu to the left side with trigger-relative right-edge origin.
    if (!isMobile) {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      await acctBtn.click();
      await expect(acctMenu).toBeVisible();
      await expect(acctMenu).toHaveCSS('scale', '1');
      await helpTrigger.click();
      await expect(helpSubmenu).toBeVisible();
      const rtlParentBox = await acctMenu.boundingBox();
      const rtlSubBox = await helpSubmenu.boundingBox();
      expect(rtlParentBox).not.toBeNull();
      expect(rtlSubBox).not.toBeNull();
      expect(rtlSubBox!.x + rtlSubBox!.width).toBeLessThanOrEqual(rtlParentBox!.x + 4);
      const rtlHelpOrigin = await readOriginMatch(helpSubmenu, '--popover-transform-origin');
      expectOriginMatches(rtlHelpOrigin);
      await page.keyboard.press('Escape');
    }
  });
});
