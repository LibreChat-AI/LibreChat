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

/** Opens the account menu, the surface the WAAPI controller still animates. */
async function openAccountMenu(page: Page, account: Locator) {
  await account.click();
  const settings = page.getByTestId('nav-settings');
  await expect(settings).toBeVisible();
  return { settings, logout: page.getByRole('menuitem', { name: /log out/i }) };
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
    const { account } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);
    const { logout } = await openAccountMenu(page, account);

    if (!fine) {
      await logout.evaluate((el) => {
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
      });
      expect(await svgAnimationsOf(logout)).toEqual([]);
      expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);
      return;
    }

    // The log out arrow animates only transform (no SVG d morph).
    await logout.hover();
    await expect.poll(async () => (await svgAnimationsOf(logout)).length).toBeGreaterThan(0);
    for (const anim of await svgAnimationsOf(logout)) {
      expect(anim.props).toEqual(['transform']);
    }

    // Never attach a global subtree observer to html or body, and streaming mutations inside
    // <main> never wake the hovered control's observer while its gesture runs.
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

    // Positive control: a mutation inside the hovered item does reach its observer.
    await logout.evaluate(async (item) => {
      (
        window as unknown as { __iconMotionProbe: { watch: (roots: Node[]) => void } }
      ).__iconMotionProbe.watch([item]);
      item.appendChild(document.createElement('span')).remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const afterControl = (await observerSnapshot(page)).filter((entry) => entry.connected);
    expect(afterControl.reduce((sum, entry) => sum + entry.watchedWakeups, 0)).toBeGreaterThan(0);

    // The gesture returns to rest and its observer disconnects on its own.
    await expect
      .poll(async () => (await svgAnimationsOf(logout)).length, { timeout: 3000 })
      .toBe(0);
    await expect
      .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
      .toBe(0);
    await page.keyboard.press('Escape');
  });

  test('keeps keyboard focus feedback and activation static apart from hover @scenario:icon-motion-keyboard-and-focus-apart-from-hover', async ({
    page,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { account } = await openVisibleSidebar(page);

    await page.mouse.move(isPhone(page) ? 350 : 900, 450);
    await account.focus();
    await page.keyboard.press('Enter');
    const settings = page.getByTestId('nav-settings');
    await expect(settings).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('role')))
      .toBe('menuitem');
    const focused = page.locator(':focus');
    expect(await focused.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
    expect(await svgAnimationsOf(focused)).toEqual([]);

    await page.keyboard.press('ArrowDown');
    expect(await svgAnimationsOf(page.locator(':focus'))).toEqual([]);
    expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);
    await page.keyboard.press('Escape');
  });

  test('runs hover choreography with rapid reversal on fine pointers while staying static on touch @scenario:icon-motion-fine-pointer-vs-touch', async ({
    page,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { account } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);
    const { logout } = await openAccountMenu(page, account);

    // Touch pointerover and pointerdown must never start IconMotion on any device.
    await logout.evaluate((el) => {
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
      el.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', button: 0 }),
      );
    });
    expect(await svgAnimationsOf(logout)).toEqual([]);
    expect((await observerSnapshot(page)).filter((entry) => entry.connected)).toEqual([]);

    if (!fine) {
      // Synthetic mouse pointerover on a coarse/no-hover viewport stays static too.
      await logout.evaluate((el) => {
        el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      });
      expect(await svgAnimationsOf(logout)).toEqual([]);
      return;
    }

    // Keep the pointer events and WAAPI sampling in the same browser task sequence.
    const motion = await logout.evaluate(async (host) => {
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

    expect(motion.forward).toEqual(Array(2).fill({ rate: 1, duration: 950 }));
    expect(motion.reverse).toEqual(Array(2).fill({ original: true, backwards: true }));
    expect(motion.reentry).toEqual(Array(2).fill({ original: true, rate: 1 }));
  });

  test('honors reduced motion, portal unmount and revisit, disabled state, and WAAPI-unavailable fallback @scenario:icon-motion-lifecycle-reduced-motion-and-waapi-fallback', async ({
    page,
    browser,
  }) => {
    await page.addInitScript(INSTALL_OBSERVER_PROBE);
    const { account } = await openVisibleSidebar(page);
    const fine = await hasFineHover(page);

    if (fine) {
      // 1) Reduced motion suppresses hover motion.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const { settings } = await openAccountMenu(page, account);
      await settings.hover();
      expect(await svgAnimationsOf(settings)).toEqual([]);
      await page.keyboard.press('Escape');
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      // 2) Closing the menu unmounts the portal and disconnects the observer immediately.
      await page.mouse.move(900, 450);
      await openAccountMenu(page, account);
      await settings.hover();
      await expect.poll(async () => (await svgAnimationsOf(settings)).length).toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      await expect(settings).toBeHidden();
      await expect
        .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
        .toBe(0);

      // Reopening the portaled menu animates Settings cleanly on revisit.
      await page.mouse.move(900, 450);
      await openAccountMenu(page, account);
      await settings.hover();
      await expect.poll(async () => (await svgAnimationsOf(settings)).length).toBeGreaterThan(0);

      // Disabling a control mid-hover cancels its animations and disconnects its observer.
      await settings.evaluate((el) => el.setAttribute('aria-disabled', 'true'));
      await expect.poll(async () => (await svgAnimationsOf(settings)).length).toBe(0);
      await expect
        .poll(async () => (await observerSnapshot(page)).filter((e) => e.connected).length)
        .toBe(0);
      await settings.evaluate((el) => el.removeAttribute('aria-disabled'));
      await page.keyboard.press('Escape');
    }

    // 3) WAAPI-unavailable fallback: zero errors, static icons intact, ARIA and hit box preserved.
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
      const { account: fallbackAccount } = await openVisibleSidebar(fallbackPage);
      const { settings } = await openAccountMenu(fallbackPage, fallbackAccount);
      if (await hasFineHover(fallbackPage)) {
        await settings.hover();
      }
      const fallbackInfo = await settings.evaluate((item) => {
        const svg = item.querySelector('svg');
        return {
          hasAnimate: typeof Element.prototype.animate === 'function',
          name: item.textContent?.trim(),
          svgBox: svg?.getBoundingClientRect().toJSON() ?? null,
        };
      });
      expect(fallbackInfo.hasAnimate).toBe(false);
      expect(fallbackInfo.name).toBeTruthy();
      expect(fallbackInfo.svgBox?.width).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      await fallbackContext.close();
    }
  });
});

