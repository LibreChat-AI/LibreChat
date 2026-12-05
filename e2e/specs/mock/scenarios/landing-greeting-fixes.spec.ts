import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

const COMPOSER = '#prompt-textarea';
const GREETING_SETTLED = 'librechat:welcome-greeting-settled';

async function serveConfig(page: Page, overrides: Record<string, unknown>) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        interface: { ...config.interface, ...overrides },
      },
    });
  });
}

test.describe('landing greeting motion, overflow, RTL and fallbacks', () => {
  test('reduced motion renders the greeting visible immediately with zero animations and still settles @scenario:landing-reduced-motion', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await serveConfig(page, {
      landingHeading: 'greeting',
      customWelcome: 'Good afternoon, Test User!',
    });
    await page.addInitScript((cue) => {
      const win = window as unknown as { __settled: number[] };
      win.__settled = [];
      window.addEventListener(cue, () => win.__settled.push(performance.now()));
    }, GREETING_SETTLED);

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const heading = page.locator('main .split-parent');
    await expect(heading).toContainText('Good afternoon, Test User!', { timeout: 30000 });

    const state = await heading.evaluate((node) => {
      const segments = Array.from(node.querySelectorAll<HTMLElement>('[data-split-segment]'));
      const unsettled = segments.filter((el) => {
        const cs = getComputedStyle(el);
        return (
          parseFloat(cs.opacity) < 0.99 ||
          (cs.transform !== 'none' && !cs.transform.includes('matrix(1, 0, 0, 1, 0, 0)'))
        );
      });
      const running = document.getAnimations().filter((a) => {
        const target = a.effect?.target;
        return target != null && node.contains(target);
      });
      const persistentWillChange = segments.filter(
        (el) => getComputedStyle(el).willChange !== 'auto',
      );
      return {
        segmentCount: segments.length,
        unsettledCount: unsettled.length,
        runningCount: running.length,
        persistentWillChangeCount: persistentWillChange.length,
      };
    });

    expect(state.segmentCount).toBeGreaterThan(0);
    expect(state.unsettledCount).toBe(0);
    expect(state.runningCount).toBe(0);
    expect(state.persistentWillChangeCount).toBe(0);
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __settled: number[] }).__settled.length),
      )
      .toBe(1);
  });

  test('RTL mixed-script greetings stay in one unbroken bidi text run and 320px unbreakable tokens wrap without clipping @scenario:landing-rtl-and-overflow-320', async ({
    page,
  }) => {
    test.setTimeout(90000);
    let welcome = 'سلام John Smith — مرحبا بكم 123!';
    await serveConfig(page, {
      landingHeading: 'greeting',
      customWelcome: welcome,
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const heading = page.locator('main .split-parent');
    await expect(heading).toContainText(welcome, { timeout: 30000 });

    const rtlState = await heading.evaluate((node) => {
      const segments = Array.from(node.querySelectorAll<HTMLElement>('[data-split-segment]'));
      return {
        dir: node.getAttribute('dir'),
        segmentCount: segments.length,
        text: segments[0]?.textContent ?? null,
        childNodeType: segments[0]?.firstChild?.nodeType ?? null,
      };
    });
    expect(rtlState.dir).toBe('auto');
    expect(rtlState.segmentCount).toBe(1);
    expect(rtlState.text).toBe(welcome);
    expect(rtlState.childNodeType).toBe(3);

    // Unbreakable 30-character German word at 320px must wrap inside the viewport without clipping.
    welcome = 'Benachrichtigungseinstellungen';
    await page.unroute('**/api/config');
    await serveConfig(page, {
      landingHeading: 'greeting',
      customWelcome: welcome,
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    await expect(heading).toContainText(welcome, { timeout: 30000 });

    const overflowState = await heading.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        left: rect.left,
        right: rect.right,
      };
    });
    expect(overflowState.scrollWidth).toBeLessThanOrEqual(overflowState.clientWidth);
    expect(overflowState.left).toBeGreaterThanOrEqual(0);
    expect(overflowState.right).toBeLessThanOrEqual(320);
  });

  test('customWelcome strips raw {{user.name}} placeholder when user name and username are blank @scenario:landing-custom-welcome-fallback', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await serveConfig(page, {
      landingHeading: 'greeting',
      customWelcome: 'Welcome back, {{user.name}}!',
    });
    await page.route('**/api/user', async (route) => {
      const response = await route.fetch();
      const user = await response.json();
      await route.fulfill({ response, json: { ...user, name: '', username: '' } });
    });
    await page.route('**/api/auth/refresh', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: body.user ? { ...body, user: { ...body.user, name: '', username: '' } } : body,
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
    const heading = page.locator('main .split-parent .sr-only');
    await expect(heading).toHaveText('Welcome back!', { timeout: 30000 });
  });

  test('landing greeting uses compositor CSS animation without permanent will-change or composer overlap @scenario:landing-stable-geometry', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await serveConfig(page, {
      landingHeading: 'greeting',
      customWelcome: 'Enterprise Analytics Workspace Assistant',
    });
    await page.setViewportSize({ width: 640, height: 480 });
    await page.goto(NEW_CHAT_PATH, { timeout: 15000 });

    const heading = page.locator('main .split-parent');
    await expect(heading).toContainText('Enterprise Analytics Workspace Assistant', {
      timeout: 30000,
    });
    await expect(page.locator(COMPOSER)).toBeVisible({ timeout: 30000 });
    await page.waitForTimeout(400);

    const geometry = await page.evaluate(() => {
      const headingEl = document.querySelector('main .split-parent');
      const composerEl = document.querySelector('form:has(#prompt-textarea)');
      const segments = Array.from(
        document.querySelectorAll('main .split-parent [data-split-segment]'),
      );
      const willChangeCount = segments.filter(
        (el) => getComputedStyle(el).willChange !== 'auto',
      ).length;
      const hRect = headingEl?.getBoundingClientRect();
      const cRect = composerEl?.getBoundingClientRect();
      return {
        willChangeCount,
        headingBottom: hRect?.bottom ?? 0,
        composerTop: cRect?.top ?? 0,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });

    expect(geometry.willChangeCount).toBe(0);
    expect(geometry.headingBottom).toBeLessThanOrEqual(geometry.composerTop);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
  });
});
