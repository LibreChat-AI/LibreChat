import type { Page } from '@playwright/test';
import { closeContext, expect, test } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';

/**
 * Regression coverage for workspace sidebar hydration (LS-002, LS-C06) and site
 * banner layout / wrapping / accessibility (LS-005, BU-021 Banner portion).
 */

const LONG_BANNER = {
  bannerId: 'e2e-banner-multiline-1',
  message:
    'Scheduled platform maintenance begins at 23:00 UTC across all regions. Review <a href="https://status.example.test/incidents/2026-12-04-very-long-maintenance-window-details">https://status.example.test/incidents/2026-12-04-very-long-maintenance-window-details</a> and <a href="https://docs.example.test/migration">Migration Guide</a>.',
  displayFrom: new Date(Date.now() - 60_000).toISOString(),
  displayTo: new Date(Date.now() + 3_600_000).toISOString(),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  isPublic: true,
  persistable: false,
};

async function installAsideWidthTracker(page: Page) {
  await page.addInitScript(() => {
    const tracker = {
      widths: [] as number[],
      shiftCount: 0,
      asideShiftValue: 0,
    };
    (window as unknown as Record<string, unknown>).__SIDEBAR_TRACKER__ = tracker;

    const recordWidth = () => {
      const aside = document.querySelector('aside');
      if (aside) {
        const w = Math.round(aside.getBoundingClientRect().width);
        if (w > 0 && tracker.widths[tracker.widths.length - 1] !== w) {
          tracker.widths.push(w);
        }
      }
    };

    const mo = new MutationObserver(recordWidth);
    const startObserver = () => {
      if (document.documentElement) {
        mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      }
      recordWidth();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    } else {
      startObserver();
    }

    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & {
            hadRecentInput?: boolean;
            value?: number;
            sources?: Array<{
              node?: Node | null;
              previousRect?: DOMRectReadOnly;
              currentRect?: DOMRectReadOnly;
            }>;
          };
          if (shift.hadRecentInput) {
            continue;
          }
          const touchesShellHorizontally = (shift.sources ?? []).some((src) => {
            const el = src.node instanceof Element ? src.node : null;
            if (
              el == null ||
              (el.tagName !== 'ASIDE' && el.getAttribute('data-testid') !== 'app-pane')
            ) {
              return false;
            }
            const prev = src.previousRect;
            const curr = src.currentRect;
            if (!prev || !curr) {
              return true;
            }
            return Math.abs(curr.x - prev.x) > 1 || Math.abs(curr.width - prev.width) > 1;
          });
          if (touchesShellHorizontally) {
            tracker.shiftCount += 1;
            tracker.asideShiftValue += shift.value ?? 0;
          }
        }
      });
      po.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Layout Instability API unavailable
    }
  });
}

async function routeStartupConfig(
  page: Page,
  interfacePatch: Record<string, unknown>,
  delayMs = 0,
) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    await route.fulfill({
      response,
      json: {
        ...config,
        interface: {
          ...(config.interface ?? {}),
          ...interfacePatch,
        },
      },
    });
  });
}