test.describe('Sidebar icon motion', () => {
  test('moves glyph parts on hover without layout shift, stays still with reduced motion, and plays activation only on a change @scenario:icon-motion-sidebar-css', async ({
    page,
  }) => {
    await openVisibleSidebar(page);
    test.skip(!(await hasFineHover(page)), 'Hover motion is fine-pointer only.');

    const chats = page.getByTestId('nav-panel-conversations');
    const part = chats.locator('svg > :nth-child(1)');
    const box = await chats.boundingBox();
    const transformOf = () => part.evaluate((el) => getComputedStyle(el).transform);
    /** At rest, a glyph part has no transform or only the identity matrix the hover rule resolves to. */
    const rest = /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/;

    // 1) Hover moves the front bubble on the compositor and leaves the control where it was.
    await chats.hover();
    await expect.poll(transformOf).not.toBe('none');
    expect(await chats.boundingBox()).toEqual(box);
    const props = await chats.evaluate((host) =>
      host
        .getAnimations({ subtree: true })
        .map((animation) => (animation as CSSTransition).transitionProperty),
    );
    expect(props.every((prop) => prop === 'transform' || prop === 'opacity')).toBe(true);
    await page.mouse.move(900, 450);
    await expect.poll(transformOf).toMatch(rest);

    // 2) Reduced motion keeps the glyph at rest: hover starts no transition and moves nothing.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await chats.hover();
    expect(await chats.evaluate((host) => host.getAnimations({ subtree: true }).length)).toBe(0);
    expect(await transformOf()).toMatch(rest);
    await page.mouse.move(900, 450);
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // 3) Becoming the current section plays the one-shot once; mounting current never does.
    const prompts = page.getByTestId('nav-panel-prompts');
    const seen = await prompts.evaluate(async (button) => {
      const svg = button.querySelector('svg');
      const values: Array<string | null> = [];
      const observer = new MutationObserver(() =>
        values.push(svg?.getAttribute('data-sidebar-icon-pulse') ?? null),
      );
      if (svg) {
        observer.observe(svg, { attributeFilter: ['data-sidebar-icon-pulse'] });
      }
      (button as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 600));
      observer.disconnect();
      return { values, final: svg?.getAttribute('data-sidebar-icon-pulse') ?? null };
    });
    expect(seen.values).toContain('active');
    expect(seen.final).toBeNull();

    await page.addInitScript(() => {
      const pulses: string[] = [];
      (window as unknown as { __pulses: string[] }).__pulses = pulses;
      new MutationObserver((records) => {
        for (const record of records) {
          pulses.push((record.target as Element).getAttribute('class') ?? '');
        }
      }).observe(document, { subtree: true, attributeFilter: ['data-sidebar-icon-pulse'] });
    });
    await openVisibleSidebar(page);
    await page.waitForTimeout(600);
    expect(
      await page.evaluate(() => (window as unknown as { __pulses: string[] }).__pulses),
    ).toEqual([]);
  });
});
