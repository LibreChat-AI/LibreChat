import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';

test.use({
  viewport: { width: 1280, height: 800 },
  hasTouch: false,
  isMobile: false,
  serviceWorkers: 'block',
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const TRACKED_RAIL_IDS = [
  'close-sidebar-button',
  'open-sidebar-button',
  'new-chat-button',
  'nav-agents-marketplace-button',
  'nav-panel-conversations',
  'nav-panel-agents',
  'nav-panel-skills',
  'nav-panel-automations',
  'nav-panel-prompts',
  'nav-panel-memories',
  'nav-panel-bookmarks',
  'nav-panel-parameters',
  'nav-panel-mcp-builder',
  'nav-panel-insights',
  'account-usage-button',
  'nav-user',
  'nav-search-input',
  'convo-list-empty',
] as const;

type RectSample = { x: number; y: number; w: number; h: number };

async function installDisplacementObserver(page: Page) {
  await page.addInitScript((ids: readonly string[]) => {
    const history: Record<string, RectSample[]> = {};
    const rowShifts: Array<{ prevY: number; currY: number; dy: number }> = [];
    (window as unknown as Record<string, unknown>).__sidebarRectHistory = history;
    (window as unknown as Record<string, unknown>).__convoRowShifts = rowShifts;

    /** A rail panel slides in from the inline start when it mounts (`PanelTransition`), and
     *  the search field and the chat list inside it can mount while it plays. That slide is designed motion with its own
     *  coverage in `panel-dialog-motion.spec.ts`, not displacement, so its running translation is
     *  taken back out and only where layout puts an element is recorded. */
    const enterOffset = (el: Element): { x: number; y: number } => {
      const panel = el.closest('[data-panel-transition]');
      if (!panel || panel.getAnimations().length === 0) {
        return { x: 0, y: 0 };
      }
      const transform = getComputedStyle(panel).transform;
      if (transform === 'none') {
        return { x: 0, y: 0 };
      }
      const matrix = new DOMMatrixReadOnly(transform);
      return { x: matrix.m41, y: matrix.m42 };
    };

    const sample = () => {
      for (const id of ids) {
        const el = document.querySelector(`[data-testid="${id}"]`);
        if (!el) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          continue;
        }
        const offset = enterOffset(el);
        const next = {
          x: Math.round(rect.x - offset.x),
          y: Math.round(rect.y - offset.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        };
        const list = (history[id] ??= []);
        const prev = list[list.length - 1];
        if (
          !prev ||
          prev.x !== next.x ||
          prev.y !== next.y ||
          prev.w !== next.w ||
          prev.h !== next.h
        ) {
          list.push(next);
        }
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as Array<
          PerformanceEntry & {
            hadRecentInput?: boolean;
            sources?: Array<{
              node?: Element | null;
              previousRect?: DOMRectReadOnly;
              currentRect?: DOMRectReadOnly;
            }>;
          }
        >) {
          if (entry.hadRecentInput) {
            continue;
          }
          for (const source of entry.sources ?? []) {
            if (!source.node || !source.previousRect || !source.currentRect) {
              continue;
            }
            if (source.node.closest?.('[data-testid="convo-list-row"]')) {
              rowShifts.push({
                prevY: Math.round(source.previousRect.y),
                currY: Math.round(source.currentRect.y),
                dy: Math.round(source.currentRect.y - source.previousRect.y),
              });
            }
          }
        }
      });
      po.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Layout Shift API unavailable
    }
  }, TRACKED_RAIL_IDS);
}

