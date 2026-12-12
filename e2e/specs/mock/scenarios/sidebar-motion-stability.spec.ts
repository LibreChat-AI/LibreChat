import { randomUUID } from 'node:crypto';
import { expect, test } from '../fixtures';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
  withMongo,
} from '../db';
import { openSidebar } from './sidebar';

test.describe.configure({ timeout: 90_000 });

function buildMessages(conversationId: string, count = 24) {
  const messages = [];
  let parentMessageId = '00000000-0000-0000-0000-000000000000';
  const baseTime = Date.now() - count * 10_000;
  for (let i = 0; i < count; i++) {
    const messageId = randomUUID();
    const isCreatedByUser = i % 2 === 0;
    const text = isCreatedByUser
      ? `Turn ${i + 1}: Check sidebar layout stability, resize persistence, and scroll preservation.`
      : `### Response ${i + 1}\n\nParagraph with \`inline code\` and enough prose to wrap across multiple lines when container width changes.\n\n\`\`\`ts\nexport const step${i + 1} = ${i + 1};\n\`\`\``;
    messages.push({
      messageId,
      conversationId,
      parentMessageId,
      sender: isCreatedByUser ? 'User' : 'GPT-4o',
      text,
      isCreatedByUser,
      error: false,
      unfinished: false,
      endpoint: 'openAI',
      model: 'gpt-4o',
      createdAt: new Date(baseTime + i * 2_000),
      updatedAt: new Date(baseTime + i * 2_000),
    });
    parentMessageId = messageId;
  }
  return messages;
}

/** The drawer as the page paints it. */
type DrawerFrame = { x: number; width: number; translate: string; transition: string };

type DrawerProbe = {
  /** Where the drawer was when the finger landed, read before the swipe hook handles the touch. */
  startX: number | null;
  frame: () => DrawerFrame;
  nextFrame: () => Promise<DrawerFrame>;
  closeAtSlideStart: () => Promise<DrawerFrame>;
};

declare global {
  interface Window {
    __drawerProbe?: DrawerProbe;
  }
}

/**
 * Reads the drawer through events the browser raises, so no step waits on a timer the 300ms slide
 * can outrun: `transitionstart` says the slide began, and a painted frame follows each drag move.
 * A driver that is late between the close and the touch cannot move the point either one reads.
 */
const installDrawerProbe = () => {
  const drawer = () => {
    const element = document.getElementById('mobile-drawer');
    if (element == null) {
      throw new Error('The mobile drawer is not mounted');
    }
    return element;
  };
  const probe: DrawerProbe = {
    startX: null,
    frame: () => {
      const { x, width } = drawer().getBoundingClientRect();
      return {
        x,
        width,
        translate: getComputedStyle(drawer()).translate,
        transition: drawer().style.transition,
      };
    },
    nextFrame: () => new Promise((resolve) => requestAnimationFrame(() => resolve(probe.frame()))),
    closeAtSlideStart: () =>
      new Promise((resolve) => {
        probe.startX = null;
        const from = probe.frame().x;
        /** `transitionstart` can fire on the frame before the drawer first moves. */
        const track = () => {
          const frame = probe.frame();
          if (frame.x === from) {
            requestAnimationFrame(track);
            return;
          }
          resolve(frame);
        };
        const onStart = (event: TransitionEvent) => {
          if (event.target !== drawer() || event.propertyName !== 'transform') {
            return;
          }
          drawer().removeEventListener('transitionstart', onStart);
          track();
        };
        drawer().addEventListener('transitionstart', onStart);
        drawer().querySelector<HTMLElement>('[data-testid="close-sidebar-button"]')?.click();
      }),
  };
  document.addEventListener(
    'touchstart',
    () => {
      probe.startX = drawer().getBoundingClientRect().x;
    },
    { capture: true },
  );
  window.__drawerProbe = probe;
};

