import type { Page } from '@playwright/test';
import { expect, test, unroute } from '../fixtures';
import { NEW_CHAT_PATH } from '../helpers';

type ShiftRecord = {
  phase: string;
  value: number;
  afterInput: boolean;
};

type SwapWindow = Window & {
  __fontSwapPhase?: string;
  __fontSwapShifts?: ShiftRecord[];
  __greetingSettled?: boolean;
};

const INTER_FONT_GLOB = '**/assets/fonts/Inter-*.woff2*';
const GREETING_SETTLED_EVENT = 'librechat:welcome-greeting-settled';
const DETERMINISTIC_WELCOME = 'What are we tackling, {{user.name}}?';

/**
 * Installs a `PerformanceObserver('layout-shift')` before navigation so shifts occurring
 * specifically during the isolated `'font-swap'` phase can be asserted without noise from
 * unrelated async data fetches.
 */
async function installShiftObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as SwapWindow;
    win.__fontSwapPhase = 'load';
    win.__fontSwapShifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
        win.__fontSwapShifts?.push({
          phase: win.__fontSwapPhase ?? 'load',
          value: shift.value,
          afterInput: shift.hadRecentInput,
        });
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
}

async function readSwapCls(page: Page): Promise<number> {
  return page.evaluate(() => {
    const shifts = ((window as SwapWindow).__fontSwapShifts ?? []).filter(
      (entry) => entry.phase === 'font-swap' && !entry.afterInput,
    );
    return shifts.reduce((total, entry) => total + entry.value, 0);
  });
}

async function holdInterFonts(page: Page): Promise<{
  release: () => void;
  requests: () => string[];
}> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested: string[] = [];

  await page.route(INTER_FONT_GLOB, async (route) => {
    requested.push(new URL(route.request().url()).pathname);
    await gate;
    await route.continue();
  });

  return {
    release,
    requests: () => requested,
  };
}