async function readDisplacements(page: Page) {
  return page.evaluate(() => {
    const history =
      ((window as unknown as Record<string, unknown>).__sidebarRectHistory as Record<
        string,
        RectSample[]
      >) ?? {};
    const moved: Record<string, { dx: number; dy: number; samples: RectSample[] }> = {};
    for (const [id, samples] of Object.entries(history)) {
      if (samples.length <= 1) {
        continue;
      }
      let maxDx = 0;
      let maxDy = 0;
      for (let i = 1; i < samples.length; i++) {
        const dx = samples[i].x - samples[i - 1].x;
        const dy = samples[i].y - samples[i - 1].y;
        if (Math.abs(dx) > Math.abs(maxDx)) {
          maxDx = dx;
        }
        if (Math.abs(dy) > Math.abs(maxDy)) {
          maxDy = dy;
        }
      }
      if (maxDx !== 0 || maxDy !== 0) {
        moved[id] = { dx: maxDx, dy: maxDy, samples };
      }
    }
    const rowShifts =
      ((window as unknown as Record<string, unknown>).__convoRowShifts as Array<{
        prevY: number;
        currY: number;
        dy: number;
      }>) ?? [];
    return { moved, rowShifts };
  });
}

function buildSyntheticConvos(count: number) {
  const now = Date.now();
  const day = 86_400_000;
  const offsets = [0, 0.2 * day, 1.5 * day, 4 * day, 12 * day, 45 * day];
  return Array.from({ length: count }, (_, i) => {
    const dt = new Date(now - offsets[i % offsets.length] - i * 60_000).toISOString();
    return {
      conversationId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      title: `Synthetic Chat ${i + 1}`,
      endpoint: 'openAI',
      model: 'gpt-4o',
      createdAt: dt,
      updatedAt: dt,
    };
  });
}

async function isolateSharedSidebarState(page: Page) {
  await page.route('**/api/agents/chat/active', async (route) => {
    await route.fulfill({ json: { activeJobIds: [] } });
  });
  await page.route('**/api/user/settings/pinned-order', async (route) => {
    await route.fulfill({ json: [] });
  });
  await page.route('**/api/banner', async (route) => {
    await route.fulfill({ status: 200, body: '' });
  });
}

test('desktop rail actions and footer stay anchored across staggered capability hydration @scenario:sidebar-rail-loading-stability', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await installDisplacementObserver(page);
  await isolateSharedSidebarState(page);

  await page.route('**/api/user/settings/favorites', async (route) => {
    await route.fulfill({ json: [] });
  });
  await page.route('**/api/search/enable', async (route) => {
    await route.fulfill({ json: true });
  });
  await page.route('**/api/projects*', async (route) => {
    await route.fulfill({ json: { projects: [], nextCursor: null } });
  });
  await page.route('**/api/convos*', async (route) => {
    await route.fulfill({ json: { conversations: [], nextCursor: null } });
  });

  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await delay(100);
    await route.fulfill({
      response,
      json: {
        ...config,
        insightsEnabled: true,
        balance: { enabled: true, startBalance: 20000 },
        interface: {
          ...config.interface,
          parameters: true,
          schedules: { use: true },
        },
      },
    });
  });

  await page.route('**/api/roles/*', async (route) => {
    const response = await route.fetch();
    const role = await response.json();
    await delay(240);
    await route.fulfill({ response, json: role });
  });

  await page.route('**/api/endpoints', async (route) => {
    const response = await route.fetch();
    const endpoints = await response.json();
    await delay(420);
    await route.fulfill({
      response,
      json: {
        ...endpoints,
        openAI: { ...(endpoints.openAI ?? {}), order: 0, userProvide: true },
        agents: {
          ...(endpoints.agents ?? {}),
          order: 1,
          disableBuilder: false,
          capabilities: ['execute_code', 'file_search', 'tools', 'skills'],
        },
      },
    });
  });

  await page.route('**/api/keys*', async (route) => {
    await delay(320);
    await route.fulfill({ json: { expiresAt: '2030-01-01T00:00:00.000Z' } });
  });

  await page.route('**/api/balance', async (route) => {
    await delay(180);
    await route.fulfill({ json: { tokenCredits: 50000 } });
  });

  await page.route('**/api/insights/access', async (route) => {
    await delay(260);
    await route.fulfill({ json: { access: true } });
  });

  await page.goto('/c/new');
  await expect(page.getByTestId('nav-panel-conversations')).toBeVisible();
  await expect(page.getByTestId('nav-panel-parameters')).toBeVisible();
  await expect(page.getByTestId('nav-panel-insights')).toBeVisible();
  await expect(page.getByTestId('account-usage-button')).toBeVisible();
  await expect(page.getByTestId('nav-user')).toBeVisible();

  const { moved } = await readDisplacements(page);
  expect(moved).toEqual({});

  // Verify keyboard DOM order preserves top actions (New chat leads, so its divider meets the page header) -> capability rail -> Credits -> AccountSettings.
  const railOrder = await page.evaluate(() => {
    const rail = document.querySelector('aside [data-sidebar-labels]');
    if (!rail) {
      return [];
    }
    return Array.from(rail.querySelectorAll('a[href], button:not([disabled])')).map(
      (el) => el.getAttribute('data-testid') ?? '',
    );
  });
  expect(railOrder.indexOf('new-chat-button')).toBe(0);
  expect(railOrder.indexOf('close-sidebar-button')).toBe(1);
  expect(railOrder.indexOf('nav-panel-conversations')).toBeLessThan(
    railOrder.indexOf('nav-panel-parameters'),
  );
  expect(railOrder.indexOf('nav-panel-parameters')).toBeLessThan(
    railOrder.indexOf('nav-panel-insights'),
  );
  expect(railOrder.indexOf('account-usage-button')).toBeLessThan(railOrder.indexOf('nav-user'));

  // Background refetch on window focus must not re-hide the rail behind the loading placeholder.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('sidebar-rail-loading')).toHaveCount(0);
  await expect(page.getByTestId('nav-panel-conversations')).toBeVisible();
});

