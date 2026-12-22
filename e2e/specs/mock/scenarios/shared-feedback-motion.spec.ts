import { expect, test } from '@playwright/test';
import { FileContext, FileSources } from 'librechat-data-provider';
import type { Locator, Page } from '@playwright/test';
import type { TFile } from 'librechat-data-provider';
import { MOCK_ENDPOINTS, NEW_CHAT_PATH, selectMockEndpoint } from '../helpers';
import { accountButton } from './ui-scale.helpers';

test.use({ serviceWorkers: 'block' });

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const EMPTY_FILE_REASON = 'Empty files are not allowed.';
const LONG_ERROR_REASON =
  'Synthetic upload rejected: payload exceeded the allowed threshold.\n' +
  'Review the attachment details and retry with a smaller file without overflowing the viewport.';
const REPLACEMENT_ERROR_REASON =
  'Second upload failed immediately while the prior toast was active.';

const syntheticFiles: TFile[] = [
  {
    file_id: 'feedback-file-1',
    filename: 'Feedback_Motion_Fixture_1.txt',
    filepath: '/files/feedback-file-1.txt',
    user: 'feedback-motion-user',
    bytes: 2048,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'text/plain',
    usage: 0,
    embedded: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
  {
    file_id: 'feedback-file-2',
    filename: 'Feedback_Motion_Fixture_2.txt',
    filepath: '/files/feedback-file-2.txt',
    user: 'feedback-motion-user',
    bytes: 4096,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    type: 'text/plain',
    usage: 0,
    embedded: false,
    createdAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  },
];

type MotionEvent = {
  kind: 'added' | 'attr';
  role: string | null;
  state: string | null;
  animationName: string;
  animationDuration: string;
  animationTimingFunction: string;
  pointerEvents: string;
  pointerEventsWithInlineAuto: string | null;
  runningAnims: Array<{ name: string | null; dur: number | string | null }>;
};

async function attachComposerFile(
  page: Page,
  file: { name: string; mimeType: string; content: string },
) {
  await page.getByRole('button', { name: 'Attach and tools' }).click();
  const palette = page.getByRole('dialog', { name: 'Attach and tools' });
  const localUpload = palette.getByRole('button', {
    name: /^(From Local Computer|Upload to Provider)$/,
  });
  await expect(localUpload).toBeVisible();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), localUpload.click()]);
  await chooser.setFiles({
    name: file.name,
    mimeType: file.mimeType,
    buffer: Buffer.from(file.content, 'utf8'),
  });
}

async function installDialogMotionObserver(page: Page) {
  await page.evaluate(() => {
    const events: Array<{
      kind: 'added' | 'attr';
      role: string | null;
      state: string | null;
      animationName: string;
      animationDuration: string;
      animationTimingFunction: string;
      pointerEvents: string;
      pointerEventsWithInlineAuto: string | null;
      runningAnims: Array<{ name: string | null; dur: number | string | null }>;
    }> = [];
    (window as unknown as { __dialogMotionEvents: typeof events }).__dialogMotionEvents = events;

    const isTracked = (node: unknown): node is HTMLElement =>
      node instanceof HTMLElement &&
      (node.getAttribute('role') === 'dialog' ||
        node.getAttribute('role') === 'alertdialog' ||
        (node.hasAttribute('data-state') &&
          (node.className.includes('bg-scrim') || node.className.includes('bg-scrim-alert'))));

    const record = (kind: 'added' | 'attr', el: HTMLElement) => {
      const state = el.getAttribute('data-state');
      const cs = getComputedStyle(el);
      let pointerEventsWithInlineAuto: string | null = null;
      if (state === 'closed') {
        const prevInline = el.style.pointerEvents;
        el.style.pointerEvents = 'auto';
        pointerEventsWithInlineAuto = getComputedStyle(el).pointerEvents;
        el.style.pointerEvents = prevInline;
      }
      const runningAnims = document
        .getAnimations()
        .filter((anim) => anim.effect?.target === el)
        .map((anim) => ({
          name: 'animationName' in anim ? (anim as CSSAnimation).animationName : null,
          dur: anim.effect?.getTiming().duration ?? null,
        }));
      events.push({
        kind,
        role: el.getAttribute('role'),
        state,
        animationName: cs.animationName,
        animationDuration: cs.animationDuration,
        animationTimingFunction: cs.animationTimingFunction,
        pointerEvents: cs.pointerEvents,
        pointerEventsWithInlineAuto,
        runningAnims,
      });
    };

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const added of mutation.addedNodes) {
          if (isTracked(added)) {
            record('added', added);
          }
          if (added instanceof HTMLElement) {
            added
              .querySelectorAll('[role="dialog"], [role="alertdialog"], [data-state]')
              .forEach((child) => {
                if (isTracked(child)) {
                  record('added', child);
                }
              });
          }
        }
        if (mutation.type === 'attributes' && isTracked(mutation.target)) {
          record('attr', mutation.target);
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state'],
    });
  });
}

