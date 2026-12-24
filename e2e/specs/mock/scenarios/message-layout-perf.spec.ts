import { randomUUID } from 'crypto';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import {
  deleteMessagesByConversation,
  deleteConversations,
  seedConversations,
  seedMessages,
} from '../db';
import {
  selectMockEndpoint,
  MOCK_ENDPOINTS,
  messagesView,
  replyPrompt,
  sendMessage,
  replyText,
} from '../helpers';
import { closeSettingsButton, openAppearanceSettings } from './ui-scale.helpers';
import { getE2EUser } from '../../../setup/user';

const ROOT = '00000000-0000-0000-0000-000000000000';
const DENSE_TURNS = 36;
const SPARSE_TURNS = 5;
const BRANCH_COUNT = 11;

type Direction = 'ltr' | 'rtl';

async function seedThread(turns: number, label: string): Promise<string> {
  const conversationId = randomUUID();
  const { email } = getE2EUser();
  await seedConversations(email, [
    { conversationId, title: `Layout ${label}`, updatedAt: new Date() },
  ]);
  let parentMessageId = ROOT;
  const messages = Array.from({ length: turns }, (_, index) => {
    const messageId = randomUUID();
    const isCreatedByUser = index % 2 === 0;
    const message = {
      messageId,
      parentMessageId,
      text: `Turn ${index + 1} ${label}`,
      isCreatedByUser,
      sender: isCreatedByUser ? 'User' : 'Mock Provider A',
    };
    parentMessageId = messageId;
    return message;
  });
  await seedMessages(email, conversationId, messages);
  return conversationId;
}

/** One question with `BRANCH_COUNT` assistant replies, plus `BRANCH_COUNT` user branches at root. */
async function seedBranchedThread(label: string): Promise<string> {
  const conversationId = randomUUID();
  const { email } = getE2EUser();
  await seedConversations(email, [
    { conversationId, title: `Branches ${label}`, updatedAt: new Date() },
  ]);
  const questions = Array.from({ length: BRANCH_COUNT }, (_, index) => ({
    messageId: randomUUID(),
    parentMessageId: ROOT,
    text: `Question branch ${index + 1} ${label}`,
    isCreatedByUser: true,
    sender: 'User',
  }));
  const activeQuestionId = questions[questions.length - 1].messageId;
  const replies = Array.from({ length: BRANCH_COUNT }, (_, index) => ({
    messageId: randomUUID(),
    parentMessageId: activeQuestionId,
    text: `Reply branch ${index + 1} ${label}`,
    isCreatedByUser: false,
    sender: 'Mock Provider A',
  }));
  await seedMessages(email, conversationId, [...questions, ...replies]);
  return conversationId;
}

/** Pins `document.documentElement.dir` against the app's language sync observer. */
async function setDirection(page: Page, dir: Direction) {
  await page.evaluate((value) => {
    const root = document.documentElement;
    const state = window as unknown as { __e2eDirPin?: MutationObserver };
    state.__e2eDirPin?.disconnect();
    root.dir = value;
    const pin = new MutationObserver(() => {
      if (root.dir !== value) {
        root.dir = value;
      }
    });
    pin.observe(root, { attributes: true, attributeFilter: ['dir'] });
    state.__e2eDirPin = pin;
  }, dir);
  await expect(page.locator('html')).toHaveAttribute('dir', dir);
}

async function waitFrames(page: Page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) {
            resolve();
          } else {
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      }),
    count,
  );
}

/**
 * Verifies transform-only rib magnification, bounded updates, anchor-edge stability,
 * leave transition cleanup, and rapid leave/re-entry interruption for the navigation rail.
 */
