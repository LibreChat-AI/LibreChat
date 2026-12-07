import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { NEW_CHAT_PATH } from '../helpers';
import { accountButton, openSettings } from './ui-scale.helpers';

/**
 * Shared selection and toggle primitives (`AnimatedTabs`, `Radio`, `ExpandingToggle`, `Badge`)
 * must avoid layout-property animation, parent CSS-variable recalc storms, compounded press
 * scales, ungated coarse-pointer hover reveals, and reduced-motion leaks.
 */
test.describe.configure({ timeout: 120_000 });

const SOURCES_CONVO_ID = '22222222-2222-4222-8222-222222222222';
const TOLERANCE = 2;

const SOURCES_MESSAGES = [
  {
    messageId: 'msg-user-sources-1',
    conversationId: SOURCES_CONVO_ID,
    parentMessageId: '00000000-0000-0000-0000-000000000000',
    sender: 'User',
    text: 'Show web sources tabs.',
    isCreatedByUser: true,
    endpoint: 'agents',
    createdAt: '2026-12-01T10:00:00.000Z',
  },
  {
    messageId: 'msg-asst-sources-1',
    conversationId: SOURCES_CONVO_ID,
    parentMessageId: 'msg-user-sources-1',
    sender: 'Assistant',
    text: '',
    isCreatedByUser: false,
    endpoint: 'agents',
    model: 'agent_a',
    content: [
      {
        type: 'text',
        text: 'Synthesized findings from lane A.',
        agentId: 'agent_a',
        groupId: 1,
      },
      {
        type: 'text',
        text: 'Corroborating metrics from lane B.',
        agentId: 'agent_b',
        groupId: 1,
      },
    ],
    attachments: [
      {
        type: 'web_search',
        toolCallId: 'call_ws_e2e_1',
        messageId: 'msg-asst-sources-1',
        conversationId: SOURCES_CONVO_ID,
        web_search: {
          turn: 0,
          organic: [
            {
              title: 'Compositor Animations',
              link: 'https://web.dev/articles/animations-guide',
              snippet: 'Stick to transform and opacity.',
              position: 1,
            },
          ],
          topStories: [
            {
              title: 'Browser Pipeline News',
              link: 'https://news.example.com/pipeline',
              snippet: 'Off-main-thread updates.',
              source: 'WebPerf',
            },
          ],
          images: [
            {
              title: 'Frame Diagram',
              imageUrl:
                'data:image/svg+xml,' +
                encodeURIComponent(
                  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="68"><rect width="120" height="68" fill="#334155"/></svg>',
                ),
              link: 'https://web.dev/articles/animations-guide',
            },
          ],
        },
      },
    ],
    createdAt: '2026-12-01T10:00:05.000Z',
  },
];

async function expectIndicatorAligned(tabList: Locator) {
  await expect
    .poll(async () =>
      tabList.evaluate((list) => {
        const active = list.querySelector('[role="tab"][aria-selected="true"]');
        const indicator = list.querySelector('[data-tab-indicator]');
        if (!active || !indicator) {
          return false;
        }
        const a = active.getBoundingClientRect();
        const i = indicator.getBoundingClientRect();
        return Math.abs(i.left - a.left) <= 2 && Math.abs(i.width - a.width) <= 2 && i.height >= 1;
      }),
    )
    .toBe(true);
}

async function expectRadioIndicatorAligned(group: Locator) {
  await expect
    .poll(async () =>
      group.evaluate((el) => {
        const checked = el.querySelector('[role="radio"][aria-checked="true"]');
        const indicator = el.querySelector(':scope > div');
        if (!checked || !indicator) {
          return false;
        }
        const c = checked.getBoundingClientRect();
        const i = indicator.getBoundingClientRect();
        return (
          Math.abs(i.left - c.left) <= 2 &&
          Math.abs(i.width - c.width) <= 2 &&
          i.top >= c.top - 2 &&
          i.bottom <= c.bottom + 2
        );
      }),
    )
    .toBe(true);
}

async function tapElement(page: Page, locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await session.detach();
}