test.describe('Inter metric-matched fallback layout stability', () => {
  test('late Inter 400/500/600 swap keeps OAuth, Projects sort, and Analytics consent stable @scenario:font-fallback-swap-stability', async ({
    page,
  }) => {
    let cdpCacheDisabled = false;
    try {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      cdpCacheDisabled = true;
    } catch {
      /* Non-Chromium engines do not support CDP cache disabling. */
    }
    await installShiftObserver(page);

    // 1. Signed-out pure font isolation on /oauth/success at 390px mobile width (LS-014)
    await page.setViewportSize({ width: 390, height: 844 });
    const oauthGate = await holdInterFonts(page);
    await page.goto('/oauth/success', { waitUntil: 'domcontentloaded' });
    const heading = page.locator('h1');
    await expect(heading).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(400);

    const headingBefore = await heading.boundingBox();
    const sectionBefore = await page.locator('section').boundingBox();
    expect(headingBefore).not.toBeNull();
    expect(sectionBefore).not.toBeNull();

    await page.evaluate(() => {
      (window as SwapWindow).__fontSwapPhase = 'font-swap';
    });
    oauthGate.release();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    const headingAfter = await heading.boundingBox();
    const sectionAfter = await page.locator('section').boundingBox();
    const oauthSwapCls = await readSwapCls(page);

    expect(oauthSwapCls).toBeLessThan(0.001);
    expect(
      Math.abs((headingAfter?.height ?? 0) - (headingBefore?.height ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs((sectionAfter?.y ?? 0) - (sectionBefore?.y ?? 0))).toBeLessThanOrEqual(1);

    // No duplicate network requests for any Inter face
    const oauthFontPaths = oauthGate.requests();
    expect(oauthFontPaths.length).toBeGreaterThan(0);
    expect(new Set(oauthFontPaths).size).toBe(oauthFontPaths.length);

    // 2. Signed-in /projects sort control at 500 weight (LS-016 font portion)
    await unroute(page, INTER_FONT_GLOB);
    await page.setViewportSize({ width: 1280, height: 800 });
    const projectsGate = await holdInterFonts(page);
    await page.route('**/api/projects*', async (route) => {
      if (route.request().method() !== 'GET') {
        return route.continue();
      }
      const now = '2026-12-03T12:00:00.000Z';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          projects: [
            {
              _id: '65a000000000000000000001',
              name: 'Typography Stability',
              description: 'Font fallback verification fixture',
              conversationCount: 3,
              createdAt: now,
              updatedAt: now,
              lastConversationAt: now,
            },
          ],
          nextCursor: null,
        }),
      });
    });

    await page.goto('/projects', { waitUntil: 'domcontentloaded' });
    const sortButton = page.locator('button[aria-label*="Sort" i]').first();
    await expect(sortButton).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(500);

    const sortBefore = await sortButton.boundingBox();
    expect(sortBefore).not.toBeNull();

    await page.evaluate(() => {
      const win = window as SwapWindow;
      win.__fontSwapShifts = [];
      win.__fontSwapPhase = 'font-swap';
    });
    projectsGate.release();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    const sortAfter = await sortButton.boundingBox();
    const projectsSwapCls = await readSwapCls(page);
    if (cdpCacheDisabled) {
      expect(projectsGate.requests().length).toBeGreaterThan(0);
    }
    expect(projectsSwapCls).toBeLessThan(0.001);
    expect(Math.abs((sortAfter?.x ?? 0) - (sortBefore?.x ?? 0))).toBeLessThanOrEqual(1.5);
    expect(Math.abs((sortAfter?.width ?? 0) - (sortBefore?.width ?? 0))).toBeLessThanOrEqual(1.5);

    // 3. Signed-in /c/new AnalyticsConsent card at uiScale=1.25 (LS-014)
    await unroute(page, INTER_FONT_GLOB);
    await page.addInitScript((settledEvent: string) => {
      localStorage.setItem('uiScale', '1.25');
      localStorage.removeItem('analyticsConsent');
      const win = window as SwapWindow;
      win.__greetingSettled = false;
      window.addEventListener(
        settledEvent,
        () => {
          win.__greetingSettled = true;
        },
        { once: true },
      );
    }, GREETING_SETTLED_EVENT);
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const payload = (await response.json()) as Record<string, unknown>;
      const iface = (payload.interface ?? {}) as Record<string, unknown>;
      await route.fulfill({
        response,
        json: {
          ...payload,
          analyticsGtmId: 'GTM-FONTSWAP',
          interface: {
            ...iface,
            analyticsConsent: true,
            customWelcome: DETERMINISTIC_WELCOME,
          },
        },
      });
    });

    const consentGate = await holdInterFonts(page);
    await page.goto(NEW_CHAT_PATH, { waitUntil: 'domcontentloaded' });
    const consentRegion = page.getByRole('region', { name: 'Analytics consent' });
    await expect(consentRegion).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.split-parent .sr-only')).toContainText('What are we tackling');
    await page.waitForFunction(() => Boolean((window as SwapWindow).__greetingSettled), undefined, {
      timeout: 20_000,
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );

    const consentBefore = await consentRegion.boundingBox();
    expect(consentBefore).not.toBeNull();

    await page.evaluate(() => {
      const win = window as SwapWindow;
      win.__fontSwapShifts = [];
      win.__fontSwapPhase = 'font-swap';
    });
    consentGate.release();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    const consentAfter = await consentRegion.boundingBox();
    const consentSwapCls = await readSwapCls(page);
    if (cdpCacheDisabled) {
      expect(consentGate.requests().length).toBeGreaterThan(0);
    }
    expect(consentSwapCls).toBeLessThan(0.001);
    expect(
      Math.abs((consentAfter?.height ?? 0) - (consentBefore?.height ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs((consentAfter?.y ?? 0) - (consentBefore?.y ?? 0))).toBeLessThanOrEqual(1);
  });

  test('blocked Inter fonts degrade cleanly at 320px while preserving RTL, CJK, and custom themes @scenario:font-fallback-blocked-and-scripts', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.setViewportSize({ width: 320, height: 568 });
    await page.route(INTER_FONT_GLOB, (route) => route.abort('failed'));

    await page.goto('/verify?token=syn&email=syn@example.com', { waitUntil: 'domcontentloaded' });
    const heading = page.locator('h1');
    await expect(heading).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(400);

    expect(pageErrors).toEqual([]);

    const check = await page.evaluate(() => {
      const h1 = document.querySelector('h1');
      const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
      const stockFontFamily = h1 ? getComputedStyle(h1).fontFamily : '';

      // Pure RTL and CJK strings (without Latin spaces/punctuation) must bypass Inter Fallback
      const scripts = [
        { id: 'ar', dir: 'rtl', text: 'مرحبابكفيليبرشات' },
        { id: 'he', dir: 'rtl', text: 'שלוםוברוכיםהבאים' },
        { id: 'ja', dir: 'ltr', text: '認証に成功しました' },
        { id: 'zh', dir: 'ltr', text: '身份验证成功请关闭窗口' },
        { id: 'ko', dir: 'ltr', text: '인증에성공했습니다' },
      ];
      const scriptDeltas = scripts.map((sample) => {
        const withStock = document.createElement('span');
        withStock.dir = sample.dir;
        withStock.style.cssText =
          'font-family: var(--theme-font-family); font-size: 16px; line-height: 1.5; display: inline-block; white-space: nowrap;';
        withStock.textContent = sample.text;

        const withSans = document.createElement('span');
        withSans.dir = sample.dir;
        withSans.style.cssText =
          'font-family: sans-serif; font-size: 16px; line-height: 1.5; display: inline-block; white-space: nowrap;';
        withSans.textContent = sample.text;

        document.body.append(withStock, withSans);
        const rStock = withStock.getBoundingClientRect();
        const rSans = withSans.getBoundingClientRect();
        withStock.remove();
        withSans.remove();

        return {
          id: sample.id,
          dw: Math.abs(rStock.width - rSans.width),
          dh: Math.abs(rStock.height - rSans.height),
        };
      });

      // External theme override on --theme-font-family must still win
      document.documentElement.style.setProperty('--theme-font-family', 'Georgia, serif');
      const branded = document.createElement('span');
      branded.className = 'font-sans';
      branded.textContent = 'External Brand';
      document.body.appendChild(branded);
      const customFontFamily = getComputedStyle(branded).fontFamily;
      branded.remove();
      document.documentElement.style.removeProperty('--theme-font-family');

      return { overflow, stockFontFamily, scriptDeltas, customFontFamily };
    });

    expect(check.overflow).toBe(false);
    expect(check.stockFontFamily).toContain('Inter Fallback');
    for (const delta of check.scriptDeltas) {
      expect(delta.dw).toBe(0);
      expect(delta.dh).toBe(0);
    }
    expect(check.customFontFamily).toContain('Georgia');
  });
});