async function assertRailHover(page: Page, dir: Direction, expectedCount: number) {
  const rail = page.getByRole('navigation', { name: 'Message navigation' });
  await expect(rail).toBeVisible({ timeout: 15_000 });

  const ribs = rail.locator(
    'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"])',
  );
  await expect(ribs).toHaveCount(expectedCount, { timeout: 15_000 });
  await waitFrames(page, 3);

  const baseline = await rail.evaluate((nav, direction) => {
    const buttons = Array.from(
      nav.querySelectorAll<HTMLButtonElement>(
        'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"])',
      ),
    );
    const col = buttons[0]?.parentElement;
    if (!col) {
      throw new Error('navigation rail column not found');
    }
    const colRect = col.getBoundingClientRect();
    const items = buttons.map((btn, index) => {
      const span = btn.querySelector('span') as HTMLElement;
      const btnRect = btn.getBoundingClientRect();
      const spanRect = span.getBoundingClientRect();
      return {
        index,
        btnTop: btnRect.top,
        btnHeight: btnRect.height,
        btnCenterX: btnRect.left + btnRect.width / 2,
        btnCenterY: btnRect.top + btnRect.height / 2,
        styleW: span.style.width,
        styleH: span.style.height,
        anchorEdge: direction === 'rtl' ? spanRect.left : spanRect.right,
        visible: btnRect.top >= colRect.top + 6 && btnRect.bottom <= colRect.bottom - 6,
      };
    });
    const visible = items.filter((item) => item.visible);
    const target = visible[Math.floor(visible.length / 2)] ?? items[Math.floor(items.length / 2)];
    return {
      items,
      target,
    };
  }, dir);

  /** Sweep over the visible portion of the rail and settle on the middle visible rib. */
  /** Only the marks take the pointer. The rest of the column lies over text, and leaves it to it. */
  const { btnCenterX: targetX, btnCenterY: targetY } = baseline.target;
  await page.mouse.move(targetX, targetY - 18);
  await waitFrames(page, 2);
  await page.mouse.move(targetX, targetY);
  await waitFrames(page, 3);

  const hoverCheck = await rail.evaluate(
    (nav, { direction, base }) => {
      const buttons = Array.from(
        nav.querySelectorAll<HTMLButtonElement>(
          'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"])',
        ),
      );
      let widthMutated = 0;
      let heightMutated = 0;
      let transformCount = 0;
      let maxBtnTopDrift = 0;
      let maxAnchorDrift = 0;
      let maxHeightOverflow = 0;
      let targetVisualWidth = 0;

      buttons.forEach((btn, i) => {
        const span = btn.querySelector('span') as HTMLElement;
        const btnRect = btn.getBoundingClientRect();
        const spanRect = span.getBoundingClientRect();
        const orig = base.items[i];
        if (span.style.width !== orig.styleW) {
          widthMutated += 1;
        }
        if (span.style.height !== orig.styleH) {
          heightMutated += 1;
        }
        if (span.style.transform.includes('scale(')) {
          transformCount += 1;
        }
        maxBtnTopDrift = Math.max(maxBtnTopDrift, Math.abs(btnRect.top - orig.btnTop));
        const edge = direction === 'rtl' ? spanRect.left : spanRect.right;
        maxAnchorDrift = Math.max(maxAnchorDrift, Math.abs(edge - orig.anchorEdge));
        maxHeightOverflow = Math.max(maxHeightOverflow, spanRect.height - btnRect.height);
        if (i === base.target.index) {
          targetVisualWidth = spanRect.width;
        }
      });

      return {
        widthMutated,
        heightMutated,
        transformCount,
        maxBtnTopDrift,
        maxAnchorDrift,
        maxHeightOverflow,
        targetVisualWidth,
      };
    },
    { direction: dir, base: baseline },
  );

  expect(hoverCheck.widthMutated).toBe(0);
  expect(hoverCheck.heightMutated).toBe(0);
  expect(hoverCheck.transformCount).toBeGreaterThan(0);
  if (expectedCount >= DENSE_TURNS) {
    expect(hoverCheck.transformCount).toBeLessThan(16);
  }
  expect(hoverCheck.maxBtnTopDrift).toBeLessThanOrEqual(0.5);
  expect(hoverCheck.maxAnchorDrift).toBeLessThanOrEqual(0.5);
  expect(hoverCheck.maxHeightOverflow).toBeLessThanOrEqual(0.5);
  expect(hoverCheck.targetVisualWidth).toBeGreaterThan(28);

  /** Move off the rail and inspect in-flight CSS transitions: transform only, bounded count. */
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await waitFrames(page, 1);

  const leaveCheck = await rail.evaluate((nav) => {
    const spans = new Set(
      Array.from(
        nav.querySelectorAll<HTMLElement>(
          'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"]) span',
        ),
      ),
    );
    const props = new Set<string>();
    let animCount = 0;
    for (const anim of document.getAnimations()) {
      const target = (anim.effect as KeyframeEffect | null)?.target as HTMLElement | null;
      if (target && spans.has(target)) {
        animCount += 1;
        const prop = (anim as CSSTransition).transitionProperty;
        if (prop) {
          props.add(prop);
        }
      }
    }
    return { animCount, props: Array.from(props) };
  });

  expect(leaveCheck.props).not.toContain('width');
  expect(leaveCheck.props).not.toContain('height');
  if (expectedCount >= DENSE_TURNS) {
    expect(leaveCheck.animCount).toBeLessThan(16);
  }

  /** Re-enter mid-leave: magnification resumes cleanly without stalling. */
  await page.mouse.move(targetX, targetY);
  await waitFrames(page, 2);
  const reenterTransform = await ribs
    .nth(baseline.target.index)
    .locator('span')
    .evaluate((span: HTMLElement) => span.style.transform);
  expect(reenterTransform).toContain('scale(');

  /** Final leave settles with zero residual inline transforms or transitions. */
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await expect
    .poll(async () =>
      rail.evaluate((nav) => {
        const spans = Array.from(
          nav.querySelectorAll<HTMLElement>(
            'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"]) span',
          ),
        );
        return spans.every((span) => span.style.transform === '' && span.style.transition === '');
      }),
    )
    .toBe(true);
}