test('AnimatedTabs slides via transform without parent CSS vars and aligns on RTL, zoom, dynamic labels, and reduced motion @scenario:animated-tabs-composited-indicator', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route(`**/api/convos/${SOURCES_CONVO_ID}*`, (route) =>
    route.fulfill({
      json: {
        conversationId: SOURCES_CONVO_ID,
        title: 'Web Sources Motion Scenario',
        endpoint: 'agents',
        model: 'agent_a',
      },
    }),
  );
  await page.route(`**/api/messages/${SOURCES_CONVO_ID}*`, (route) =>
    route.fulfill({ json: SOURCES_MESSAGES }),
  );
  await page.route(`**/api/convos/${SOURCES_CONVO_ID}/subagents*`, (route) =>
    route.fulfill({ json: { children: [] } }),
  );
  await page.route(`**/api/convos/${SOURCES_CONVO_ID}/background-tasks*`, (route) =>
    route.fulfill({ json: { tasks: [] } }),
  );

  await page.goto(`/c/${SOURCES_CONVO_ID}`, { timeout: 15000 });
  const tabList = page.locator('.animated-tab-list').first();
  await expect(tabList).toBeVisible({ timeout: 15000 });
  await expectIndicatorAligned(tabList);

  const initialProps = await tabList.evaluate((list) => {
    const indicator = list.querySelector('[data-tab-indicator]');
    const style = indicator ? getComputedStyle(indicator) : null;
    return {
      tabLeftVar: list.style.getPropertyValue('--tab-left'),
      tabWidthVar: list.style.getPropertyValue('--tab-width'),
      transitionProperty: style?.transitionProperty,
      transformOrigin: style?.transformOrigin,
    };
  });
  expect(initialProps.tabLeftVar).toBe('');
  expect(initialProps.tabWidthVar).toBe('');
  expect(initialProps.transitionProperty).toBe('transform');
  expect(initialProps.transformOrigin).toBe('0px 0px');

  const tabs = tabList.getByRole('tab');
  const count = await tabs.count();
  expect(count).toBeGreaterThanOrEqual(3);

  // Rapid pointer and keyboard selection produces zero left/width layout transitions
  await tabs.nth(count - 1).click();
  const midSwitchLayoutAnims = await page.evaluate(() =>
    document
      .getAnimations({ subtree: true })
      .filter((anim) => {
        const target = anim.effect?.target;
        const prop = (anim as CSSTransition).transitionProperty;
        return (
          (target?.closest?.('.animated-tab-list') ||
            target?.classList?.contains?.('animated-tab-list')) &&
          (prop === 'left' || prop === 'width')
        );
      })
      .map((anim) => (anim as CSSTransition).transitionProperty),
  );
  expect(midSwitchLayoutAnims).toEqual([]);
  await expectIndicatorAligned(tabList);

  await tabs.nth(0).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expectIndicatorAligned(tabList);

  // Dynamic label change on an earlier tab realigns the active tab indicator via ResizeObserver
  await tabList.evaluate((list) => {
    const first = list.querySelector('[role="tab"]');
    if (first) {
      const span = document.createElement('span');
      span.dataset.e2eExtra = 'true';
      span.textContent = ' — Dynamic Width Shift';
      first.appendChild(span);
    }
  });
  await expectIndicatorAligned(tabList);
  await tabList.evaluate((list) => list.querySelector('[data-e2e-extra="true"]')?.remove());

  // Zoom (--ui-scale) keeps indicator aligned
  await page.evaluate(() => document.documentElement.style.setProperty('--ui-scale', '1.25'));
  await expectIndicatorAligned(tabList);
  await page.evaluate(() => document.documentElement.style.setProperty('--ui-scale', '1'));

  // RTL alignment
  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  await tabs.nth(0).click();
  await expectIndicatorAligned(tabList);
  await tabs.nth(count - 1).click();
  await expectIndicatorAligned(tabList);
  await page.evaluate(() => document.documentElement.removeAttribute('dir'));

  // Reduced motion disables indicator transition completely
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await tabs.nth(0).click();
  const reducedState = await tabList.evaluate((list) => {
    const indicator = list.querySelector('[data-tab-indicator]');
    const indicatorAnims = document
      .getAnimations({ subtree: true })
      .filter((anim) => anim.effect?.target === indicator);
    return {
      transitionProperty: indicator ? getComputedStyle(indicator).transitionProperty : null,
      runningCount: indicatorAnims.length,
    };
  });
  expect(reducedState.transitionProperty).toBe('none');
  expect(reducedState.runningCount).toBe(0);
  await expectIndicatorAligned(tabList);
});

