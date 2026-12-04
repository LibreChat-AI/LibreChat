import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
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
        await page.waitForTimeout(350);

        const initialStyles = await panel.evaluate((node) => {
          const backdrop = node.previousElementSibling as HTMLElement | null;
          const panelCs = getComputedStyle(node);
          const backdropCs = backdrop ? getComputedStyle(backdrop) : null;
          return {
            panelTransitionProperty: panelCs.transitionProperty,
            backdropTransitionProperty: backdropCs?.transitionProperty ?? '',
            backdropFilter: backdropCs?.backdropFilter ?? '',
            backdropWillChange: backdropCs?.willChange ?? '',
          };
        });
        expect(initialStyles.panelTransitionProperty).toBe('transform, translate, opacity');
        expect(initialStyles.backdropTransitionProperty).toBe('opacity');
        expect(initialStyles.backdropFilter).toBe('blur(4px)');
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
        expect(midState.footerBottom).toBeLessThanOrEqual(846);
        expect(midState.footerBottom).toBeGreaterThanOrEqual(840);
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
        await page.waitForTimeout(350);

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
        await panel.getByRole('button', { name: 'Close', exact: true }).click();
        await page.waitForTimeout(30);
        const box = await panel.boundingBox();
        expect(box).not.toBeNull();
        const grabX = box!.x + box!.width / 2;
        const grabY = Math.min(Math.max(box!.y + 200, 320), 780);
        await page.mouse.move(grabX, grabY);
        await page.mouse.down();
        await page.mouse.move(grabX, 100, { steps: 8 });
        await page.waitForTimeout(120);
        await page.mouse.up();
        await page.waitForTimeout(400);
        await expect(panel).toBeVisible();
        await expect(separator).toHaveAttribute('aria-valuenow', '90', { timeout: 2000 });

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
        await page.waitForTimeout(350);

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
        await page.waitForTimeout(350);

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
});