/** Nothing animates the drawer and the swipe hook has handed its inline transform back. */
const drawerAtRest = ({ open, dir }: { open: boolean; dir: 'ltr' | 'rtl' }) => {
  const drawer = document.getElementById('mobile-drawer');
  if (drawer == null || drawer.style.transform !== '' || drawer.getAnimations().length > 0) {
    return false;
  }
  const { x, width } = drawer.getBoundingClientRect();
  return Math.round(x) === (open ? 0 : width * (dir === 'ltr' ? -1 : 1));
};

test.describe('desktop sidebar and conversation row motion stability', () => {
  test.use({
    viewport: { width: 1440, height: 900 },
    hasTouch: false,
    isMobile: false,
    serviceWorkers: 'block',
  });

  test('desktop sidebar toggle tweens shell width, keyboard toggle stays instant, and imperative drag persists width @scenario:desktop-sidebar-toggle-drag-stability', async ({
    page,
  }) => {
    const convoId = randomUUID();
    const email = getE2EUser().email;
    try {
      await seedConversations(email, [
        { conversationId: convoId, title: 'Heavy desktop motion test', updatedAt: new Date() },
      ]);
      await seedMessages(email, convoId, buildMessages(convoId, 24));

      await page.addInitScript(() => {
        localStorage.setItem('unifiedSidebarExpanded', 'true');
        localStorage.removeItem('side:width');
      });
      await page.goto(`/c/${convoId}`, { timeout: 20_000 });
      await expect(page.locator('.message-render').first()).toBeVisible({ timeout: 30_000 });
      await openSidebar(page);

      // Wait for startup config hydration to enable desktop shell width transitions
      const shell = page.locator('aside[data-sidebar-shell]');
      await expect(shell).not.toHaveAttribute('data-sidebar-transition', 'none');

      const shellSelector =
        '[data-sidebar-shell], [data-sidebar-panel-fade], [data-sidebar-labels], [data-sidebar-navigation-label]';

      const startTransitionCapture = async (selector: string) => {
        await page.evaluate((sel) => {
          const win = window as unknown as {
            __capturedTransitions?: string[];
            __capturedTransitionsCleanup?: () => void;
          };
          win.__capturedTransitionsCleanup?.();
          const started: string[] = [];
          const onRun = (event: TransitionEvent) => {
            if (event.target instanceof Element && event.target.matches(sel)) {
              started.push(event.propertyName);
            }
          };
          document.addEventListener('transitionrun', onRun, true);
          win.__capturedTransitions = started;
          win.__capturedTransitionsCleanup = () => {
            document.removeEventListener('transitionrun', onRun, true);
          };
        }, selector);
      };

      const finishTransitionCapture = async (selector: string) =>
        page.evaluate(async (sel) => {
          const win = window as unknown as {
            __capturedTransitions?: string[];
            __capturedTransitionsCleanup?: () => void;
          };
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          const active = document
            .getAnimations()
            .filter((a) => {
              const target = a.effect && 'target' in a.effect ? a.effect.target : null;
              return target instanceof Element && target.matches(sel);
            })
            .map((a) => (a as CSSTransition).transitionProperty ?? a.constructor.name);
          const recorded = [...(win.__capturedTransitions ?? []), ...active];
          win.__capturedTransitionsCleanup?.();
          delete win.__capturedTransitions;
          delete win.__capturedTransitionsCleanup;
          return recorded;
        }, selector);

      // A click toggle tweens the <aside> width on the drawer's timing. Observe `transitionrun`
      // inside the page before clicking so driver/trace latency cannot outlive the 300ms tween.
      await startTransitionCapture('[data-sidebar-shell]');
      await page.locator('aside [data-testid="close-sidebar-button"]').click();
      await expect(page.locator('aside [data-testid="open-sidebar-button"]')).toBeVisible();
      const clickCloseWidthAnims = (await finishTransitionCapture('[data-sidebar-shell]')).filter(
        (prop) => prop === 'width' || prop === 'min-width' || prop === 'max-width',
      );
      expect(clickCloseWidthAnims).toContain('width');

      await page.locator('aside [data-testid="open-sidebar-button"]').click();
      await expect(page.locator('aside [data-testid="close-sidebar-button"]')).toBeVisible();
      // Let click-open transitions settle so the keyboard-toggle check starts from rest.
      await page.evaluate(async (sel) => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        const active = document.getAnimations().filter((a) => {
          const target = a.effect && 'target' in a.effect ? a.effect.target : null;
          return target instanceof Element && target.matches(sel);
        });
        await Promise.allSettled(active.map((a) => a.finished));
      }, shellSelector);

      // Keyboard toggle (Ctrl+Shift+S) suppresses desktop panel fade and moves focus out of collapsed nav
      const firstRowLink = page.locator('[data-conversation-link]').first();
      await firstRowLink.focus();
      await expect(firstRowLink).toBeFocused();
      await startTransitionCapture(shellSelector);
      await page.keyboard.press('Control+Shift+S');
      await expect(page.locator('aside [data-testid="open-sidebar-button"]')).toBeFocused();
      const kbdShellAnims = await finishTransitionCapture(shellSelector);
      expect(kbdShellAnims).toEqual([]);

      // Reopen via keyboard and verify imperative pointer drag-resize + persistence + keyboard resize
      await page.keyboard.press('Control+Shift+S');
      const separator = page.locator('[role="separator"][aria-label="Resize sidebar"]');
      await expect(separator).toBeVisible();
      const box = await separator.boundingBox();
      expect(box).not.toBeNull();
      const startX = box!.x + box!.width / 2;
      const y = box!.y + box!.height / 2;

      await page.mouse.move(startX, y);
      await page.mouse.down();
      for (let step = 1; step <= 10; step++) {
        await page.mouse.move(startX + step * 10, y);
      }
      // A drag follows the pointer, so the width tween is off while it runs
      await expect(page.locator('aside[data-sidebar-shell]')).toHaveCSS(
        'transition-duration',
        '0s',
      );
      await page.mouse.up();
      await expect
        .poll(async () => Number(await page.evaluate(() => localStorage.getItem('side:width'))))
        .toBeGreaterThan(400);
      expect(await page.evaluate(() => document.body.style.userSelect)).toBe('');

      const persistedWidth = Number(await page.evaluate(() => localStorage.getItem('side:width')));
      await separator.focus();
      await page.keyboard.press('ArrowRight');
      await expect
        .poll(async () => Number(await page.evaluate(() => localStorage.getItem('side:width'))))
        .toBeGreaterThan(persistedWidth);
    } finally {
      await deleteMessagesByConversation([convoId]);
      await deleteConversations([convoId]);
    }
  });

  test('conversation rows avoid hover shift, eliminate rAF marquee mutations, show overflow-only tooltip, and normalize blank titles @scenario:convo-row-no-hover-shift-marquee-tooltip-blank-fallback', async ({
    page,
  }) => {
    const longId = randomUUID();
    const shortId = randomUUID();
    const blankId = randomUUID();
    const pinnedId = randomUUID();
    const ids = [longId, shortId, blankId, pinnedId];
    const email = getE2EUser().email;
    const now = Date.now();
    const longTitle = `Overflowing title ${longId.slice(0, 8)} designed to exceed the sidebar width and verify marquee and tooltip behavior`;
    const shortTitle = `Short ${shortId.slice(0, 6)}`;
    const pinnedTitle = `Pinned overflow ${pinnedId.slice(0, 8)} verifying zero horizontal shift on hover`;

    try {
      await seedConversations(email, [
        { conversationId: longId, title: longTitle, updatedAt: new Date(now) },
        { conversationId: shortId, title: shortTitle, updatedAt: new Date(now - 1_000) },
        { conversationId: blankId, title: '   ', updatedAt: new Date(now - 2_000) },
        {
          conversationId: pinnedId,
          title: pinnedTitle,
          updatedAt: new Date(now - 3_000),
        },
      ]);
      await withMongo((db) =>
        db
          .collection('conversations')
          .updateOne({ conversationId: pinnedId }, { $set: { pinned: true } }),
      );

      await page.addInitScript(() => {
        localStorage.setItem('unifiedSidebarExpanded', 'true');
        localStorage.setItem('side:width', '362');
      });
      await page.goto('/c/new', { timeout: 20_000 });
      await openSidebar(page);

      const longRow = page.locator(`[data-conversation-id="${longId}"]`);
      const shortRow = page.locator(`[data-conversation-id="${shortId}"]`);
      const blankRow = page.locator(`[data-conversation-id="${blankId}"]`);
      const pinnedRow = page
        .locator(`[data-conversation-id="${pinnedId}"]`)
        .filter({ has: page.getByTestId('convo-unpin-button') })
        .first();

      await expect(longRow).toBeVisible({ timeout: 20_000 });
      await expect(blankRow).toBeVisible();
      await expect(pinnedRow).toBeVisible();

      // Blank/whitespace title falls back cleanly in visible text and accessible name
      const blankLink = blankRow.locator('[data-conversation-link]');
      await expect(blankLink).toHaveText('Untitled');
      await expect(blankLink).toHaveAttribute('aria-label', /Untitled/);

      // Measure resting widths and pinned unpin button x-coordinate
      const beforeLongWidth = await longRow
        .locator('[data-conversation-link]')
        .evaluate((el) => el.getBoundingClientRect().width);
      const beforeUnpinX = await pinnedRow
        .getByTestId('convo-unpin-button')
        .evaluate((el) => el.getBoundingClientRect().x);

      // Observe data-title-revealed mutations (must be zero after removing rAF marquee loop)
      await longRow.evaluate((el) => {
        (window as unknown as { __titleMutations: number }).__titleMutations = 0;
        const mo = new MutationObserver(() => {
          (window as unknown as { __titleMutations: number }).__titleMutations += 1;
        });
        mo.observe(el, {
          subtree: true,
          attributes: true,
          attributeFilter: ['data-title-revealed'],
        });
        (window as unknown as { __titleMo?: MutationObserver }).__titleMo = mo;
      });

      // Move pointer onto long row so TooltipAnchor's mouse-movement tracker sees real pointer movement
      const longBox = await longRow.locator('[data-conversation-link]').boundingBox();
      expect(longBox).not.toBeNull();
      await page.mouse.move(longBox!.x + 4, longBox!.y + longBox!.height / 2);
      await page.mouse.move(longBox!.x + 40, longBox!.y + longBox!.height / 2, { steps: 4 });
      await page.waitForTimeout(900);

      const afterLongWidth = await longRow
        .locator('[data-conversation-link]')
        .evaluate((el) => el.getBoundingClientRect().width);
      const mutations = await longRow.evaluate(() => {
        (window as unknown as { __titleMo?: MutationObserver }).__titleMo?.disconnect();
        return (window as unknown as { __titleMutations: number }).__titleMutations;
      });

      expect(Math.abs(afterLongWidth - beforeLongWidth)).toBeLessThanOrEqual(0.5);
      expect(mutations).toBe(0);
      await expect(page.getByRole('tooltip')).toContainText(longTitle);

      // Pinned row hover keeps unpin control stationary (0px layout shift)
      await pinnedRow.hover();
      await page.waitForTimeout(100);
      const afterUnpinX = await pinnedRow
        .getByTestId('convo-unpin-button')
        .evaluate((el) => el.getBoundingClientRect().x);
      expect(Math.abs(afterUnpinX - beforeUnpinX)).toBeLessThanOrEqual(0.5);

      // Short title must NOT open a tooltip on hover
      const shortBox = await shortRow.locator('[data-conversation-link]').boundingBox();
      expect(shortBox).not.toBeNull();
      await page.mouse.move(shortBox!.x + 4, shortBox!.y + shortBox!.height / 2);
      await page.mouse.move(shortBox!.x + 30, shortBox!.y + shortBox!.height / 2, { steps: 3 });
      await page.waitForTimeout(700);
      await expect(page.getByRole('tooltip')).toHaveCount(0);

      // Action trigger stays focusable and opens the menu
      const menuTrigger = longRow.getByRole('button', { name: 'Conversation Menu Options' });
      await longRow.hover();
      await menuTrigger.focus();
      await expect(menuTrigger).toBeFocused();
      await menuTrigger.click();
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
    } finally {
      await deleteConversations(ids);
    }
  });
});

