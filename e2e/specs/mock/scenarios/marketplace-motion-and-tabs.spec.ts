import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { cleanupAgent, uniqueAgentName, waitForPersistedAgent } from '../agents.helpers';
import { getAccessToken, MOCK_ENDPOINTS, NEW_CHAT_PATH, requestJson } from '../helpers';

const SCRIM_CLASS = 'bg-scrim';

type CreatedAgent = {
  id: string;
  name: string;
};

const createAgent = async (
  page: Page,
  name: string,
  description: string,
  conversationStarters: string[] = [],
): Promise<CreatedAgent> => {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const token = await getAccessToken(page);
  const agent = await requestJson<CreatedAgent>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description,
      instructions: 'Use the mock model and answer deterministically for this scenario.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      model_parameters: {},
      tools: [],
      conversation_starters: conversationStarters,
      category: 'general',
    },
  });
  await waitForPersistedAgent(page, name, description);
  return { id: agent.id, name };
};

const openAgent = async (page: Page, agentName: string) => {
  await page.goto(`/agents/all?q=${encodeURIComponent(agentName)}`, { timeout: 10000 });
  const trigger = page.getByRole('button', { name: agentName, exact: true });
  await expect(trigger).toBeVisible({ timeout: 30000 });
  return trigger;
};