test.describe('message row full-width toggle and streaming', () => {
  let conversationIds: string[] = [];

  test.afterEach(async () => {
    if (conversationIds.length === 0) {
      return;
    }
    await deleteMessagesByConversation(conversationIds);
    await deleteConversations(conversationIds);
    conversationIds = [];
  });

  test('toggles full-width immediately without animating max-width on message rows @scenario:message-row-full-width-instant', async ({
    page,
  }) => {
    const label = `ap06-${Date.now().toString(36)}`;
    const conversationId = await seedThread(DENSE_TURNS, label);
    conversationIds.push(conversationId);

    await page.goto(`/c/${conversationId}`, { timeout: 15_000 });
    const thread = page.locator(`[data-conversation-id="${conversationId}"]`);
    const rows = thread.locator('.message-render');
    await expect(rows).toHaveCount(DENSE_TURNS, { timeout: 15_000 });

    const latest = thread.getByText(`Turn ${DENSE_TURNS} ${label}`, { exact: true });
    await expect(latest).toBeInViewport();

    const baseline = await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll<HTMLElement>('.message-render'));
      const transitionsWithMaxWidth = elements.filter((el) =>
        getComputedStyle(el).transitionProperty.includes('max-width'),
      ).length;
      const last = elements[elements.length - 1];
      const rect = last.getBoundingClientRect();
      const maxWidth = getComputedStyle(last).maxWidth;
      const parent = last.parentElement;
      const parentStyle = parent ? getComputedStyle(parent) : null;
      const parentInnerWidth =
        parent && parentStyle
          ? parent.getBoundingClientRect().width -
            parseFloat(parentStyle.paddingLeft) -
            parseFloat(parentStyle.paddingRight)
          : 0;
      const hasReadingCap = maxWidth !== 'none' && maxWidth !== '100%';
      return {
        transitionsWithMaxWidth,
        width: rect.width,
        maxWidth,
        canWiden: hasReadingCap && parentInnerWidth > rect.width + 4,
      };
    });
    expect(baseline.transitionsWithMaxWidth).toBe(0);

    /** Capture any `max-width` transition triggered on `.message-render` rows across toggles. */
    await page.evaluate(() => {
      const state = window as unknown as {
        __rowMaxWidthTransitions?: number;
        __rowTransitionListener?: (event: TransitionEvent) => void;
      };
      if (state.__rowTransitionListener) {
        document.removeEventListener('transitionrun', state.__rowTransitionListener, true);
      }
      state.__rowMaxWidthTransitions = 0;
      const listener = (event: TransitionEvent) => {
        const target = event.target as HTMLElement | null;
        if (event.propertyName === 'max-width' && target?.classList.contains('message-render')) {
          state.__rowMaxWidthTransitions = (state.__rowMaxWidthTransitions ?? 0) + 1;
        }
      };
      state.__rowTransitionListener = listener;
      document.addEventListener('transitionrun', listener, true);
    });

    await openAppearanceSettings(page);
    const toggle = page.locator('#maximizeChatSpace');
    await toggle.scrollIntoViewIfNeeded();
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await waitFrames(page, 3);

    const activeRowMaxWidthAnims = await page.evaluate(
      () =>
        document.getAnimations().filter((anim) => {
          const target = (anim.effect as KeyframeEffect | null)?.target as HTMLElement | null;
          return (
            target?.classList.contains('message-render') === true &&
            (anim as CSSTransition).transitionProperty === 'max-width'
          );
        }).length,
    );
    expect(activeRowMaxWidthAnims).toBe(0);
    await closeSettingsButton(page).click();

    await expect(rows.last()).toHaveClass(/max-w-full/);
    const widened = await rows.last().evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      maxWidth: getComputedStyle(el).maxWidth,
    }));
    expect(widened.maxWidth).toBe('100%');
    if (baseline.canWiden) {
      expect(widened.width).toBeGreaterThan(baseline.width);
    }

    /** Toggle back off: width returns immediately and latest turn stays in view. */
    await openAppearanceSettings(page);
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await waitFrames(page, 3);
    await closeSettingsButton(page).click();
    if ((page.viewportSize()?.width ?? 1280) < 768) {
      const closeSidebar = page.getByRole('button', { name: 'Close sidebar', exact: true });
      if (await closeSidebar.isVisible().catch(() => false)) {
        await closeSidebar.click();
      }
    }

    const restored = await rows.last().evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      maxWidth: getComputedStyle(el).maxWidth,
    }));
    expect(restored.maxWidth).toBe(baseline.maxWidth);
    expect(Math.abs(restored.width - baseline.width)).toBeLessThanOrEqual(1);
    await expect(latest).toBeInViewport();

    /** Stream a new reply to confirm live transcript updates stay free of max-width transitions. */
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const streamLabel = randomUUID().slice(0, 8);
    await sendMessage(page, replyPrompt(streamLabel));
    const reply = thread.getByText(replyText(streamLabel));
    await expect(reply).toBeVisible({ timeout: 30_000 });
    await expect(reply).toBeInViewport();

    const totalRowTransitions = await page.evaluate(() => {
      const state = window as unknown as {
        __rowMaxWidthTransitions?: number;
        __rowTransitionListener?: (event: TransitionEvent) => void;
      };
      if (state.__rowTransitionListener) {
        document.removeEventListener('transitionrun', state.__rowTransitionListener, true);
      }
      return state.__rowMaxWidthTransitions ?? 0;
    });
    expect(totalRowTransitions).toBe(0);
  });
});