test.describe('mobile drawer interruption and transform-only motion', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  });

  test('mobile drawer transitions transform-only and can be caught mid-slide in LTR and RTL @scenario:mobile-drawer-mid-slide-catch-and-transform-only', async ({
    page,
    context,
  }) => {
    const convoId = randomUUID();
    const email = getE2EUser().email;
    try {
      await seedConversations(email, [
        { conversationId: convoId, title: 'Mobile mid-slide catch test', updatedAt: new Date() },
      ]);
      await seedMessages(email, convoId, buildMessages(convoId, 20));

      await page.addInitScript(() => {
        localStorage.setItem('unifiedSidebarExpanded', 'false');
      });
      await page.goto(`/c/${convoId}`, { timeout: 20_000 });
      await expect(page.locator('.message-render').first()).toBeVisible({ timeout: 30_000 });
      await page.evaluate(installDrawerProbe);

      const cdp = await context.newCDPSession(page);
      try {
        for (const dir of ['ltr', 'rtl'] as const) {
          await page.evaluate((d) => document.documentElement.setAttribute('dir', d), dir);
          await page.getByTestId('header-open-sidebar-button').click();
          await expect(page.locator('#mobile-drawer')).not.toHaveAttribute('inert');
          await page.waitForFunction(drawerAtRest, { open: true, dir });

          // Close and read the drawer as the browser starts the slide: transform-only, no
          // standalone CSS translate double-offset, and already on its way between the edges
          const slide = await page.evaluate(() => window.__drawerProbe!.closeAtSlideStart());
          expect(slide.translate).toBe('none');
          expect(slide.transition).toContain('transform');
          expect(slide.transition).not.toContain('width');
          if (dir === 'ltr') {
            expect(slide.x).toBeGreaterThan(-slide.width);
            expect(slide.x).toBeLessThan(0);
          } else {
            expect(slide.x).toBeGreaterThan(0);
            expect(slide.x).toBeLessThan(slide.width);
          }

          // Catch it with a real CDP touch and drag back toward open, one painted frame per move
          const steps = 8;
          const stride = 28;
          const startX = dir === 'ltr' ? 80 : 310;
          const stepDelta = dir === 'ltr' ? stride : -stride;
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: startX, y: 400, id: 1 }],
          });
          const drag: DrawerFrame[] = [];
          for (let step = 1; step <= steps; step++) {
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: startX + step * stepDelta, y: 400, id: 1 }],
            });
            drag.push(await page.evaluate(() => window.__drawerProbe!.nextFrame()));
          }
          // The drawer owns no transition while a finger drags it, and follows that finger from
          // wherever it was caught, with no jump
          expect(drag.map((frame) => frame.transition)).toEqual(Array(steps).fill('none'));
          const caughtAt = await page.evaluate(() => window.__drawerProbe!.startX);
          expect(caughtAt).not.toBeNull();
          drag.forEach((frame, index) => {
            const travel = (index + 1) * stride;
            const from = caughtAt ?? Number.NaN;
            const expected =
              dir === 'ltr' ? Math.min(0, from + travel) : Math.max(0, from - travel);
            expect(Math.abs(frame.x - expected)).toBeLessThanOrEqual(1);
          });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

          // Drawer settled back open (x === 0, not inert)
          await expect(page.locator('#mobile-drawer')).not.toHaveAttribute('inert');
          await page.waitForFunction(drawerAtRest, { open: true, dir });

          // Close cleanly before next direction
          await page.locator('#mobile-drawer [data-testid="close-sidebar-button"]').click();
          await expect(page.locator('#mobile-drawer')).toHaveCSS('visibility', 'hidden');
        }
      } finally {
        await cdp.detach();
      }
    } finally {
      await deleteMessagesByConversation([convoId]);
      await deleteConversations([convoId]);
    }
  });
});