test('Radio animates without transition-all or width/height CSS transitions across single-row, wrapped, RTL, zoom, and reduced motion @scenario:radio-composited-pill-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/api/files/trash*', (route) =>
    route.fulfill({ json: { files: [], nextCursor: null, total: 0 } }),
  );
  await page.route(/\/api\/roles\/[^/?]+$/, async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    role.permissions = {
      ...role.permissions,
      REMOTE_AGENTS: { ...(role.permissions?.REMOTE_AGENTS ?? {}), USE: true, CREATE: true },
    };
    await route.fulfill({ response, json: role });
  });
  await page.route(/\/api\/api-keys(\?.*)?$/, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { keys: [] } }) : route.continue(),
  );

  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  const account = await accountButton(page);
  await account.click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'File library', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'File library', exact: true });
  await expect(dialog).toBeVisible({ timeout: 15000 });

  const group = dialog.getByRole('radiogroup', { name: 'File library' });
  await expect(group).toBeVisible();
  await expectRadioIndicatorAligned(group);

  const indicatorMeta = await group.evaluate((el) => {
    const ind = el.querySelector(':scope > div');
    const style = ind ? getComputedStyle(ind) : null;
    return {
      className: ind?.className ?? '',
      transitionDuration: style?.transitionDuration,
      transformOrigin: style?.transformOrigin,
    };
  });
  expect(indicatorMeta.className).not.toContain('transition-all');
  expect(indicatorMeta.transitionDuration).toBe('0s');
  expect(indicatorMeta.transformOrigin).toBe('0px 0px');

  const filesRadio = group.getByRole('radio', { name: 'Files', exact: true });
  const trashRadio = group.getByRole('radio', { name: 'Trash', exact: true });

  // Switching produces zero CSS width/height transitions
  await trashRadio.click();
  const layoutTransitions = await page.evaluate(() =>
    document
      .getAnimations({ subtree: true })
      .filter((anim) => {
        const target = anim.effect?.target;
        const prop = (anim as CSSTransition).transitionProperty;
        return target?.closest?.('[role="radiogroup"]') && (prop === 'width' || prop === 'height');
      })
      .map((anim) => (anim as CSSTransition).transitionProperty),
  );
  expect(layoutTransitions).toEqual([]);
  await expect(trashRadio).toHaveAttribute('aria-checked', 'true');
  await expectRadioIndicatorAligned(group);

  // Rapid arrow-key interruption and RTL + zoom alignment
  await trashRadio.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await expect(trashRadio).toBeFocused();
  await expectRadioIndicatorAligned(group);

  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  await filesRadio.click();
  await expectRadioIndicatorAligned(group);
  await page.evaluate(() => document.documentElement.removeAttribute('dir'));

  await page.evaluate(() => document.documentElement.style.setProperty('--ui-scale', '1.25'));
  await expectRadioIndicatorAligned(group);
  await page.evaluate(() => document.documentElement.style.setProperty('--ui-scale', '1'));

  // Reduced motion snaps with zero running indicator animations
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await trashRadio.click();
  const reducedIndicatorAnims = await group.evaluate((el) => {
    const ind = el.querySelector(':scope > div');
    return document.getAnimations({ subtree: true }).filter((anim) => anim.effect?.target === ind)
      .length;
  });
  expect(reducedIndicatorAnims).toBe(0);
  await expectRadioIndicatorAligned(group);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Wrapped 5-option Radio in Create API Key dialog
  await page.keyboard.press('Escape');
  await openSettings(page);
  const dataTab = page.getByRole('tab', { name: /^Data/ });
  if (await dataTab.isVisible().catch(() => false)) {
    await dataTab.click();
  }
  await page
    .getByRole('button', { name: 'Agent API keys' })
    .filter({ visible: true })
    .first()
    .click();
  await page
    .getByRole('button', { name: /Create API key/i })
    .filter({ visible: true })
    .first()
    .click();
  const keyDialog = page.getByRole('dialog', { name: 'Create API Key' });
  const expiryGroup = keyDialog.getByRole('radiogroup', { name: 'Expiration' });
  await expect(expiryGroup).toBeVisible({ timeout: 15000 });
  const neverRadio = expiryGroup.getByRole('radio', { name: 'Never', exact: true });
  await neverRadio.click();
  await expect(neverRadio).toHaveAttribute('aria-checked', 'true');
  await expectRadioIndicatorAligned(expiryGroup);
});