test.describe('navigation rail transform magnification', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  let conversationIds: string[] = [];

  test.afterEach(async () => {
    if (conversationIds.length === 0) {
      return;
    }
    await deleteMessagesByConversation(conversationIds);
    await deleteConversations(conversationIds);
    conversationIds = [];
  });

  test('magnifies ribs via transform across dense, sparse, RTL, scaled, keyboard, and reduced-motion states @scenario:message-nav-transform-magnify', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const label = `ap07-${Date.now().toString(36)}`;
    const denseId = await seedThread(DENSE_TURNS, `${label}-dense`);
    const sparseId = await seedThread(SPARSE_TURNS, `${label}-sparse`);
    conversationIds.push(denseId, sparseId);

    /** Dense LTR at 1x scale. */
    await page.goto(`/c/${denseId}`, { timeout: 15_000 });
    const denseThread = page.locator(`[data-conversation-id="${denseId}"]`);
    await expect(denseThread.locator('.message-render')).toHaveCount(DENSE_TURNS, {
      timeout: 15_000,
    });
    await assertRailHover(page, 'ltr', DENSE_TURNS);

    /** Selection and roving keyboard navigation remain intact. */
    const rail = page.getByRole('navigation', { name: 'Message navigation' });
    await rail.getByRole('button', { name: 'Scroll to top' }).click();
    await expect(denseThread.getByText(`Turn 1 ${label}-dense`, { exact: true })).toBeInViewport();

    await page.keyboard.press('Shift+Alt+KeyM');
    const focusedInsideRail = await rail.evaluate((nav) => nav.contains(document.activeElement));
    expect(focusedInsideRail).toBe(true);
    await page.keyboard.press('ArrowDown');
    const rovingCount = await rail.evaluate(
      (nav) =>
        nav.querySelectorAll(
          'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"])[tabindex="0"]',
        ).length,
    );
    expect(rovingCount).toBe(1);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(
      denseThread.getByText(`Turn ${DENSE_TURNS} ${label}-dense`, { exact: true }),
    ).toBeInViewport();

    /** Dense RTL preserves left-edge anchor and transform-only hover. */
    await setDirection(page, 'rtl');
    await assertRailHover(page, 'rtl', DENSE_TURNS);
    await setDirection(page, 'ltr');

    /** Dense 1.25x UI scale keeps magnified ribs within row bounds. */
    await page.evaluate(() => {
      window.localStorage.setItem('uiScale', JSON.stringify(1.25));
    });
    await page.reload({ timeout: 15_000 });
    await expect(denseThread.locator('.message-render')).toHaveCount(DENSE_TURNS, {
      timeout: 15_000,
    });
    await assertRailHover(page, 'ltr', DENSE_TURNS);

    /** Reduced motion suppresses rib scaling and leave animations while keeping preview and jump. */
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const visibleTarget = await rail.evaluate((nav) => {
      const buttons = Array.from(
        nav.querySelectorAll<HTMLButtonElement>(
          'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"])',
        ),
      );
      const col = buttons[0]?.parentElement;
      if (!col) {
        return null;
      }
      const colRect = col.getBoundingClientRect();
      const visible = buttons.filter((btn) => {
        const r = btn.getBoundingClientRect();
        return r.top >= colRect.top + 6 && r.bottom <= colRect.bottom - 6;
      });
      const pick = visible[Math.floor(visible.length / 2)] ?? buttons[buttons.length - 1];
      const rect = pick.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    expect(visibleTarget).not.toBeNull();
    await page.mouse.move(visibleTarget!.x, visibleTarget!.y);
    await expect(page.getByRole('tooltip')).toBeVisible({ timeout: 5_000 });
    const reducedTransforms = await rail.evaluate((nav) => {
      const spans = Array.from(
        nav.querySelectorAll<HTMLElement>(
          'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"]) span',
        ),
      );
      return spans.filter((span) => span.style.transform !== '').length;
    });
    expect(reducedTransforms).toBe(0);
    await page.mouse.move(640, 400);
    await waitFrames(page, 2);
    const reducedLeaveAnims = await rail.evaluate((nav) => {
      const spans = new Set(
        Array.from(
          nav.querySelectorAll<HTMLElement>(
            'button[data-msg-id]:not([data-msg-id="messages-start"]):not([data-msg-id="messages-end"]) span',
          ),
        ),
      );
      return document.getAnimations().filter((anim) => {
        const target = (anim.effect as KeyframeEffect | null)?.target as HTMLElement | null;
        return target != null && spans.has(target);
      }).length;
    });
    expect(reducedLeaveAnims).toBe(0);
    await rail.getByRole('button', { name: 'Scroll to top' }).click();
    await expect(denseThread.getByText(`Turn 1 ${label}-dense`, { exact: true })).toBeInViewport();

    /** Reset media/scale and verify sparse rail (5 turns). */
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      window.localStorage.setItem('uiScale', JSON.stringify(1));
    });
    await page.goto(`/c/${sparseId}`, { timeout: 15_000 });
    await expect(page.locator(`[data-conversation-id="${sparseId}"] .message-render`)).toHaveCount(
      SPARSE_TURNS,
      { timeout: 15_000 },
    );
    await assertRailHover(page, 'ltr', SPARSE_TURNS);
  });
});

