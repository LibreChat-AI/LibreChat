import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { getE2EUser } from '../../../setup/user';
import {
  deleteConversations,
  deleteMessagesByConversation,
  seedConversations,
  seedMessages,
} from '../db';
import { messagesView } from '../helpers';

const ROOT_PARENT = '00000000-0000-0000-0000-000000000000';
const ARTIFACT_TEXT = [
  'Here is a scrollable HTML preview artifact:',
  '',
  ':::artifact{identifier="e2e-mobile-sheet" type="text/html" title="SheetPreview.html"}',
  '<main style="font-family:sans-serif;padding:16px">',
  ...Array.from(
    { length: 20 },
    (_, index) => `<section style="padding:12px 0"><h3>Item ${index + 1}</h3></section>`,
  ),
  '</main>',
  ':::',
].join('\n');

/** The pane mounts closed, then fades in while it slides. Its place is final once both have ended. */
async function waitForRest(panel: Locator) {
  await expect
    .poll(() =>
      panel.evaluate((node) => ({
        opacity: getComputedStyle(node).opacity,
        running: node.getAnimations().length,
      })),
    )
    .toEqual({ opacity: '1', running: 0 });
}

async function openMobileArtifact(page: Page, title: string) {
  const conversationId = randomUUID();
  const userEmail = getE2EUser().email;
  await seedConversations(userEmail, [{ conversationId, title, updatedAt: new Date() }]);
  await seedMessages(userEmail, conversationId, [
    {
      messageId: randomUUID(),
      parentMessageId: ROOT_PARENT,
      text: ARTIFACT_TEXT,
      isCreatedByUser: false,
      sender: 'Assistant',
      model: 'mock-model-a',
    },
  ]);

  await page.goto(`/c/${conversationId}`, { timeout: 15000 });
  const trigger = messagesView(page).locator('[data-artifact-trigger]').first();
  await expect(trigger).toBeVisible({ timeout: 15000 });
  await trigger.click();

  const panel = page.locator('#artifact-viewer');
  await expect(panel).toBeVisible({ timeout: 15000 });
  await expect(panel).toHaveAttribute('role', 'dialog');
  await waitForRest(panel);
  return { conversationId, trigger, panel };
}

async function cleanup(conversationId: string) {
  await deleteMessagesByConversation([conversationId]);
  await deleteConversations([conversationId]);
}

async function dragHandle(page: Page, targetY: number, steps = 16, stepDelayMs = 12) {
  const separator = page.locator('#artifact-viewer [role="separator"]');
  await expect(separator).toBeVisible();
  const box = await separator.boundingBox();
  if (box == null) {
    throw new Error('Artifact sheet drag separator has no bounding box');
  }
  const x = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(x, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    const y = startY + ((targetY - startY) * i) / steps;
    await page.mouse.move(x, y);
    if (stepDelayMs > 0) {
      await page.waitForTimeout(stepDelayMs);
    }
  }
}