test('ExpandingToggle scopes transition to grid-template-columns, reveals on fine hover and focus, and avoids sticky touch hover @scenario:expanding-toggle-scoped-hover-motion', async ({
  browser,
  context,
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const setupMemoriesPage = async (target: Page) => {
    let memoriesEnabled = true;
    let cachedUser: Record<string, unknown> | null = null;
    await target.addInitScript(() => {
      localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
    });
    await target.route(/\/api\/user(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') {
        return route.fallback();
      }
      if (cachedUser) {
        return route.fulfill({
          json: {
            ...cachedUser,
            personalization: {
              ...((cachedUser.personalization as Record<string, unknown> | undefined) ?? {}),
              memories: memoriesEnabled,
            },
          },
        });
      }
      const response = await route.fetch();
      if (!response.ok()) {
        return route.fulfill({ response });
      }
      const user = (await response.json()) as Record<string, unknown>;
      cachedUser = user;
      await route.fulfill({
        response,
        json: {
          ...user,
          personalization: {
            ...((user.personalization as Record<string, unknown> | undefined) ?? {}),
            memories: memoriesEnabled,
          },
        },
      });
    });
    await target.route(/\/api\/roles\/[^/?]+$/, async (route) => {
      const response = await route.fetch();
      const role = await response.json();
      role.permissions = {
        ...role.permissions,
        MEMORIES: {
          ...(role.permissions?.MEMORIES ?? {}),
          USE: true,
          READ: true,
          CREATE: true,
          UPDATE: true,
          OPT_OUT: true,
        },
      };
      await route.fulfill({ response, json: role });
    });
    await target.route(/\/api\/memories(?:\/|\?|$)/, (route) => {
      if (route.request().method() !== 'GET') {
        if (
          route.request().method() === 'PATCH' &&
          route.request().url().includes('/api/memories/preferences')
        ) {
          const body = route.request().postDataJSON() as { memories?: boolean } | null;
          if (typeof body?.memories === 'boolean') {
            memoriesEnabled = body.memories;
          }
          return route.fulfill({
            json: { updated: true, preferences: { memories: memoriesEnabled } },
          });
        }
        return route.fulfill({ json: { updated: true } });
      }
      return route.fulfill({
        json: {
          memories: [
            {
              key: 'pref',
              value: 'Concise motion',
              tokenCount: 10,
              updated_at: '2026-12-01T10:00:00.000Z',
            },
          ],
          totalTokens: 10,
          tokenLimit: 10000,
          usagePercentage: 0.1,
        },
      });
    });
  };
  await setupMemoriesPage(page);

  await page.goto('/workspace/memories', { timeout: 15000 });
  const toggle = page.getByRole('button', { name: 'Use memory', exact: true });
  await expect(toggle).toBeVisible({ timeout: 15000 });

  const readState = (target: Locator = toggle) =>
    target.evaluate((el) => {
      const grid = el.querySelector('span.grid[aria-hidden="true"]');
      const label = grid?.querySelector(':scope > span > span');
      const gs = grid ? getComputedStyle(grid) : null;
      const ls = label ? getComputedStyle(label) : null;
      return {
        pressed: el.getAttribute('aria-pressed'),
        width: el.getBoundingClientRect().width,
        transitionProperty: gs?.transitionProperty,
        transitionDuration: gs?.transitionDuration,
        gridCols: gs?.gridTemplateColumns,
        labelOpacity: ls?.opacity,
        fineHover: matchMedia('(pointer: fine) and (hover: hover)').matches,
      };
    });

  const rest = await readState();
  expect(rest.transitionProperty).toBe('grid-template-columns');
  expect(rest.transitionDuration).toBe('0.2s');
  expect(rest.gridCols).toBe('0px');
  expect(rest.labelOpacity).toBe('0');
  expect(rest.width).toBeLessThanOrEqual(36 + TOLERANCE);

  if (rest.fineHover) {
    await toggle.hover();
    await expect.poll(async () => (await readState()).width).toBeGreaterThan(60);
    await expect.poll(async () => (await readState()).labelOpacity).toBe('1');
    await page.mouse.move(4, 4);
    await expect.poll(async () => (await readState()).width).toBeLessThanOrEqual(36 + TOLERANCE);

    // Keyboard focus-visible reveals label
    await toggle.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(toggle).toBeFocused();
    await expect.poll(async () => (await readState()).width).toBeGreaterThan(60);

    // Coarse-pointer touch device: tap toggles pressed state without sticky hover expansion
    const touchContext = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
      storageState: await context.storageState(),
    });
    try {
      const touchPage = await touchContext.newPage();
      await setupMemoriesPage(touchPage);
      await touchPage.goto('/workspace/memories', { timeout: 15000 });
      const touchToggle = touchPage.getByRole('button', { name: 'Use memory', exact: true });
      await expect(touchToggle).toBeVisible({ timeout: 15000 });
      const touchRest = await readState(touchToggle);
      expect(touchRest.fineHover).toBe(false);
      const prefPatch = touchPage.waitForResponse(
        (res) =>
          res.url().includes('/api/memories/preferences') && res.request().method() === 'PATCH',
      );
      await tapElement(touchPage, touchToggle);
      await prefPatch;
      await expect(touchToggle).toHaveAttribute(
        'aria-pressed',
        touchRest.pressed === 'true' ? 'false' : 'true',
      );
      const afterTouchTap = await readState(touchToggle);
      expect(afterTouchTap.width).toBeLessThanOrEqual(36 + TOLERANCE);
      expect(afterTouchTap.gridCols).toBe('0px');
    } finally {
      await touchContext.close();
    }
  } else {
    // Coarse touch device: tap toggles pressed state without sticky hover expansion
    const beforePressed = rest.pressed;
    const prefPatch = page.waitForResponse(
      (res) =>
        res.url().includes('/api/memories/preferences') && res.request().method() === 'PATCH',
    );
    await tapElement(page, toggle);
    await prefPatch;
    await expect(toggle).toHaveAttribute(
      'aria-pressed',
      beforePressed === 'true' ? 'false' : 'true',
    );
    const afterTap = await readState();
    expect(afterTap.width).toBeLessThanOrEqual(36 + TOLERANCE);
    expect(afterTap.gridCols).toBe('0px');
  }

  // Reduced motion disables the grid transition
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await readState();
  expect(reduced.transitionProperty).toBe('none');
});