test.describe('sibling switch width stability across digit boundaries', () => {
  let conversationIds: string[] = [];

  test.afterEach(async () => {
    if (conversationIds.length === 0) {
      return;
    }
    await deleteMessagesByConversation(conversationIds);
    await deleteConversations(conversationIds);
    conversationIds = [];
  });

  async function measureControls(row: Locator) {
    const nav = row.getByRole('navigation', { name: 'Sibling message navigation' });
    const status = nav.locator('[role="status"]');
    const nextBtn = nav.getByRole('button', { name: 'Next sibling message' });
    const copyBtn = row.getByRole('button', { name: 'Copy to clipboard' });
    await expect(nav).toBeVisible();
    await expect(nextBtn).toBeVisible();
    await expect(copyBtn).toBeVisible();
    const [text, navBox, nextBox, copyBox] = await Promise.all([
      status.innerText(),
      nav.boundingBox(),
      nextBtn.boundingBox(),
      copyBtn.boundingBox(),
    ]);
    expect(navBox).not.toBeNull();
    expect(nextBox).not.toBeNull();
    expect(copyBox).not.toBeNull();
    return {
      text: text.trim(),
      navW: navBox!.width,
      nextX: nextBox!.x,
      copyX: copyBox!.x,
    };
  }

  test('keeps next arrow and trailing action buttons stationary when stepping from 11 to 9 and back @scenario:sibling-switch-stable-width', async ({
    page,
  }) => {
    const label = `ls013-${Date.now().toString(36)}`;
    const conversationId = await seedBranchedThread(label);
    conversationIds.push(conversationId);

    await page.goto(`/c/${conversationId}`, { timeout: 15_000 });

    const replyRow = (branch: number) =>
      messagesView(page)
        .locator('.message-render')
        .filter({ hasText: `Reply branch ${branch} ${label}` })
        .last();

    /** LTR: step 11 / 11 -> 10 / 11 -> 9 / 11 -> 8 / 11 and back to 10 / 11. */
    let row = replyRow(11);
    await expect(row).toBeVisible({ timeout: 15_000 });
    const ltrBase = await measureControls(row);
    expect(ltrBase.text).toBe('11 / 11');

    for (const target of [10, 9, 8]) {
      await row.getByRole('button', { name: 'Previous sibling message' }).click();
      row = replyRow(target);
      await expect(row).toBeVisible();
      const snap = await measureControls(row);
      expect(snap.text).toBe(`${target} / 11`);
      expect(Math.abs(snap.navW - ltrBase.navW)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(snap.nextX - ltrBase.nextX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(snap.copyX - ltrBase.copyX)).toBeLessThanOrEqual(0.5);
    }

    for (const target of [9, 10]) {
      await row.getByRole('button', { name: 'Next sibling message' }).click();
      row = replyRow(target);
      await expect(row).toBeVisible();
      const snap = await measureControls(row);
      expect(snap.text).toBe(`${target} / 11`);
      expect(Math.abs(snap.navW - ltrBase.navW)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(snap.nextX - ltrBase.nextX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(snap.copyX - ltrBase.copyX)).toBeLessThanOrEqual(0.5);
    }

    /** RTL: step 10 / 11 -> 9 / 11 -> 10 / 11 and verify controls stay locked. */
    await setDirection(page, 'rtl');
    const rtlBase = await measureControls(row);
    expect(rtlBase.text).toBe('10 / 11');

    await row.getByRole('button', { name: 'Previous sibling message' }).click();
    row = replyRow(9);
    await expect(row).toBeVisible();
    const rtlNine = await measureControls(row);
    expect(rtlNine.text).toBe('9 / 11');
    expect(Math.abs(rtlNine.navW - rtlBase.navW)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(rtlNine.nextX - rtlBase.nextX)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(rtlNine.copyX - rtlBase.copyX)).toBeLessThanOrEqual(0.5);

    await row.getByRole('button', { name: 'Next sibling message' }).click();
    row = replyRow(10);
    await expect(row).toBeVisible();
    const rtlTen = await measureControls(row);
    expect(rtlTen.text).toBe('10 / 11');
    expect(Math.abs(rtlTen.navW - rtlBase.navW)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(rtlTen.nextX - rtlBase.nextX)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(rtlTen.copyX - rtlBase.copyX)).toBeLessThanOrEqual(0.5);

    /** User-side right-aligned sibling switch (`siblingsLast`) also stays fixed from 11 to 9. */
    await setDirection(page, 'ltr');
    const questionRow = (branch: number) =>
      messagesView(page)
        .locator('.message-render')
        .filter({ hasText: `Question branch ${branch} ${label}` })
        .last();
    let userRow = questionRow(11);
    const measureNav = async (target: Locator) => {
      const nav = target.getByRole('navigation', { name: 'Sibling message navigation' });
      const status = nav.locator('[role="status"]');
      const nextBtn = nav.getByRole('button', { name: 'Next sibling message' });
      await expect(nav).toBeVisible();
      const [text, navBox, nextBox] = await Promise.all([
        status.innerText(),
        nav.boundingBox(),
        nextBtn.boundingBox(),
      ]);
      expect(navBox).not.toBeNull();
      expect(nextBox).not.toBeNull();
      return { text: text.trim(), navW: navBox!.width, nextX: nextBox!.x };
    };
    const userBase = await measureNav(userRow);
    expect(userBase.text).toBe('11 / 11');
    for (const target of [10, 9]) {
      await userRow.getByRole('button', { name: 'Previous sibling message' }).click();
      userRow = questionRow(target);
      await expect(userRow).toBeVisible();
      const snap = await measureNav(userRow);
      expect(snap.text).toBe(`${target} / 11`);
      expect(Math.abs(snap.navW - userBase.navW)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(snap.nextX - userBase.nextX)).toBeLessThanOrEqual(0.5);
    }
  });
});
