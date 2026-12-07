import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';

test.use({ reducedMotion: 'no-preference' });

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 768;

interface IconMotionProbeTarget {
  tag: string;
  subtree: boolean;
  childList: boolean;
  attributes: boolean;
}

interface IconMotionProbeEntry {
  connected: boolean;
  hasGlobalSubtree: boolean;
  watchedWakeups: number;
  targets: IconMotionProbeTarget[];
}

interface ActiveSvgAnimation {
  playState: string;
  playbackRate: number;
  duration: number | string | null;
  props: string[];
}

const INSTALL_OBSERVER_PROBE = () => {
  const OriginalMO = window.MutationObserver;
  const entries: Array<{
    isIconMotion: boolean;
    targets: Array<{ node: Node; options: MutationObserverInit }>;
    watchedWakeups: number;
  }> = [];
  let watched: Node[] = [];

  (
    window as unknown as {
      __iconMotionProbe: {
        watch: (roots: Node[]) => void;
        snapshot: () => IconMotionProbeEntry[];
      };
    }
  ).__iconMotionProbe = {
    /** Counts only callbacks carrying a record from inside `roots`; unrelated app mutations
     *  elsewhere (a portal mounting on body, a sibling re-render) may legitimately wake an
     *  ancestor-chain observer and must not be mistaken for the watched DOM reaching it. */
    watch(roots) {
      watched = roots;
      for (const entry of entries) {
        entry.watchedWakeups = 0;
      }
    },
    snapshot() {
      return entries
        .filter((entry) => entry.isIconMotion)
        .map((entry) => ({
          connected: entry.targets.length > 0,
          hasGlobalSubtree: entry.targets.some(
            ({ node, options }) =>
              (node === document.documentElement || node === document.body) &&
              Boolean(options.subtree),
          ),
          watchedWakeups: entry.watchedWakeups,
          targets: entry.targets.map(({ node, options }) => ({
            tag: node.nodeName,
            subtree: Boolean(options.subtree),
            childList: Boolean(options.childList),
            attributes: Boolean(options.attributes),
          })),
        }));
    },
  };

  window.MutationObserver = class TrackedMutationObserver {
    private readonly entry: (typeof entries)[number];
    private readonly inner: MutationObserver;

    constructor(callback: MutationCallback) {
      const entry = { isIconMotion: false, targets: [], watchedWakeups: 0 };
      this.entry = entry;
      entries.push(entry);
      this.inner = new OriginalMO((records, observer) => {
        if (records.some(({ target }) => watched.some((root) => root.contains(target)))) {
          entry.watchedWakeups += 1;
        }
        callback(records, observer);
      });
    }

    observe(target: Node, options?: MutationObserverInit) {
      if (
        options?.attributeFilter?.includes('data-icon-motion-scope') ||
        options?.attributeFilter?.includes('data-icon-motion')
      ) {
        this.entry.isIconMotion = true;
      }
      this.entry.targets.push({ node: target, options: { ...options } });
      return this.inner.observe(target, options);
    }

    disconnect() {
      this.entry.targets = [];
      return this.inner.disconnect();
    }

    takeRecords() {
      return this.inner.takeRecords();
    }
  };
};

async function openVisibleSidebar(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 20000 });
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
    timeout: 30000,
  });

  if (isPhone(page)) {
    const drawer = page.locator('#mobile-drawer');
    if (!(await drawer.getByTestId('close-sidebar-button').isVisible())) {
      await page.getByTestId('header-open-sidebar-button').click();
    }
    await expect(drawer.getByTestId('close-sidebar-button')).toBeVisible();
    await expect(drawer).not.toHaveAttribute('inert');
    return {
      newChat: drawer.getByTestId('nav-new-chat-fab'),
      toggle: drawer.getByTestId('close-sidebar-button'),
      account: drawer.getByTestId('nav-user'),
    };
  }

  const opener = page.getByTestId('open-sidebar-button');
  if (await opener.isVisible()) {
    await opener.click();
  }
  const toggle = page.getByTestId('close-sidebar-button');
  await expect(toggle).toBeVisible();
  return {
    newChat: page.getByTestId('new-chat-button'),
    toggle,
    account: page.getByTestId('nav-user'),
  };
}