test('zero-pin accounts, desktop search, and empty/error states settle without displacement @scenario:sidebar-pinned-search-empty-stability', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await installDisplacementObserver(page);
  await isolateSharedSidebarState(page);

  let searchEnabled = true;
  let failConvos = false;

  await page.route('**/api/user/settings/favorites', async (route) => {
    await delay(280);
    await route.fulfill({ json: [] });
  });

  await page.route('**/api/search/enable', async (route) => {
    await delay(360);
    await route.fulfill({ json: searchEnabled });
  });

  await page.route('**/api/projects*', async (route) => {
    await delay(460);
    await route.fulfill({ json: { projects: [], nextCursor: null } });
  });

  await page.route('**/api/convos*', async (route) => {
    const url = new URL(route.request().url());
    const isPinned = url.searchParams.get('pinned') === 'true';
    await delay(140);
    if (!isPinned && failConvos) {
      await route.fulfill({ status: 500, json: { message: 'Synthetic conversations error' } });
      return;
    }
    await route.fulfill({ json: { conversations: [], nextCursor: null } });
  });

  // 1. Search enabled + zero pins + slower projects than convos -> no Pinned collapse, no SearchBar push.
  await page.goto('/c/new');
  await expect(page.getByTestId('nav-search-input')).toBeVisible();
  await expect(page.getByTestId('convo-list-empty')).toBeVisible();
  await expect(page.locator('[data-pinned-section]')).toHaveCount(0);

  const emptyWidths = await page.evaluate(() => {
    const slot = document.querySelector('[data-testid="convo-list-empty"]');
    const child = slot?.firstElementChild;
    return {
      slotW: slot ? Math.round(slot.getBoundingClientRect().width) : 0,
      childW: child ? Math.round(child.getBoundingClientRect().width) : 0,
    };
  });
  expect(emptyWidths.slotW).toBeGreaterThan(200);
  expect(emptyWidths.childW).toBe(emptyWidths.slotW);

  const searchOnResult = await readDisplacements(page);
  expect(searchOnResult.moved['nav-search-input']).toBeUndefined();
  expect(searchOnResult.moved['convo-list-empty']).toBeUndefined();

  // 2. Search disabled -> SearchBar omitted with no empty spacer collapse.
  searchEnabled = false;
  await page.goto('/c/new');
  await expect(page.getByTestId('convo-list-empty')).toBeVisible();
  await expect(page.getByTestId('nav-search-input')).toHaveCount(0);

  // 3. Conversations error -> full-width retryable EmptyState.
  failConvos = true;
  await page.goto('/c/new');
  await expect(page.getByTestId('convo-list-error')).toBeVisible({ timeout: 15_000 });
  const errorWidths = await page.evaluate(() => {
    const slot = document.querySelector('[data-testid="convo-list-error"]');
    const child = slot?.firstElementChild;
    return {
      slotW: slot ? Math.round(slot.getBoundingClientRect().width) : 0,
      childW: child ? Math.round(child.getBoundingClientRect().width) : 0,
    };
  });
  expect(errorWidths.childW).toBe(errorWidths.slotW);
});