test.describe('marketplace card motion and narrow category navigation', () => {
  test('@scenario:card-detail-motion-clean detail dialog stays unclipped and dismissible through reversal, rapid cycles, and resize', async ({
    page,
  }) => {
    const description =
      'Detailed marketplace description crafted to validate smooth compositor open and close motion without forced layout, per-word layer sprawl, mid-flight text collisions, or clipped action buttons across both desktop and narrow mobile viewports.';
    const starters = ['Summarize the weekly plan', 'List open architecture risks'];
    const name = uniqueAgentName('E2E Mkt Motion');
    let agentId: string | undefined;

    try {
      const agent = await createAgent(page, name, description, starters);
      agentId = agent.id;
      const trigger = await openAgent(page, agent.name);
      const originalViewport = page.viewportSize() ?? { width: 1280, height: 800 };

      await trigger.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();

      const inspection = await page.evaluate((scrimClass) => {
        const dialogEl = document.querySelector('[role="dialog"]');
        const surface = dialogEl?.querySelector('[data-phase]');
        const surfaceRect = surface?.getBoundingClientRect();
        const startChat = Array.from(dialogEl?.querySelectorAll('button') ?? []).find((button) =>
          /start chat/i.test(button.textContent ?? ''),
        );
        const startRect = startChat?.getBoundingClientRect();
        const starterButtons = Array.from(dialogEl?.querySelectorAll('section button') ?? []);
        return {
          scrimCount: document.querySelectorAll(`.${scrimClass}`).length,
          wordSpanCount: dialogEl?.querySelectorAll('p [aria-hidden="true"] > span').length ?? -1,
          startClipsRight:
            surfaceRect && startRect ? startRect.right > surfaceRect.right + 1 : true,
          startClipsBottom:
            surfaceRect && startRect ? startRect.bottom > surfaceRect.bottom + 1 : true,
          starterClipped: starterButtons.some((button) => {
            const rect = button.getBoundingClientRect();
            return (
              !surfaceRect ||
              rect.right > surfaceRect.right + 1 ||
              rect.bottom > surfaceRect.bottom + 1
            );
          }),
        };
      }, SCRIM_CLASS);

      expect(inspection.scrimCount).toBe(1);
      expect(inspection.wordSpanCount).toBe(0);
      expect(inspection.startClipsRight).toBe(false);
      expect(inspection.startClipsBottom).toBe(false);
      expect(inspection.starterClipped).toBe(false);

      // Mid-close reversal: Escape then quickly click the card while closing.
      await page.keyboard.press('Escape');
      await page.waitForTimeout(50);
      await trigger.click();
      await expect(dialog).toBeVisible();
      await expect
        .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
        .toBe(true);

      // Rapid open/close cycles settle cleanly without stranding dialog or scrim.
      for (let cycle = 0; cycle < 3; cycle++) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(60);
        await trigger.click();
        await expect(dialog).toBeVisible();
      }

      // Resize viewport while dialog is open, then verify Escape still closes and restores focus.
      const resizedWidth = originalViewport.width > 800 ? 720 : 360;
      await page.setViewportSize({ width: resizedWidth, height: originalViewport.height });
      await expect(dialog).toBeVisible();
      await expect
        .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
        .toBe(true);

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden({ timeout: 10_000 });
      await expect(page.getByRole('button', { name: agent.name, exact: true })).toBeFocused();
      await page.setViewportSize(originalViewport);
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('@scenario:card-detail-reduced-motion reduced motion opens and closes immediately with zero running animations', async ({
    page,
  }) => {
    const name = uniqueAgentName('E2E Mkt Reduced');
    let agentId: string | undefined;

    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const agent = await createAgent(
        page,
        name,
        'Reduced motion agent detail dialog should settle immediately without animation.',
      );
      agentId = agent.id;
      const trigger = await openAgent(page, agent.name);
      await trigger.focus();
      await trigger.press('Enter');

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('heading', { name: agent.name, exact: true })).toBeFocused();

      const runningDialogAnimations = await page.evaluate(() =>
        document
          .getAnimations()
          .filter((animation) => {
            const target = (animation.effect as KeyframeEffect | null)?.target as
              | HTMLElement
              | null
              | undefined;
            if (!target) {
              return false;
            }
            return (
              target.classList.contains('bg-scrim') ||
              target.closest('[role="dialog"]') != null ||
              target.getAttribute('role') === 'dialog'
            );
          })
          .map((animation) => animation.playState),
      );
      expect(runningDialogAnimations).toEqual([]);

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden({ timeout: 10_000 });
      await expect(page.getByRole('button', { name: agent.name, exact: true })).toBeFocused();
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('@scenario:category-tabs-mobile-cls mobile category tabs hold stable height through delayed skeleton load', async ({
    page,
  }) => {
    const originalViewport = page.viewportSize() ?? { width: 1280, height: 800 };
    await page.setViewportSize({ width: 390, height: 844 });

    await page.addInitScript(() => {
      const shifts: Array<{ value: number; dy: number }> = [];
      (window as unknown as { __mktShifts?: typeof shifts }).__mktShifts = shifts;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as Array<
          PerformanceEntry & {
            value: number;
            hadRecentInput: boolean;
            sources?: Array<{ previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>;
          }
        >) {
          if (entry.hadRecentInput) {
            continue;
          }
          const maxDy = Math.max(
            0,
            ...(entry.sources ?? []).map((source) =>
              Math.abs(source.currentRect.y - source.previousRect.y),
            ),
          );
          shifts.push({ value: entry.value, dy: Math.round(maxDy) });
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });

    const categories = [
      { value: 'promoted', label: 'com_agents_top_picks', count: 2 },
      { value: 'all', label: 'com_agents_all_category', count: 10 },
      { value: 'general', label: 'com_ui_agent_category_general', count: 4 },
      { value: 'coding', label: 'Coding', count: 3 },
      { value: 'research', label: 'Research', count: 2 },
      { value: 'writing', label: 'Writing', count: 1 },
    ];

    await page.route('**/api/agents/categories', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(categories),
      });
    });

    try {
      await page.goto('/agents', { timeout: 15000 });
      await expect(page.getByRole('tab').first()).toBeVisible({ timeout: 30000 });
      await page.waitForTimeout(250);

      const result = await page.evaluate(() => {
        const shifts =
          (window as unknown as { __mktShifts?: Array<{ value: number; dy: number }> })
            .__mktShifts ?? [];
        const totalCls = shifts.reduce((sum, entry) => sum + entry.value, 0);
        const tablist = document.querySelector('[role="tablist"]');
        return {
          totalCls: Number(totalCls.toFixed(4)),
          tablistHeight: tablist ? Math.round(tablist.getBoundingClientRect().height) : 0,
        };
      });

      expect(result.tablistHeight).toBe(32);
      expect(result.totalCls).toBeLessThan(0.01);
    } finally {
      await page.unroute('**/api/agents/categories');
      await page.setViewportSize(originalViewport);
    }
  });

  test('@scenario:category-tabs-narrow-rtl-zoom long categories and header controls stay discoverable and reachable at 320px with zoom and RTL', async ({
    page,
  }) => {
    const originalViewport = page.viewportSize() ?? { width: 1280, height: 800 };
    const longLabel = 'customer-feedback-from-enterprise-onboarding-and-post-launch-retrospectives';
    const categories = [
      { value: 'long-custom', label: longLabel, count: 4 },
      { value: 'promoted', label: 'com_agents_top_picks', count: 3 },
      { value: 'all', label: 'com_agents_all_category', count: 12 },
      { value: 'general', label: 'com_ui_agent_category_general', count: 5 },
      { value: 'coding', label: 'Coding', count: 4 },
      { value: 'research', label: 'Research', count: 3 },
      { value: 'writing', label: 'Writing', count: 2 },
      { value: 'analytics', label: 'Analytics', count: 2 },
      { value: 'operations', label: 'Operations', count: 2 },
      { value: 'support', label: 'Customer Support Automation', count: 2 },
    ];

    await page.setViewportSize({ width: 320, height: 568 });
    await page.route('**/api/agents/categories', async (route) => {
      // Exceed SmartLoader's 100ms delay so the skeleton mounts first and tabs swap in afterward.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(categories),
      });
    });

    try {
      await page.goto('/agents/all', { timeout: 15000 });
      const firstTab = page.getByRole('tab', { name: new RegExp(longLabel) });
      await expect(firstTab).toBeVisible({ timeout: 30000 });
      // The cut-off name is readable in full in its tooltip. The hover scrolls the tab into
      // view, and a scroll drops a waiting tooltip, so keep moving until the row is at rest.
      await expect(async () => {
        await firstTab.hover({ position: { x: 20, y: 16 } });
        await firstTab.hover();
        await expect(page.getByRole('tooltip', { name: longLabel })).toBeVisible({ timeout: 1500 });
      }).toPass({ timeout: 15000 });
      await page.mouse.move(0, 0);

      const ltrMetrics = await page.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const tablist = document.querySelector('[role="tablist"]');
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          firstWidth: Math.round(tabs[0]?.getBoundingClientRect().width ?? 0),
          fadeAttr: tablist?.getAttribute('data-category-tabs-fade'),
        };
      });
      expect(ltrMetrics.docOverflow).toBeLessThanOrEqual(0);
      expect(ltrMetrics.firstWidth).toBeLessThanOrEqual(200);
      expect(ltrMetrics.fadeAttr).toBeTruthy();

      // Scroll right button reaches the final category tab in LTR.
      const scrollRight = page.getByRole('button', { name: 'Scroll right' });
      await expect(scrollRight).toBeVisible();
      for (let step = 0; step < 12; step++) {
        if (!(await scrollRight.isVisible().catch(() => false))) {
          break;
        }
        await scrollRight.click();
        await page.waitForTimeout(250);
      }
      const lastTab = page.getByRole('tab', { name: /Customer Support Automation/ });
      await expect(lastTab).toBeInViewport();

      // RTL mode exposes Scroll left toward inline-end and reaches the last category.
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
        const tl = document.querySelector('[role="tablist"]');
        if (tl) {
          tl.scrollLeft = 0;
        }
      });
      const scrollLeftRtl = page.getByRole('button', { name: 'Scroll left' });
      await expect(scrollLeftRtl).toBeVisible();
      for (let step = 0; step < 12; step++) {
        if (!(await scrollLeftRtl.isVisible().catch(() => false))) {
          break;
        }
        await scrollLeftRtl.click();
        await page.waitForTimeout(250);
      }
      await expect(lastTab).toBeInViewport();

      // 200% text zoom keeps My agents and Sort inside the 320px viewport without clipping.
      await page.evaluate(() => {
        document.documentElement.dir = 'ltr';
        document.documentElement.style.fontSize = '32px';
      });
      await page.waitForTimeout(150);
      const zoomChecks = await page.evaluate(() => {
        const vw = window.innerWidth;
        const mine = Array.from(document.querySelectorAll('button')).find((button) =>
          /my agents/i.test(button.textContent ?? ''),
        );
        const sort = document.querySelector('[data-testid="agent-sort-dropdown"]');
        const search = document.getElementById('agent-search');
        const inside = (element: Element | null) => {
          if (!element) {
            return false;
          }
          const rect = element.getBoundingClientRect();
          return rect.left >= -1 && rect.right <= vw + 1;
        };
        return {
          mineInside: inside(mine ?? null),
          sortInside: inside(sort),
          searchInside: inside(search),
        };
      });
      expect(zoomChecks.mineInside).toBe(true);
      expect(zoomChecks.sortInside).toBe(true);
      expect(zoomChecks.searchInside).toBe(true);
    } finally {
      await page.evaluate(() => {
        document.documentElement.dir = 'ltr';
        document.documentElement.style.fontSize = '';
      });
      await page.unroute('**/api/agents/categories');
      await page.setViewportSize(originalViewport);
    }
  });

  test('@scenario:agent-grid-singular-plural announces singular and plural agent counts correctly', async ({
    page,
  }) => {
    const sharedPrefix = uniqueAgentName('E2E Mkt Count');
    const firstName = `${sharedPrefix} Alpha`;
    const secondName = `${sharedPrefix} Beta`;
    const createdIds: string[] = [];

    try {
      const first = await createAgent(page, firstName, 'First singular/plural test agent.');
      createdIds.push(first.id);
      const second = await createAgent(page, secondName, 'Second singular/plural test agent.');
      createdIds.push(second.id);

      await openAgent(page, firstName);
      await expect(page.locator('#search-results-count')).toHaveText(
        'Showing 1 agent in All category',
      );
      await expect(page.getByRole('tabpanel').getByRole('list')).toHaveAttribute(
        'aria-label',
        'Showing 1 agent in All category',
      );

      await page.goto(`/agents/all?q=${encodeURIComponent(sharedPrefix)}`, { timeout: 10000 });
      await expect(page.getByRole('button', { name: firstName, exact: true })).toBeVisible({
        timeout: 30000,
      });
      await expect(page.getByRole('button', { name: secondName, exact: true })).toBeVisible({
        timeout: 30000,
      });
      await expect(page.locator('#search-results-count')).toHaveText(
        'Showing 2 agents in All category',
      );
      await expect(page.getByRole('tabpanel').getByRole('list')).toHaveAttribute(
        'aria-label',
        'Showing 2 agents in All category',
      );
    } finally {
      for (const id of createdIds) {
        await cleanupAgent(page, id);
      }
    }
  });
});