test.describe('workspace sidebar startup hydration', () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false });

  test('cold-loading /workspace/conversations keeps the sidebar collapsed without panel-to-rail collapse @scenario:workspace-cold-load-sidebar-stays-collapsed', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('sidebarPresentation');
      localStorage.removeItem('sidebarLabels');
      localStorage.removeItem('navVisible');
    });
    await installAsideWidthTracker(page);
    await routeStartupConfig(page, { sidebarPresentation: 'workspace' }, 250);

    await page.goto('/workspace/conversations', { timeout: 15000 });
    await expect(page.locator('[data-workspace="conversations"]')).toBeVisible({ timeout: 30000 });

    const tracker = await page.evaluate(
      () =>
        (window as unknown as Record<string, { widths: number[]; asideShiftValue: number }>)
          .__SIDEBAR_TRACKER__,
    );
    expect(tracker.widths.length).toBeGreaterThan(0);
    expect(Math.max(...tracker.widths)).toBeLessThanOrEqual(60);
    expect(tracker.asideShiftValue).toBeLessThan(0.01);

    /** User-driven workspace rail label toggle and chat navigation still work cleanly. */
    await page.getByTestId('open-sidebar-button').click();
    await expect
      .poll(async () => Math.round((await page.locator('aside').boundingBox())?.width ?? 0))
      .toBeGreaterThanOrEqual(216);

    await page.getByTestId('new-chat-button').click();
    await expect(page).toHaveURL(/\/c\/new/);
    await page.getByTestId('close-sidebar-button').click();
    await expect
      .poll(async () => Math.round((await page.locator('aside').boundingBox())?.width ?? 0))
      .toBeLessThanOrEqual(60);
  });

  test('shell bootstrap prevents width shift on configured labels/workspace and suppresses animation under reduced motion @scenario:sidebar-shell-bootstrap-and-config-override', async ({
    page,
    browser,
  }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('sidebarPresentation');
      localStorage.removeItem('sidebarLabels');
      (window as unknown as Record<string, unknown>).__LIBRECHAT_CONFIG__ = {
        sidebarPresentation: 'workspace',
        sidebarLabels: true,
      };
    });
    await installAsideWidthTracker(page);
    await routeStartupConfig(page, { sidebarPresentation: 'workspace', sidebarLabels: true }, 250);

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30000,
    });

    const tracker = await page.evaluate(
      () =>
        (window as unknown as Record<string, { widths: number[]; asideShiftValue: number }>)
          .__SIDEBAR_TRACKER__,
    );
    expect(tracker.widths).toEqual([224]);
    expect(tracker.asideShiftValue).toBe(0);
    /** Enforced sidebarLabels hides WorkspaceToggle from frame 0. */
    await expect(page.getByTestId('open-sidebar-button')).toHaveCount(0);
    await expect(page.getByTestId('close-sidebar-button')).toHaveCount(0);

    /** Reduced motion disables desktop sidebar inline transition duration completely. */
    const reducedContext = await browser.newContext({
      storageState: await page.context().storageState(),
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    try {
      const reducedPage = await reducedContext.newPage();
      await reducedPage.goto(NEW_CHAT_PATH, { timeout: 15000 });
      await expect(reducedPage.getByTestId('close-sidebar-button')).toBeVisible({
        timeout: 30000,
      });
      const transitionDuration = await reducedPage.evaluate(() => {
        const aside = document.querySelector('aside');
        return aside ? getComputedStyle(aside).transitionDuration : '';
      });
      expect(transitionDuration).toBe('0s');
    } finally {
      await closeContext(reducedContext);
    }
  });
});