async function readDialogMotionEvents(page: Page): Promise<MotionEvent[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __dialogMotionEvents?: MotionEvent[] }).__dialogMotionEvents ?? [],
  );
}

async function resetDialogMotionEvents(page: Page) {
  await page.evaluate(() => {
    const list = (window as unknown as { __dialogMotionEvents?: MotionEvent[] })
      .__dialogMotionEvents;
    if (list) {
      list.length = 0;
    }
  });
}

async function openShortcutsViaMenu(page: Page): Promise<Locator> {
  const trigger = await accountButton(page);
  await trigger.click();
  const help = page.getByRole('menuitem', { name: /Help/i }).first();
  if (await help.isVisible().catch(() => false)) {
    await help.hover();
    await help.click().catch(() => undefined);
  }
  const shortcutsItem = page.getByRole('menuitem', { name: /Keyboard shortcuts/i }).first();
  await expect(shortcutsItem).toBeVisible({ timeout: 10_000 });
  await shortcutsItem.click();
  const dialog = page.getByRole('dialog', { name: /Keyboard shortcuts/i });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  return dialog;
}

test.describe('shared toast and dialog motion and reduced motion', () => {
  test.setTimeout(90_000);

  test('toast enters without overshoot, exits with ease-out, handles rapid/long triggers, and honors reduced motion @scenario:toast-motion-and-reduced-motion', async ({
    page,
  }) => {
    let uploadAttempt = 0;
    await page.route(/\/api\/files$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      uploadAttempt += 1;
      const message = uploadAttempt === 1 ? LONG_ERROR_REASON : REPLACEMENT_ERROR_REASON;
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ message }),
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[1]);

    await page.evaluate(() => {
      type ToastProbe = {
        openStyle: Record<string, string> | null;
        closeStyle: Record<string, string> | null;
        closeAlertPointerEvents: string | null;
        maxTranslateY: number;
        minTranslateY: number;
        sampledFrames: number;
        openAnimNames: Array<string | null>;
        closeAnimNames: Array<string | null>;
      };
      const probe: ToastProbe = {
        openStyle: null,
        closeStyle: null,
        closeAlertPointerEvents: null,
        maxTranslateY: -Infinity,
        minTranslateY: Infinity,
        sampledFrames: 0,
        openAnimNames: [],
        closeAnimNames: [],
      };
      (window as unknown as { __toastMotionProbe: ToastProbe }).__toastMotionProbe = probe;

      const parseY = (transform: string): number => {
        if (!transform || transform === 'none') return 0;
        const m2 = transform.match(/matrix\(([^)]+)\)/);
        if (m2) return parseFloat(m2[1].split(',')[5]);
        const m3 = transform.match(/matrix3d\(([^)]+)\)/);
        if (m3) return parseFloat(m3[1].split(',')[13]);
        return 0;
      };

      const startSampling = (el: HTMLElement) => {
        const start = performance.now();
        const cs = getComputedStyle(el);
        probe.openStyle = {
          transitionProperty: cs.transitionProperty,
          transitionDuration: cs.transitionDuration,
          transitionTimingFunction: cs.transitionTimingFunction,
          animationName: cs.animationName,
          animationDuration: cs.animationDuration,
          animationTimingFunction: cs.animationTimingFunction,
        };
        probe.openAnimNames = document
          .getAnimations()
          .filter((anim) => anim.effect?.target === el)
          .map((anim) => ('animationName' in anim ? (anim as CSSAnimation).animationName : null));

        const tick = () => {
          if (!el.isConnected || el.getAttribute('data-state') !== 'open') {
            return;
          }
          const y = parseY(getComputedStyle(el).transform);
          probe.maxTranslateY = Math.max(probe.maxTranslateY, y);
          probe.minTranslateY = Math.min(probe.minTranslateY, y);
          probe.sampledFrames += 1;
          if (performance.now() - start < 260) {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      };

      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const added of mutation.addedNodes) {
            if (!(added instanceof HTMLElement)) continue;
            const toastEl = added.matches('.toast-root')
              ? added
              : added.querySelector<HTMLElement>('.toast-root');
            if (toastEl) {
              startSampling(toastEl);
            }
          }
          if (
            mutation.type === 'attributes' &&
            mutation.target instanceof HTMLElement &&
            mutation.target.matches('.toast-root') &&
            mutation.target.getAttribute('data-state') === 'closed'
          ) {
            const cs = getComputedStyle(mutation.target);
            const alert = mutation.target.querySelector<HTMLElement>('.alert-root');
            probe.closeStyle = {
              animationName: cs.animationName,
              animationDuration: cs.animationDuration,
              animationTimingFunction: cs.animationTimingFunction,
              pointerEvents: cs.pointerEvents,
            };
            probe.closeAlertPointerEvents = alert ? getComputedStyle(alert).pointerEvents : null;
            probe.closeAnimNames = document
              .getAnimations()
              .filter((anim) => anim.effect?.target === mutation.target)
              .map((anim) =>
                'animationName' in anim ? (anim as CSSAnimation).animationName : null,
              );
          }
        }
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-state'],
      });
    });

    const toast = page.locator('.toast-root[data-state="open"]');
    await attachComposerFile(page, { name: 'empty.md', mimeType: 'text/markdown', content: '' });
    await expect(toast).toContainText(EMPTY_FILE_REASON);
    await expect(
      page.locator('[role="status"]').filter({ hasText: EMPTY_FILE_REASON }),
    ).toHaveCount(1);
    await page.waitForTimeout(260);

    await toast.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('.toast-root')).toHaveCount(0);

    const normalProbe = await page.evaluate(
      () =>
        (
          window as unknown as {
            __toastMotionProbe: {
              openStyle: Record<string, string> | null;
              closeStyle: Record<string, string> | null;
              closeAlertPointerEvents: string | null;
              maxTranslateY: number;
              minTranslateY: number;
              sampledFrames: number;
              openAnimNames: Array<string | null>;
              closeAnimNames: Array<string | null>;
            };
          }
        ).__toastMotionProbe,
    );

    expect(normalProbe.openStyle?.transitionProperty).toBe('transform, opacity');
    expect(normalProbe.openStyle?.animationName).toBe('toast-open');
    expect(normalProbe.openStyle?.animationDuration).toBe('0.2s');
    expect(normalProbe.openStyle?.animationTimingFunction).toBe(EASE_OUT);
    expect(normalProbe.sampledFrames).toBeGreaterThan(0);
    expect(normalProbe.maxTranslateY).toBeLessThanOrEqual(0.1);
    expect(normalProbe.minTranslateY).toBeGreaterThanOrEqual(-12.5);

    expect(normalProbe.closeStyle?.animationName).toBe('toast-close');
    expect(normalProbe.closeStyle?.animationDuration).toBe('0.15s');
    expect(normalProbe.closeStyle?.animationTimingFunction).toBe(EASE_OUT);
    expect(normalProbe.closeAlertPointerEvents).toBe('none');

    // Long multiline error toast fits cleanly in both desktop and mobile viewports
    await attachComposerFile(page, {
      name: 'first.txt',
      mimeType: 'text/plain',
      content: 'first payload',
    });
    await expect(toast).toContainText('Synthetic upload rejected');
    const viewport = page.viewportSize()!;
    const alertBox = await toast.locator('.alert-root').boundingBox();
    expect(alertBox).not.toBeNull();
    expect(alertBox!.x).toBeGreaterThanOrEqual(0);
    expect(alertBox!.x + alertBox!.width).toBeLessThanOrEqual(viewport.width + 1);

    // Rapid replacement while first toast is still open leaves a single mounted toast with latest message
    await attachComposerFile(page, {
      name: 'second.txt',
      mimeType: 'text/plain',
      content: 'second payload',
    });
    await expect(toast).toContainText(REPLACEMENT_ERROR_REASON);
    await expect(page.locator('.toast-root')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.toast-root')).toHaveCount(0);

    // Reduced motion: zero running animations on open and close, immediate clean unmount
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
      const p = (
        window as unknown as {
          __toastMotionProbe: {
            openStyle: Record<string, string> | null;
            closeStyle: Record<string, string> | null;
            openAnimNames: Array<string | null>;
            closeAnimNames: Array<string | null>;
          };
        }
      ).__toastMotionProbe;
      p.openStyle = null;
      p.closeStyle = null;
      p.openAnimNames = [];
      p.closeAnimNames = [];
    });

    await attachComposerFile(page, { name: 'empty2.md', mimeType: 'text/markdown', content: '' });
    await expect(toast).toContainText(EMPTY_FILE_REASON);
    const reducedOpen = await toast.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        animationName: cs.animationName,
        transitionProperty: cs.transitionProperty,
        running: document.getAnimations().filter((anim) => anim.effect?.target === el).length,
      };
    });
    expect(reducedOpen.animationName).toBe('none');
    expect(reducedOpen.transitionProperty).toBe('none');
    expect(reducedOpen.running).toBe(0);

    await page.keyboard.press('Escape');
    await expect(page.locator('.toast-root')).toHaveCount(0);
  });

  test('OGDialog honors unified enter/exit motion, reduced motion, focus restore, and mid-exit reopen @scenario:og-dialog-motion-and-reduced-motion', async ({
    page,
    isMobile,
  }) => {
    await page.goto(NEW_CHAT_PATH, { timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });
    await installDialogMotionObserver(page);

    // Normal motion: open controlled KeyboardShortcutsDialog (permanently mounted OGDialog)
    const dialog = await openShortcutsViaMenu(page);
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBe('1');

    // Focus stays inside the modal while tabbing
    await page.keyboard.press('Tab');
    const focusInside = await dialog.evaluate((el) => el.contains(document.activeElement));
    expect(focusInside).toBe(true);

    // Close via Escape and verify symmetric 150ms ease-out exit + pointer-events-none on scrim and panel
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBeNull();

    const normalEvents = await readDialogMotionEvents(page);
    const openDialogEvent = normalEvents.find((e) => e.role === 'dialog' && e.state === 'open');
    const closeDialogEvent = normalEvents.find((e) => e.role === 'dialog' && e.state === 'closed');
    const openScrimEvent = normalEvents.find((e) => e.role === null && e.state === 'open');
    const closeScrimEvent = normalEvents.find((e) => e.role === null && e.state === 'closed');

    expect(openDialogEvent?.animationName).toBe('enter');
    expect(openDialogEvent?.animationDuration).toBe('0.2s');
    expect(openDialogEvent?.animationTimingFunction).toBe(EASE_OUT);
    expect(openScrimEvent?.animationName).toBe('enter');
    expect(openScrimEvent?.animationDuration).toBe('0.2s');
    expect(openScrimEvent?.animationTimingFunction).toBe(EASE_OUT);

    expect(closeDialogEvent?.animationName).toBe('exit');
    expect(closeDialogEvent?.animationDuration).toBe('0.15s');
    expect(closeDialogEvent?.animationTimingFunction).toBe(EASE_OUT);
    expect(closeDialogEvent?.pointerEvents).toBe('none');
    expect(closeDialogEvent?.pointerEventsWithInlineAuto).toBe('none');
    expect(closeScrimEvent?.animationName).toBe('exit');
    expect(closeScrimEvent?.animationDuration).toBe('0.15s');
    expect(closeScrimEvent?.animationTimingFunction).toBe(EASE_OUT);
    expect(closeScrimEvent?.pointerEvents).toBe('none');
    expect(closeScrimEvent?.pointerEventsWithInlineAuto).toBe('none');

    // Mid-exit controlled close + reopen interruption (desktop keyboard shortcut toggle mid-exit)
    if (!isMobile) {
      await openShortcutsViaMenu(page);
      await page.waitForTimeout(240);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(45);
      await page.keyboard.press('Control+Shift+/');
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute('data-state', 'open');
      await expect(page.locator('[role="dialog"]')).toHaveCount(1);
      await expect
        .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
        .toBe('1');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }

    // Reduced motion: zero running animations on open and close
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await resetDialogMotionEvents(page);

    await openShortcutsViaMenu(page);
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBe('1');

    const reducedLive = await dialog.evaluate((el) => {
      const scrim = el.previousElementSibling as HTMLElement | null;
      const animsFor = (node: HTMLElement | null) =>
        node ? document.getAnimations().filter((a) => a.effect?.target === node).length : -1;
      return {
        dialogAnimName: getComputedStyle(el).animationName,
        dialogAnims: animsFor(el),
        scrimAnimName: scrim ? getComputedStyle(scrim).animationName : null,
        scrimAnims: animsFor(scrim),
      };
    });
    expect(reducedLive.dialogAnimName).toBe('none');
    expect(reducedLive.dialogAnims).toBe(0);
    expect(reducedLive.scrimAnimName).toBe('none');
    expect(reducedLive.scrimAnims).toBe(0);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBeNull();
  });

  test('AlertDialog runs enter/exit motion, honors reduced motion, preserves layout, nesting, scroll lock, and undo @scenario:alert-dialog-motion-and-nested-overlays', async ({
    page,
    isMobile,
  }) => {
    const trashed = new Set<string>();
    await page.route(/\/api\/files(?:\/|\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/files' && route.request().method() === 'GET') {
        const visibleFiles = syntheticFiles.filter((f) => !trashed.has(f.file_id));
        if (url.searchParams.get('paged') === 'true') {
          await route.fulfill({
            json: {
              files: visibleFiles,
              nextCursor: null,
              total: visibleFiles.length,
              facets: { sources: ['local'], contexts: ['message_attachment'] },
            },
          });
          return;
        }
        await route.fulfill({ json: visibleFiles });
        return;
      }
      if (url.pathname === '/api/files/trash' && route.request().method() === 'POST') {
        const ids: string[] = route.request().postDataJSON().fileIds ?? [];
        ids.forEach((id) => trashed.add(id));
        await route.fulfill({ json: { changed: ids, failed: [] } });
        return;
      }
      if (
        url.pathname === '/api/files/trash/actions/restore' &&
        route.request().method() === 'POST'
      ) {
        const ids: string[] = route.request().postDataJSON().fileIds ?? [];
        ids.forEach((id) => trashed.delete(id));
        await route.fulfill({ json: { changed: ids, failed: [] } });
        return;
      }
      await route.fallback();
    });
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        response,
        json: {
          ...config,
          interface: {
            ...config.interface,
            presets: true,
          },
        },
      });
    });
    await page.route('**/api/presets', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      await route.fulfill({
        json: [
          {
            presetId: 'feedback-preset-1',
            title: 'Feedback Motion Preset',
            endpoint: MOCK_ENDPOINTS[1].label,
            model: MOCK_ENDPOINTS[1].model,
          },
        ],
      });
    });

    await page.goto(NEW_CHAT_PATH, { timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
      timeout: 30_000,
    });
    await installDialogMotionObserver(page);

    // Part A: Nested AlertDialog inside File library OGDialog + mobile/desktop geometry + scroll lock + Undo toast
    const trigger = await accountButton(page);
    await trigger.click();
    await page.getByTestId('nav-files').click();
    const filesDialog = page.getByRole('dialog');
    await expect(filesDialog).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBe('1');

    const firstRow = filesDialog
      .locator('tbody tr')
      .filter({ hasText: syntheticFiles[0].filename });
    await expect(firstRow).toBeVisible({ timeout: 10_000 });
    await firstRow.getByRole('checkbox').click();
    await filesDialog.getByRole('button', { name: 'Delete', exact: true }).click();

    const nestedAlert = page.getByRole('alertdialog');
    await expect(nestedAlert).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBe('2');

    // Verify nested stacking directly above OGDialog and no .fade-in collision
    const stacking = await nestedAlert.evaluate((el) => {
      const scrim = el.previousElementSibling as HTMLElement | null;
      return {
        dialogZ: Number(getComputedStyle(el).zIndex),
        scrimZ: scrim ? Number(getComputedStyle(scrim).zIndex) : 0,
        scrimAnimName: scrim ? getComputedStyle(scrim).animationName : null,
        dialogAnimName: getComputedStyle(el).animationName,
        dialogAnimDur: getComputedStyle(el).animationDuration,
        dialogAnimEase: getComputedStyle(el).animationTimingFunction,
      };
    });
    expect(stacking.scrimZ).toBe(190);
    expect(stacking.dialogZ).toBe(200);
    expect(stacking.scrimAnimName).toBe('enter');
    expect(stacking.dialogAnimName).toBe('enter');
    expect(stacking.dialogAnimDur).toBe('0.2s');
    expect(stacking.dialogAnimEase).toBe(EASE_OUT);

    // Verify preserved geometry: mobile bottom-sheet flush to bottom, desktop centered
    await page.waitForTimeout(240);
    const viewport = page.viewportSize()!;
    const alertBox = await nestedAlert.boundingBox();
    expect(alertBox).not.toBeNull();
    const centerDeltaX = Math.abs(alertBox!.x + alertBox!.width / 2 - viewport.width / 2);
    expect(centerDeltaX).toBeLessThanOrEqual(2);
    if (isMobile) {
      expect(Math.abs(alertBox!.y + alertBox!.height - viewport.height)).toBeLessThanOrEqual(2);
    } else {
      const centerDeltaY = Math.abs(alertBox!.y + alertBox!.height / 2 - viewport.height / 2);
      expect(centerDeltaY).toBeLessThanOrEqual(2);
    }

    // Escape closes only the nested AlertDialog, leaving File library open with scroll lock 1
    await page.keyboard.press('Escape');
    await expect(nestedAlert).toHaveCount(0);
    await expect(filesDialog).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBe('1');

    // Confirm Move to Trash -> Undo toast restores row
    await filesDialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(nestedAlert).toBeVisible();
    await nestedAlert.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(firstRow).toHaveCount(0);
    const undoBtn = filesDialog.getByRole('button', { name: 'Undo' });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(firstRow).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(filesDialog).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.body.getAttribute('data-scroll-locked')))
      .toBeNull();

    // Part B: Controlled AlertDialog (Presets -> Clear all) verifies real exit animation & reduced-motion opt-out
    if (isMobile) {
      const closeSidebar = page.getByRole('button', { name: 'Close sidebar', exact: true });
      if (await closeSidebar.isVisible().catch(() => false)) {
        await closeSidebar.click();
      }
    }
    await resetDialogMotionEvents(page);
    await page.getByRole('button', { name: 'Presets' }).first().click();
    const moreBtn = page.locator('#preset-options-button');
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();
    await page.getByRole('menuitem', { name: /Clear all/i }).click();

    const clearAlert = page.getByRole('alertdialog');
    await expect(clearAlert).toBeVisible();
    await page.waitForTimeout(240);
    await clearAlert.getByRole('button', { name: 'Cancel' }).click();
    await expect(clearAlert).toHaveCount(0);

    const controlledEvents = await readDialogMotionEvents(page);
    const alertOpen = controlledEvents.find((e) => e.role === 'alertdialog' && e.state === 'open');
    const alertClosed = controlledEvents.find(
      (e) => e.role === 'alertdialog' && e.state === 'closed',
    );
    const scrimOpen = controlledEvents.find((e) => e.role === null && e.state === 'open');
    const scrimClosed = controlledEvents.find((e) => e.role === null && e.state === 'closed');

    expect(alertOpen?.animationName).toBe('enter');
    expect(alertOpen?.animationDuration).toBe('0.2s');
    expect(alertOpen?.animationTimingFunction).toBe(EASE_OUT);
    expect(scrimOpen?.animationName).toBe('enter');
    expect(scrimOpen?.animationDuration).toBe('0.2s');
    expect(scrimOpen?.animationTimingFunction).toBe(EASE_OUT);

    expect(alertClosed?.animationName).toBe('exit');
    expect(alertClosed?.animationDuration).toBe('0.15s');
    expect(alertClosed?.animationTimingFunction).toBe(EASE_OUT);
    expect(alertClosed?.pointerEvents).toBe('none');
    expect(alertClosed?.pointerEventsWithInlineAuto).toBe('none');
    expect(scrimClosed?.animationName).toBe('exit');
    expect(scrimClosed?.animationDuration).toBe('0.15s');
    expect(scrimClosed?.animationTimingFunction).toBe(EASE_OUT);
    expect(scrimClosed?.pointerEvents).toBe('none');
    expect(scrimClosed?.pointerEventsWithInlineAuto).toBe('none');

    // Reduced motion: AlertDialog open and close run zero animations and unmount cleanly
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await resetDialogMotionEvents(page);
    const clearAllItem = page.getByRole('menuitem', { name: /Clear all/i });
    if (!(await clearAllItem.isVisible().catch(() => false))) {
      await moreBtn.click();
    }
    await clearAllItem.click();
    await expect(clearAlert).toBeVisible();
    const reducedAlert = await clearAlert.evaluate((el) => {
      const scrim = el.previousElementSibling as HTMLElement | null;
      const animsFor = (node: HTMLElement | null) =>
        node ? document.getAnimations().filter((a) => a.effect?.target === node).length : -1;
      return {
        dialogAnimName: getComputedStyle(el).animationName,
        dialogAnims: animsFor(el),
        scrimAnimName: scrim ? getComputedStyle(scrim).animationName : null,
        scrimAnims: animsFor(scrim),
      };
    });
    expect(reducedAlert.dialogAnimName).toBe('none');
    expect(reducedAlert.dialogAnims).toBe(0);
    expect(reducedAlert.scrimAnimName).toBe('none');
    expect(reducedAlert.scrimAnims).toBe(0);

    await clearAlert.getByRole('button', { name: 'Cancel' }).click();
    await expect(clearAlert).toHaveCount(0);
  });
});