async function svgAnimationsOf(locator: Locator): Promise<ActiveSvgAnimation[]> {
  return locator.evaluate((host) =>
    document
      .getAnimations()
      .filter((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        return target != null && host.contains(target) && target.closest('svg') != null;
      })
      .map((animation) => {
        const effect = animation.effect as KeyframeEffect | null;
        const timing = effect?.getTiming();
        const props = new Set<string>();
        for (const frame of effect?.getKeyframes() ?? []) {
          for (const key of Object.keys(frame)) {
            if (!['offset', 'computedOffset', 'easing', 'composite'].includes(key)) {
              props.add(key);
            }
          }
        }
        return {
          playState: animation.playState,
          playbackRate: animation.playbackRate,
          duration: timing?.duration ?? null,
          props: [...props].sort(),
        };
      }),
  );
}

async function observerSnapshot(page: Page): Promise<IconMotionProbeEntry[]> {
  return page.evaluate(() =>
    (
      window as unknown as {
        __iconMotionProbe: { snapshot: () => IconMotionProbeEntry[] };
      }
    ).__iconMotionProbe.snapshot(),
  );
}

async function hasFineHover(page: Page): Promise<boolean> {
  return page.evaluate(() => window.matchMedia('(hover: hover) and (pointer: fine)').matches);
}