test.describe('site banner stability, wrapping, and accessibility', () => {
  test('empty banner payloads render zero blank space, active banner sizes via flex, and dismiss persists @scenario:banner-flex-layout-empty-guard-and-dismiss', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    let bannerPayload: unknown = {};
    await page.route('**/api/banner', (route) => route.fulfill({ json: bannerPayload }));

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30000,
    });
    await page.evaluate(() => {
      localStorage.removeItem('hideBannerHint');
    });
    await expect(page.getByTestId('site-banner')).toHaveCount(0);
    const emptyPaneBox = await page.getByTestId('app-pane').boundingBox();
    expect(emptyPaneBox?.y).toBe(0);

    bannerPayload = {
      bannerId: 'e2e-empty-tags',
      message: '<span>   </span><br>',
      persistable: false,
    };
    const emptyTagResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/banner',
    );
    await page.reload();
    await emptyTagResponse;
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByTestId('site-banner')).toHaveCount(0);
    expect((await page.getByTestId('app-pane').boundingBox())?.y).toBe(0);

    bannerPayload = LONG_BANNER;
    await page.reload();
    const banner = page.getByRole('region', { name: 'Announcement' });
    await expect(banner).toBeVisible({ timeout: 30000 });

    const bannerBox = await banner.boundingBox();
    const paneBox = await page.getByTestId('app-pane').boundingBox();
    expect(bannerBox && paneBox).toBeTruthy();
    expect(Math.abs(paneBox!.y - (bannerBox!.y + bannerBox!.height))).toBeLessThanOrEqual(1);

    await page.getByRole('button', { name: 'Dismiss banner' }).click();
    await expect(banner).toHaveCount(0);
    await expect
      .poll(async () => Math.round((await page.getByTestId('app-pane').boundingBox())?.y ?? -1))
      .toBe(0);
    await expect
      .poll(async () =>
        page.evaluate(() => JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')),
      )
      .toContain(LONG_BANNER.bannerId);

    /** Reload with the same active banner payload and wait for `/api/banner` to resolve
     *  so the zero-banner check proves persisted dismissal rather than an unresolved fetch. */
    const persistedBannerResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/banner',
    );
    await page.reload();
    await persistedBannerResponse;
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30000,
    });
    const storedAfterReload = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]'),
    );
    expect(storedAfterReload).toContain(LONG_BANNER.bannerId);
    await expect(page.getByTestId('site-banner')).toHaveCount(0);
  });

  test('multiline banner links wrap without overflow at 320px, in dark RTL, at 1.5x text scale, and stay keyboard reachable @scenario:banner-multiline-links-320px-rtl-zoom-keyboard', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => {
      if (sessionStorage.getItem('__banner_rtl_test_init__')) {
        return;
      }
      sessionStorage.setItem('__banner_rtl_test_init__', '1');
      localStorage.removeItem('hideBannerHint');
      localStorage.setItem('color-theme', 'light');
      localStorage.setItem('lang', JSON.stringify('en-US'));
    });
    await page.route('**/api/banner', (route) => route.fulfill({ json: LONG_BANNER }));

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const banner = page.getByRole('region', { name: 'Announcement' });
    await expect(banner).toBeVisible({ timeout: 30000 });

    const lightCheck = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('[data-testid="site-banner"] a')).map(
        (anchor) => {
          const rect = anchor.getBoundingClientRect();
          return {
            width: rect.width,
            height: rect.height,
            left: rect.left,
            right: rect.right,
          };
        },
      );
      const dismiss = document
        .querySelector('[data-testid="site-banner"] button')
        ?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        links,
        dismiss: dismiss
          ? {
              width: Math.round(dismiss.width),
              height: Math.round(dismiss.height),
              right: dismiss.right,
            }
          : null,
      };
    });

    expect(lightCheck.overflowX).toBe(0);
    expect(lightCheck.links).toHaveLength(2);
    for (const link of lightCheck.links) {
      expect(link.width).toBeGreaterThan(0);
      expect(link.height).toBeGreaterThan(0);
      expect(link.left).toBeGreaterThanOrEqual(-1);
      expect(link.right).toBeLessThanOrEqual(321);
    }
    expect(lightCheck.dismiss).toBeTruthy();
    expect(lightCheck.dismiss!.width).toBeGreaterThanOrEqual(32);
    expect(lightCheck.dismiss!.height).toBeGreaterThanOrEqual(32);
    expect(lightCheck.dismiss!.right).toBeLessThanOrEqual(321);

    /** Verify 1.5x root font scaling keeps horizontal overflow at 0 and caps banner height. */
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '24px';
    });
    const zoomCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bannerHeight:
        document.querySelector('[data-testid="site-banner"]')?.getBoundingClientRect().height ?? 0,
    }));
    expect(zoomCheck.overflowX).toBe(0);
    expect(zoomCheck.bannerHeight).toBeLessThanOrEqual(Math.ceil(568 * 0.41));

    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    /** Verify keyboard Tab visits both banner links and Enter on dismiss closes the banner. */
    const firstLink = banner.getByRole('link').first();
    await firstLink.focus();
    await expect(firstLink).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(banner.getByRole('link').nth(1)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(banner.getByRole('button', { name: 'Dismiss banner' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(banner).toHaveCount(0);

    /** Dark RTL check at 320px: dir="auto" preserves LTR punctuation while dismiss stays inline-end. */
    await page.evaluate(() => {
      localStorage.removeItem('hideBannerHint');
      localStorage.setItem('color-theme', 'dark');
      localStorage.setItem('lang', JSON.stringify('ar-EG'));
    });
    await page.reload();
    const rtlBanner = page.getByTestId('site-banner');
    await expect(rtlBanner).toBeVisible({ timeout: 30000 });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(rtlBanner.locator('[dir="auto"]')).toHaveCount(1);

    const rtlCheck = await page.evaluate(() => {
      const dismiss = document
        .querySelector('[data-testid="site-banner"] button')
        ?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        dismissLeft: dismiss?.left ?? 999,
      };
    });
    expect(rtlCheck.overflowX).toBe(0);
    /** In RTL, inline-end places the dismiss button near the left edge. */
    expect(rtlCheck.dismissLeft).toBeLessThan(40);
  });
});