test('virtualized conversation rows keep accurate heights, focus, and RTL chevron orientation @scenario:sidebar-convo-rows-and-rtl', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await installDisplacementObserver(page);
  await isolateSharedSidebarState(page);

  const convos = buildSyntheticConvos(24);
  await page.route('**/api/user/settings/favorites', async (route) => {
    await route.fulfill({ json: [{ model: 'gpt-4o', endpoint: 'openAI' }] });
  });
  await page.route('**/api/search/enable', async (route) => {
    await route.fulfill({ json: true });
  });
  await page.route('**/api/projects*', async (route) => {
    await route.fulfill({ json: { projects: [], nextCursor: null } });
  });
  await page.route('**/api/convos*', async (route) => {
    const url = new URL(route.request().url());
    const isPinned = url.searchParams.get('pinned') === 'true';
    await delay(isPinned ? 60 : 280);
    await route.fulfill({ json: { conversations: isPinned ? [] : convos, nextCursor: null } });
  });

  // 1. Desktop populated list: loading -> headers + rows with 0 convo-list-row layout shifts and 0 overlaps.
  await page.goto('/c/new');
  await expect(page.getByTestId('convo-list-row').first()).toBeVisible();
  await expect(page.getByText('Synthetic Chat 1', { exact: true })).toBeVisible();

  const { rowShifts } = await readDisplacements(page);
  expect(rowShifts).toEqual([]);

  const desktopGeometry = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="convo-list-row"]')).map(
      (r) => {
        const rect = r.getBoundingClientRect();
        return {
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          h: Math.round(rect.height),
          hasHeading: Boolean(r.querySelector('h2')),
        };
      },
    );
    rows.sort((a, b) => a.top - b.top);
    let overlaps = 0;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].top < rows[i - 1].bottom - 1) {
        overlaps++;
      }
    }
    return {
      overlaps,
      firstHeaderH: rows.find((r) => r.hasHeading)?.h ?? 0,
      firstConvoH: rows.find((r) => !r.hasHeading)?.h ?? 0,
    };
  });
  expect(desktopGeometry.overlaps).toBe(0);
  expect(desktopGeometry.firstHeaderH).toBe(18);
  expect(desktopGeometry.firstConvoH).toBe(36);

  // 2. Focus on a virtualized row survives a background refetch.
  const firstRowButton = page.locator('[data-testid="convo-list-row"] button').first();
  await firstRowButton.focus();
  await expect(firstRowButton).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  await expect(firstRowButton).toBeFocused();

  // 3. RTL collapsed disclosure chevrons in both Pinned and Chats rotate inward (+90deg).
  await page.evaluate(() => {
    localStorage.setItem('chatsExpanded', 'false');
    localStorage.setItem('pinnedSectionExpanded', 'false');
    localStorage.setItem('lang', 'ar');
  });
  await page.goto('/c/new');
  await page.evaluate(() => {
    document.documentElement.setAttribute('dir', 'rtl');
  });
  await expect(page.locator('aside button[aria-expanded="false"]').first()).toBeVisible();
  await page.waitForTimeout(300);

  const rtlChevrons = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('aside button[aria-expanded="false"]'));
    return buttons
      .map((btn) => {
        const span = btn.querySelector('span[aria-hidden="true"]');
        if (!span || !span.className.includes('rtl:rotate-90')) {
          return null;
        }
        return {
          text: btn.textContent?.trim() ?? '',
          rotate: getComputedStyle(span).rotate,
        };
      })
      .filter((item): item is { text: string; rotate: string } => item !== null);
  });
  expect(rtlChevrons.length).toBeGreaterThanOrEqual(2);
  for (const chevron of rtlChevrons) {
    expect(chevron.rotate).toBe('90deg');
  }
});