test.describe('IconMotion rendering cost, keyboard, and touch behavior', () => {
  test('scopes observers away from documentElement during streaming and simplifies SVG recipes @scenario:icon-motion-scoped-observer-streaming', async ({
    page,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { newChat, toggle, account } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);

    if (!fine) {
      await newChat.evaluate((el) => {
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
        el.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', button: 0 }),
        );
      });
      expect(await svgAnimationsOf(newChat)).toEqual([]);
      expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);
      return;
    }

    await newChat.hover();
    await expect.poll(async () => (await svgAnimationsOf(newChat)).length).toBeGreaterThan(0);
    const writingAnims = await svgAnimationsOf(newChat);
    for (const anim of writingAnims) {
      expect(anim.props).not.toContain('transformOrigin');
      expect(anim.props).not.toContain('transformBox');
      expect(anim.props).not.toContain('strokeDashoffset');
    }

    // Never attach a global subtree observer to html or body.
    const activeEntries = (await observerSnapshot(page)).filter((entry) => entry.connected);
    expect(activeEntries.length).toBeGreaterThan(0);
    expect(activeEntries.some((entry) => entry.hasGlobalSubtree)).toBe(false);

    // Wait for the returnsToRest writing gesture to settle; animations and observer disconnect automatically.
    await expect
      .poll(async () => (await svgAnimationsOf(newChat)).length, { timeout: 3000 })
      .toBe(0);
    await expect
      .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
      .toBe(0);

    // Hold a non-resting toggle hover across synthetic streaming mutations inside <main>.
    await toggle.hover();
    await expect.poll(async () => (await svgAnimationsOf(toggle)).length).toBeGreaterThan(0);
    const toggleAnims = await svgAnimationsOf(toggle);
    expect(toggleAnims[0].props).toEqual(['transform']);
    await page.evaluate(async () => {
      const main = document.querySelector('main');
      if (!main) {
        throw new Error('Streaming target <main> is missing');
      }
      const host = document.createElement('div');
      (
        window as unknown as { __iconMotionProbe: { watch: (roots: Node[]) => void } }
      ).__iconMotionProbe.watch([main, host]);
      main.appendChild(host);
      for (let i = 0; i < 40; i++) {
        const span = document.createElement('span');
        span.setAttribute('data-lc-fade', '');
        span.textContent = `token-${i} `;
        host.appendChild(span);
      }
      host.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const afterStream = (await observerSnapshot(page)).filter((entry) => entry.connected);
    expect(afterStream.length).toBeGreaterThan(0);
    expect(afterStream.some((entry) => entry.hasGlobalSubtree)).toBe(false);
    expect(afterStream.reduce((sum, entry) => sum + entry.watchedWakeups, 0)).toBe(0);

    // Positive control: a mutation inside the hovered toggle does reach its observer.
    await toggle.evaluate(async (button) => {
      (
        window as unknown as { __iconMotionProbe: { watch: (roots: Node[]) => void } }
      ).__iconMotionProbe.watch([button]);
      button.appendChild(document.createElement('span')).remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const afterControl = (await observerSnapshot(page)).filter((entry) => entry.connected);
    expect(afterControl.reduce((sum, entry) => sum + entry.watchedWakeups, 0)).toBeGreaterThan(0);

    // Verify simplified Account menu Log out icon animates only transform (no SVG d morph).
    await page.mouse.move(900, 450);
    await account.click();
    const logoutItem = page.getByRole('menuitem', { name: /log out/i });
    await expect(logoutItem).toBeVisible();
    await logoutItem.hover();
    await expect.poll(async () => (await svgAnimationsOf(logoutItem)).length).toBeGreaterThan(0);
    const logoutAnims = await svgAnimationsOf(logoutItem);
    for (const anim of logoutAnims) {
      expect(anim.props).toEqual(['transform']);
    }
    await page.keyboard.press('Escape');
  });

  test('keeps keyboard focus feedback and activation static apart from hover @scenario:icon-motion-keyboard-and-focus-apart-from-hover', async ({
    page,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { newChat, toggle } = await openVisibleSidebar(page);

    await page.mouse.move(isPhone(page) ? 350 : 900, 450);
    await expect
      .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
      .toBe(0);

    await (isPhone(page) ? toggle : newChat).focus();
    await page.keyboard.press('Tab');
    const activeTarget = isPhone(page) ? page.locator(':focus') : toggle;
    await expect(activeTarget).toBeFocused();
    const focusInfo = await activeTarget.evaluate((el) => ({
      focusVisible: el.matches(':focus-visible'),
      ariaLabel: el.getAttribute('aria-label'),
      box: el.getBoundingClientRect().toJSON(),
    }));
    expect(focusInfo.focusVisible).toBe(true);
    expect(focusInfo.box.width).toBeGreaterThanOrEqual(32);
    expect(focusInfo.box.height).toBeGreaterThanOrEqual(32);
    expect(await svgAnimationsOf(activeTarget)).toEqual([]);
    expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);

    // Keyboard activation toggles the sidebar cleanly with zero IconMotion animations.
    await toggle.focus();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Enter');
    if (isPhone(page)) {
      await expect(page.locator('#mobile-drawer')).toHaveCSS('visibility', 'hidden');
    } else {
      const opener = page.getByTestId('open-sidebar-button');
      await expect(opener).toBeVisible();
      await expect(opener).toHaveAttribute('aria-expanded', 'false');
      expect(await svgAnimationsOf(opener)).toEqual([]);
      await opener.focus();
      await page.keyboard.press('Space');
      await expect(page.getByTestId('close-sidebar-button')).toBeVisible();
    }
  });

  test('runs hover choreography with rapid reversal on fine pointers while staying static on touch @scenario:icon-motion-fine-pointer-vs-touch', async ({
    page,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { newChat } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);

    // Touch pointerover and pointerdown must never start IconMotion on any device.
    await newChat.evaluate((el) => {
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
      el.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', button: 0 }),
      );
    });
    expect(await svgAnimationsOf(newChat)).toEqual([]);
    expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);

    if (!fine) {
      // Synthetic mouse pointerover on a coarse/no-hover viewport stays static too.
      await newChat.evaluate((el) => {
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(await svgAnimationsOf(newChat)).toEqual([]);
      return;
    }

    // Keep the pointer events and WAAPI sampling in the same browser task sequence.
    const motion = await newChat.evaluate(async (host) => {
      const animations = () =>
        host.getAnimations({ subtree: true }).filter((animation) => {
          const target = (animation.effect as KeyframeEffect | null)?.target;
          return target?.closest('svg') != null;
        });
      const pointer = (type: 'pointerover' | 'pointerout') =>
        host.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
      const ready = (items: Animation[]) => Promise.all(items.map((item) => item.ready));

      pointer('pointerover');
      const entering = animations();
      await ready(entering);
      const forward = entering.map((animation) => ({
        rate: animation.playbackRate,
        duration: animation.effect?.getTiming().duration,
      }));

      // Exit at a known in-flight position, not after a wall-clock delay on the runner.
      for (const animation of entering) {
        animation.currentTime = 140;
      }
      pointer('pointerout');
      const reversing = animations();
      await ready(reversing);
      const reverse = animations().map((animation) => ({
        original: entering.includes(animation),
        backwards: animation.playbackRate < 0,
      }));

      pointer('pointerover');
      await ready(animations());
      const reentry = animations().map((animation) => ({
        original: reversing.includes(animation),
        rate: animation.playbackRate,
      }));
      return { forward, reverse, reentry };
    });

    expect(motion.forward).toEqual(Array(2).fill({ rate: 1, duration: 720 }));
    expect(motion.reverse).toEqual(Array(2).fill({ original: true, backwards: true }));
    expect(motion.reentry).toEqual(Array(2).fill({ original: true, rate: 1 }));
  });

  test('honors reduced motion, portal unmount and revisit, disabled state, and WAAPI-unavailable fallback @scenario:icon-motion-lifecycle-reduced-motion-and-waapi-fallback', async ({
    page,
    browser,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { newChat, account } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);

    // 1) Reduced motion suppresses hover motion.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (fine) {
      await newChat.hover();
    }
    expect(await svgAnimationsOf(newChat)).toEqual([]);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // 2) Portal unmount & revisit + disabled icon cancellation (desktop fine pointer).
    if (fine) {
      await page.mouse.move(900, 450);
      await account.click();
      const settingsItem = page.getByTestId('nav-settings');
      await expect(settingsItem).toBeVisible();
      await settingsItem.hover();
      await expect
        .poll(async () => (await svgAnimationsOf(settingsItem)).length)
        .toBeGreaterThan(0);

      // Closing the menu unmounts the portal and disconnects the observer immediately.
      await page.keyboard.press('Escape');
      await expect(settingsItem).toBeHidden();
      await expect
        .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
        .toBe(0);

      // Reopening the portaled menu animates Settings cleanly on revisit.
      await account.click();
      await expect(settingsItem).toBeVisible();
      await settingsItem.hover();
      await expect
        .poll(async () => (await svgAnimationsOf(settingsItem)).length)
        .toBeGreaterThan(0);
      await page.keyboard.press('Escape');

      // Disabling a control mid-hover cancels its animations and disconnects its observer.
      await page.mouse.move(900, 450);
      await newChat.hover();
      await expect.poll(async () => (await svgAnimationsOf(newChat)).length).toBeGreaterThan(0);
      await newChat.evaluate((el) => el.setAttribute('aria-disabled', 'true'));
      await expect.poll(async () => (await svgAnimationsOf(newChat)).length).toBe(0);
      await expect
        .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
        .toBe(0);
      await newChat.evaluate((el) => el.removeAttribute('aria-disabled'));
    }

    // 3) WAAPI-unavailable fallback: zero errors, static icons intact, ink path hidden, ARIA & hit box preserved.
    const origin = new URL(page.url()).origin;
    const fallbackContext = await browser.newContext({
      baseURL: origin,
      viewport: page.viewportSize() ?? { width: 1280, height: 800 },
      hasTouch: isPhone(page),
      storageState: await page.context().storageState(),
      ignoreHTTPSErrors: true,
    });
    const errors: string[] = [];
    try {
      await fallbackContext.addInitScript(() => {
        delete (Element.prototype as { animate?: unknown }).animate;
      });
      const fallbackPage = await fallbackContext.newPage();
      fallbackPage.on('pageerror', (err) => errors.push(err.message));
      const { newChat: fallbackNewChat } = await openVisibleSidebar(fallbackPage);
      if (await hasFineHover(fallbackPage)) {
        await fallbackNewChat.hover();
      }
      const fallbackInfo = await fallbackNewChat.evaluate((btn) => {
        const svg = btn.querySelector('svg');
        const ink = svg?.querySelector('[data-part="ink"]');
        return {
          hasAnimate: typeof Element.prototype.animate === 'function',
          ariaLabel: btn.getAttribute('aria-label'),
          btnBox: btn.getBoundingClientRect().toJSON(),
          svgBox: svg?.getBoundingClientRect().toJSON() ?? null,
          inkOpacity: ink ? getComputedStyle(ink).opacity : null,
        };
      });
      expect(fallbackInfo.hasAnimate).toBe(false);
      expect(fallbackInfo.ariaLabel).toBeTruthy();
      expect(fallbackInfo.btnBox.width).toBeGreaterThanOrEqual(32);
      expect(fallbackInfo.btnBox.height).toBeGreaterThanOrEqual(32);
      expect(fallbackInfo.svgBox?.width).toBeGreaterThan(0);
      expect(fallbackInfo.inkOpacity).toBe('0');
      expect(errors).toEqual([]);
    } finally {
      await fallbackContext.close();
    }
  });
});