test('Badge utilities scope transitions off box-shadow, resolve drag elevation, and honor reduced motion @scenario:badge-uncompounded-press-and-reduced-motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({
    timeout: 15000,
  });

  // Probe the shipped stylesheet with Badge's exact classes (no app route mounts Badge yet).
  const normal = await page.evaluate(() => {
    const root = document.createElement('button');
    root.className =
      'transition-[scale,color,background-color] duration-150 ease-out motion-reduce:transition-none motion-safe:active:scale-[0.97]';
    const drag = document.createElement('div');
    drag.className = 'shadow-(--theme-elevation-drag) motion-safe:scale-110';
    const editBtn = document.createElement('button');
    editBtn.className =
      'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-reduce:animate-none motion-reduce:transition-none';
    document.body.append(root, drag, editBtn);
    const rootStyle = getComputedStyle(root);
    const dragStyle = getComputedStyle(drag);
    const editStyle = getComputedStyle(editBtn);
    const expectedDragShadow = (() => {
      const ref = document.createElement('div');
      ref.style.boxShadow = 'var(--theme-elevation-drag)';
      document.body.append(ref);
      const val = getComputedStyle(ref).boxShadow;
      ref.remove();
      return val;
    })();
    const result = {
      rootTransitionProperty: rootStyle.transitionProperty,
      rootTransitionDuration: rootStyle.transitionDuration,
      dragScale: dragStyle.scale,
      dragShadow: dragStyle.boxShadow,
      expectedDragShadow,
      editAnimationName: editStyle.animationName,
    };
    root.remove();
    drag.remove();
    editBtn.remove();
    return result;
  });

  expect(normal.rootTransitionProperty).toBe('scale, color, background-color');
  expect(normal.rootTransitionProperty).not.toContain('box-shadow');
  expect(normal.rootTransitionDuration).toBe('0.15s');
  expect(normal.dragScale).toBe('1.1');
  expect(normal.dragShadow).toContain(normal.expectedDragShadow);
  expect(normal.editAnimationName).toBe('enter');

  // Verify reduced motion suppresses drag scale, root transition, and edit entrance animation
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page.evaluate(() => {
    const root = document.createElement('button');
    root.className =
      'transition-[scale,color,background-color] duration-150 ease-out motion-reduce:transition-none motion-safe:active:scale-[0.97]';
    const drag = document.createElement('div');
    drag.className = 'shadow-(--theme-elevation-drag) motion-safe:scale-110';
    const editBtn = document.createElement('button');
    editBtn.className =
      'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-reduce:animate-none motion-reduce:transition-none';
    document.body.append(root, drag, editBtn);
    const res = {
      rootTransitionProperty: getComputedStyle(root).transitionProperty,
      dragScale: getComputedStyle(drag).scale,
      dragShadow: getComputedStyle(drag).boxShadow,
      editAnimationName: getComputedStyle(editBtn).animationName,
    };
    root.remove();
    drag.remove();
    editBtn.remove();
    return res;
  });

  expect(reduced.rootTransitionProperty).toBe('none');
  expect(reduced.dragScale).toBe('none');
  expect(reduced.dragShadow).toContain(normal.expectedDragShadow);
  expect(reduced.editAnimationName).toBe('none');
});