test.describe('mobile artifact sheet drag and dismissal', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test(
    'drags via compositor transform without per-frame height churn and snaps cleanly across detents ' +
      '@scenario:mobile-artifact-sheet-drag-and-snap',
    async ({ page }) => {
      const { conversationId, panel } = await openMobileArtifact(page, 'Mobile sheet drag');
      try {
        const separator = panel.getByRole('separator');
        await expect(separator).toHaveAttribute('aria-valuenow', '90');

        const initialStyles = await panel.evaluate((node) => {
          const backdrop = node.previousElementSibling as HTMLElement | null;
          const panelCs = getComputedStyle(node);
          const backdropCs = backdrop ? getComputedStyle(backdrop) : null;
          return {
            footerBottom: window.innerHeight,
            panelPadding: [
              panelCs.paddingTop,
              panelCs.paddingRight,
              panelCs.paddingBottom,
              panelCs.paddingLeft,
            ],
            panelTransitionProperty: panelCs.transitionProperty,
            backdropTransitionProperty: backdropCs?.transitionProperty ?? '',
            backdropFilter: backdropCs?.backdropFilter ?? '',
            backdropWillChange: backdropCs?.willChange ?? '',
          };
        });
        expect(initialStyles.panelPadding).toEqual(['0px', '0px', '0px', '0px']);
        expect(initialStyles.panelTransitionProperty).toBe('transform, translate, opacity');
        expect(initialStyles.backdropTransitionProperty).toBe('opacity');
        expect(initialStyles.backdropFilter).toBe('none');
        expect(initialStyles.backdropWillChange).toBe('auto');

        await panel.evaluate((node) => {
          const record = window as unknown as {
            __sheetDragProbe?: { heightMutations: number; midTransform: string };
          };
          let lastHeight = node.style.height;
          record.__sheetDragProbe = { heightMutations: 0, midTransform: '' };
          const observer = new MutationObserver(() => {
            if (node.style.height !== lastHeight) {
              record.__sheetDragProbe!.heightMutations += 1;
              lastHeight = node.style.height;
            }
          });
          observer.observe(node, { attributes: true, attributeFilter: ['style'] });
          (window as unknown as { __stopSheetProbe?: () => void }).__stopSheetProbe = () => {
            record.__sheetDragProbe!.midTransform = node.style.transform;
            observer.disconnect();
          };
        });

        /* Drag deliberately from 90% to ~52% (pause before release so it places at 50% rather than flick-dismissing). */
        await dragHandle(page, 405, 16, 16);
        const midState = await panel.evaluate((node) => {
          const footer = node.querySelector('[role="radiogroup"]')?.parentElement;
          const sep = node.querySelector('[role="separator"]');
          const anims = document
            .getAnimations()
            .map((a) => ('transitionProperty' in a ? String(a.transitionProperty) : 'anim'));
          return {
            transform: node.style.transform,
            valuenowDuringDrag: sep?.getAttribute('aria-valuenow'),
            footerBottom: Math.round(footer?.getBoundingClientRect().bottom ?? -1),
            animatesBackdropFilter: anims.includes('backdrop-filter'),
          };
        });
        expect(midState.transform).toContain('translate3d(');
        expect(midState.valuenowDuringDrag).toBe('90');
        expect(midState.footerBottom).toBeLessThanOrEqual(initialStyles.footerBottom + 2);
        expect(midState.footerBottom).toBeGreaterThanOrEqual(initialStyles.footerBottom - 4);
        expect(midState.animatesBackdropFilter).toBe(false);

        await page.waitForTimeout(120);
        await page.mouse.up();
        await expect(separator).toHaveAttribute('aria-valuenow', '50', { timeout: 2000 });
        await expect.poll(() => panel.evaluate((node) => node.style.transform)).toBe('');

        const probe = await page.evaluate(() => {
          const w = window as unknown as {
            __stopSheetProbe?: () => void;
            __sheetDragProbe?: { heightMutations: number };
          };
          w.__stopSheetProbe?.();
          return w.__sheetDragProbe;
        });
        /* Only promote (1) and settle-restore (1) touch style.height — never per pointermove. */
        expect(probe?.heightMutations ?? 99).toBeLessThanOrEqual(2);

        /* Drag up from 50% to ~98% -> snap to 100%, then back down to 90%. */
        await dragHandle(page, 14, 14, 14);
        await page.waitForTimeout(120);
        await page.mouse.up();
        await expect(separator).toHaveAttribute('aria-valuenow', '100', { timeout: 2000 });

        await dragHandle(page, 120, 10, 14);
        await page.waitForTimeout(120);
        await page.mouse.up();
        await expect(separator).toHaveAttribute('aria-valuenow', '90', { timeout: 2000 });
      } finally {
        await cleanup(conversationId);
      }
    },
  );

  test(
    'restores on cancel, catches mid-close re-grab, and dismisses on downward flick ' +
      '@scenario:mobile-artifact-sheet-flick-and-cancel',
    async ({ page }) => {
      const { conversationId, trigger, panel } = await openMobileArtifact(
        page,
        'Mobile sheet flick and cancel',
      );
      try {
        const separator = panel.getByRole('separator');

        /* 1) pointercancel below 30% must snap back to 90%, never dismiss. */
        await dragHandle(page, 700, 10, 10);
        await separator.evaluate((el) => {
          el.dispatchEvent(
            new PointerEvent('pointercancel', {
              bubbles: true,
              pointerId: 1,
              isPrimary: true,
            }),
          );
        });
        await page.mouse.up();
        await expect(panel).toBeVisible();
        await expect(separator).toHaveAttribute('aria-valuenow', '90', { timeout: 2000 });

        /* 2) Re-grab mid-close cancels dismissal and keeps the sheet open. */
        await page.mouse.move(195, 800);
        await panel.getByRole('button', { name: 'Close', exact: true }).dispatchEvent('click');
        await page.mouse.down();
        await page.mouse.move(195, 220, { steps: 6 });
        await page.waitForTimeout(120);
        await page.mouse.up();
        await page.waitForTimeout(400);
        await expect(panel).toBeVisible();
        await expect
          .poll(() => separator.getAttribute('aria-valuenow'), { timeout: 2000 })
          .toMatch(/^(90|100)$/);

        /* 3) Fast downward flick dismisses and restores focus to the trigger. */
        await dragHandle(page, 460, 4, 8);
        await page.mouse.up();
        await expect(panel).toBeHidden({ timeout: 2000 });
        await expect(trigger).toBeFocused({ timeout: 2000 });
      } finally {
        await cleanup(conversationId);
      }
    },
  );

  test(
    'isolates nav drawer swipe, supports keyboard resize, and honors reduced motion ' +
      '@scenario:mobile-artifact-sheet-scroll-swipe-and-a11y',
    async ({ page }) => {
      const { conversationId, trigger, panel } = await openMobileArtifact(
        page,
        'Mobile sheet a11y',
      );
      try {
        const separator = panel.getByRole('separator');

        /* 1) Touch swipe inside the modal sheet must not open the background navigation drawer. */
        const drawer = page.locator('#mobile-drawer');
        await panel.evaluate((node) => {
          const touch = new Touch({
            identifier: 1,
            target: node,
            clientX: 40,
            clientY: 400,
          });
          node.dispatchEvent(
            new TouchEvent('touchstart', {
              bubbles: true,
              cancelable: true,
              touches: [touch],
              changedTouches: [touch],
            }),
          );
          const moved = new Touch({
            identifier: 1,
            target: node,
            clientX: 260,
            clientY: 400,
          });
          node.dispatchEvent(
            new TouchEvent('touchmove', {
              bubbles: true,
              cancelable: true,
              touches: [moved],
              changedTouches: [moved],
            }),
          );
          node.dispatchEvent(
            new TouchEvent('touchend', {
              bubbles: true,
              cancelable: true,
              touches: [],
              changedTouches: [moved],
            }),
          );
        });
        await expect(drawer).toHaveCSS('visibility', 'hidden');

        /* 2) Keyboard resize and Escape focus restoration. */
        await separator.focus();
        await page.keyboard.press('ArrowDown');
        await expect(separator).toHaveAttribute('aria-valuenow', '80');
        await page.keyboard.press('Home');
        await expect(separator).toHaveAttribute('aria-valuenow', '10');
        await page.keyboard.press('End');
        await expect(separator).toHaveAttribute('aria-valuenow', '100');
        await page.keyboard.press('Escape');
        await expect(panel).toBeHidden({ timeout: 2000 });
        await expect(trigger).toBeFocused({ timeout: 2000 });

        /* 3) Reduced motion disables transition duration and closes without animation delay. */
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await trigger.click();
        await expect(panel).toBeVisible();
        await expect
          .poll(() => panel.evaluate((node) => getComputedStyle(node).transitionDuration))
          .toBe('0s');
        await panel.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(panel).toBeHidden({ timeout: 1000 });
        await expect(trigger).toBeFocused({ timeout: 2000 });
      } finally {
        await cleanup(conversationId);
      }
    },
  );

  test(
    'cleans up across orientation change and desktop breakpoint crossing ' +
      '@scenario:mobile-artifact-sheet-viewport-and-desktop-parity',
    async ({ page }) => {
      const { conversationId, panel } = await openMobileArtifact(
        page,
        'Mobile sheet viewport parity',
      );
      try {
        /* Rotate to landscape phone viewport mid-session and verify clean bounds. */
        await page.setViewportSize({ width: 844, height: 390 });
        await expect(panel).toBeVisible();
        await expect(panel).toHaveAttribute('role', 'dialog');
        const landscapeState = await panel.evaluate((node) => ({
          transform: node.style.transform,
          bottom: Math.round(node.getBoundingClientRect().bottom),
        }));
        expect(landscapeState.transform).toBe('');
        expect(landscapeState.bottom).toBeLessThanOrEqual(392);

        /* Cross above 868px into desktop docked panel and verify full desktop parity. */
        await page.setViewportSize({ width: 1280, height: 800 });
        await expect(panel).toHaveAttribute('role', 'region');
        await expect(page.locator('* + #artifact-viewer')).toHaveCount(0);
        /* The docked panel is a new one, so it opens again. */
        await waitForRest(panel);
        const desktopStyles = await panel.evaluate((node) => {
          const cs = getComputedStyle(node);
          return {
            transitionProperty: cs.transitionProperty,
            transitionDuration: cs.transitionDuration,
            inlineTransform: node.style.transform,
            inlineHeight: node.style.height,
          };
        });
        expect(desktopStyles.transitionProperty).toBe('transform, translate, opacity');
        expect(desktopStyles.transitionDuration).toBe('0.35s');
        expect(desktopStyles.inlineTransform).toBe('');
        expect(desktopStyles.inlineHeight).toBe('');
      } finally {
        await cleanup(conversationId);
      }
    },
  );

  test(
    'keeps artifact and session sheets flush with square fullscreen corners ' +
      '@scenario:mobile-sheet-edge-to-edge-and-fullscreen-corners',
    async ({ page }) => {
      const { conversationId, panel } = await openMobileArtifact(
        page,
        'Mobile sheet framing regression',
      );
      try {
        const separator = panel.getByRole('separator');
        await expect(separator).toHaveAttribute('aria-valuenow', '90');

        const readFrame = () =>
          panel.evaluate((node) => {
            const cs = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            const footer = node.querySelector('[role="radiogroup"]')?.parentElement;
            const footerRect = footer?.getBoundingClientRect();
            const rootSurfaceRadius = getComputedStyle(document.documentElement)
              .getPropertyValue('--theme-surface-radius')
              .trim();
            return {
              padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
              radii: [
                cs.borderTopLeftRadius,
                cs.borderTopRightRadius,
                cs.borderBottomRightRadius,
                cs.borderBottomLeftRadius,
              ],
              borders: [
                cs.borderTopWidth,
                cs.borderRightWidth,
                cs.borderBottomWidth,
                cs.borderLeftWidth,
              ],
              boxShadow: cs.boxShadow,
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              top: Math.round(rect.top),
              bottom: Math.round(rect.bottom),
              footerBottom: Math.round(footerRect?.bottom ?? -1),
              rootSurfaceRadius,
            };
          });

        /* 1) Docked at 90%: flush edge-to-edge, zero padding, rounded top only. */
        const docked = await readFrame();
        expect(docked.padding).toEqual(['0px', '0px', '0px', '0px']);
        expect(docked.left).toBe(0);
        expect(docked.right).toBe(390);
        expect(docked.bottom).toBe(844);
        expect(docked.footerBottom).toBe(844);
        expect(docked.radii[0]).not.toBe('0px');
        expect(docked.radii[0]).toBe(docked.radii[1]);
        expect(docked.radii[2]).toBe('0px');
        expect(docked.radii[3]).toBe('0px');

        /* Code tab stays flush to the sheet width with no outer border gap. */
        await panel.getByRole('radio', { name: 'Code' }).click();
        const codeTab = panel.locator('#artifacts-code');
        await expect(codeTab).toBeVisible();
        const codeRect = await codeTab.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), right: Math.round(r.right) };
        });
        expect(codeRect).toEqual({ left: 0, right: 390 });
        await panel.getByRole('radio', { name: 'Preview' }).click();

        /* 2) High contrast adds a top edge only while docked, no side/bottom border or shadow. */
        await page.evaluate(() => document.documentElement.classList.add('high-contrast'));
        const highContrastDocked = await readFrame();
        expect(parseFloat(highContrastDocked.borders[0])).toBeGreaterThan(0);
        expect(highContrastDocked.borders.slice(1)).toEqual(['0px', '0px', '0px']);
        expect(highContrastDocked.boxShadow).toMatch(
          /^(none|(rgba\(0, 0, 0, 0\) 0px 0px 0px 0px(?:, )?)+)$/,
        );

        /* 3) Full height (100% detent): square corners and no top edge border. */
        await separator.focus();
        await page.keyboard.press('End');
        await expect(separator).toHaveAttribute('aria-valuenow', '100');
        const fullHeight = await readFrame();
        expect(fullHeight.top).toBe(0);
        expect(fullHeight.bottom).toBe(844);
        expect(fullHeight.padding).toEqual(['0px', '0px', '0px', '0px']);
        expect(fullHeight.radii).toEqual(['0px', '0px', '0px', '0px']);
        expect(fullHeight.borders).toEqual(['0px', '0px', '0px', '0px']);

        /* Back down to 90%: top corners return to theme radius. */
        await page.keyboard.press('ArrowDown');
        await expect(separator).toHaveAttribute('aria-valuenow', '90');
        await page.evaluate(() => document.documentElement.classList.remove('high-contrast'));
        const backToDocked = await readFrame();
        expect(backToDocked.radii[0]).not.toBe('0px');
        expect(backToDocked.radii[2]).toBe('0px');
        expect(backToDocked.radii[3]).toBe('0px');

        /* 4) Fullscreen API mode and back: square corners in fullscreen, top rounded on exit. */
        await panel.getByRole('button', { name: 'Enter full screen' }).click();
        await expect(panel.getByRole('button', { name: 'Exit full screen' })).toBeVisible();
        const fullscreen = await readFrame();
        expect(fullscreen.top).toBe(0);
        expect(fullscreen.bottom).toBe(844);
        expect(fullscreen.padding).toEqual(['0px', '0px', '0px', '0px']);
        expect(fullscreen.radii).toEqual(['0px', '0px', '0px', '0px']);

        await panel.getByRole('button', { name: 'Exit full screen' }).click();
        await expect(panel.getByRole('button', { name: 'Enter full screen' })).toBeVisible();
        const afterFullscreen = await readFrame();
        expect(afterFullscreen.radii[0]).not.toBe('0px');
        expect(afterFullscreen.radii[2]).toBe('0px');
        expect(afterFullscreen.radii[3]).toBe('0px');

        /* 5) RTL keeps full width, zero outer padding, and symmetric top corners. */
        await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
        const rtlFrame = await readFrame();
        expect(rtlFrame.left).toBe(0);
        expect(rtlFrame.right).toBe(390);
        expect(rtlFrame.padding).toEqual(['0px', '0px', '0px', '0px']);
        expect(rtlFrame.radii[0]).toBe(rtlFrame.radii[1]);
        await page.evaluate(() => document.documentElement.removeAttribute('dir'));

        /* 6) Close artifact sheet and check mobile session sheet is flush with square corners. */
        await panel.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(panel).toBeHidden({ timeout: 2000 });

        const sessionBtn = page.getByTestId('header-background-tasks-button');
        await expect(sessionBtn).toBeVisible();
        await sessionBtn.click();
        const sessionSheet = page.getByTestId('session-rail');
        await expect(sessionSheet).toBeVisible();
        await expect(sessionSheet).toHaveAttribute('role', 'dialog');

        await expect
          .poll(() =>
            sessionSheet.evaluate((node) => {
              const cs = getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              return {
                padding: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
                radii: [
                  cs.borderTopLeftRadius,
                  cs.borderTopRightRadius,
                  cs.borderBottomRightRadius,
                  cs.borderBottomLeftRadius,
                ],
                left: Math.round(rect.left),
                right: Math.round(rect.right),
                top: Math.round(rect.top),
                bottom: Math.round(rect.bottom),
              };
            }),
          )
          .toEqual({
            padding: ['0px', '0px', '0px', '0px'],
            radii: ['0px', '0px', '0px', '0px'],
            left: 0,
            right: 390,
            top: 0,
            bottom: 844,
          });
      } finally {
        await cleanup(conversationId);
      }
    },
  );
});
