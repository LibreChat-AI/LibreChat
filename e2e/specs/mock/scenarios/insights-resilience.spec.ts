import type {
  TStartupConfig,
  TInsightsResponse,
  TInsightsConversationsResponse,
} from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';

async function enableInsightsConfig(page: Page): Promise<void> {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const body = (await response.json()) as TStartupConfig;
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ...body, insightsEnabled: true }),
    });
  });
  await page.route('**/api/insights/access', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ access: true, scopes: ['agents'] }),
    });
  });
}

const outcomes = { completedResponses: 0, failedResponses: 0, interruptedResponses: 0 };
const replies = { ...outcomes, responses: 0, thumbsUp: 0, thumbsDown: 0, cost: null };
const quiet = {
  ...outcomes,
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalResponses: 0,
  totalCost: null,
  newUsers: null,
  lastUsed: null,
  feedback: { thumbsUp: 0, thumbsDown: 0, categories: [] },
};

function buildResiliencePayload(): TInsightsResponse {
  return {
    scope: 'agents',
    agents: [{ id: 'agent-1', name: 'Alpha Analyst' }],
    range: { from: '2026-11-27T00:00:00.000Z', to: '2026-12-04T00:00:00.000Z', bucket: 'day' },
    details: true,
    summary: {
      ...quiet,
      totalConversations: 1_300_000,
      totalUsers: 1_000_000,
      totalMessages: 98_800_000,
      totalTokens: 12_300_000_000,
    },
    previous: quiet,
    previousTimeline: [],
    models: [],
    endpoints: [],
    topAgents: [],
    heatmap: [],
    quality: { responses: 0, errors: 0, positive: 0, negative: 0 },
    comments: [],
    timeline: [
      { date: '', conversations: 10, users: 4, messages: 20, totalTokens: 400, ...replies },
      {
        date: 'not-a-date',
        conversations: 25,
        users: 8,
        messages: 50,
        totalTokens: 900,
        ...replies,
      },
      {
        date: '2026-02-30',
        conversations: 15,
        users: 6,
        messages: 30,
        totalTokens: 600,
        ...replies,
      },
      {
        date: '2026-12-04',
        conversations: 42,
        users: 12,
        messages: 90,
        totalTokens: 1800,
        ...replies,
      },
    ],
    topUsers: [
      {
        userId: 'user-1',
        name: 'Aleksandra Wisniewska-Kowalczyk',
        email: 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
        conversations: 1_000_000,
        messages: 12_345_678,
      },
    ],
    churnedUsers: [
      {
        userId: 'user-2',
        name: 'Christopher Alexander Montgomery III',
        email: 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
        conversations: 1_284,
        messages: 1_234_567,
        firstSeen: '',
        lastSeen: 'not-a-date',
      },
      {
        userId: 'user-3',
        name: 'Legacy Historical User',
        email: 'legacy@example.com',
        conversations: 2,
        messages: 5,
        firstSeen: '1970-01-01T12:00:00.000Z',
        lastSeen: '2019-06-15T12:00:00.000Z',
      },
    ],
  };
}

function buildConversationsPayload(): TInsightsConversationsResponse {
  const threeDaysAhead = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  return {
    conversations: [
      {
        conversationId: 'convo-invalid',
        title: '',
        endpoint: 'agents',
        model: '',
        agentId: 'agent-1',
        agentName: 'Alpha Analyst Long Enterprise Support Agent Name',
        date: '',
        userId: 'user-1',
        name: 'Aleksandra Wisniewska-Kowalczyk',
        email: 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
        firstMessage:
          'https://example.com/workspaces/northwind/projects/2026-q3-launch/diagnostics/unbreakable-identifier-string-for-wrap-verification',
        messages: 1_234_567,
        totalTokens: 987_654_321,
      },
      {
        conversationId: 'convo-future',
        title: '',
        endpoint: 'agents',
        model: '',
        agentId: 'agent-1',
        agentName: 'Alpha Analyst',
        date: threeDaysAhead,
        userId: 'user-3',
        name: 'Legacy Historical User',
        email: 'legacy@example.com',
        firstMessage: 'Bounded future timestamp check',
        messages: 3,
        totalTokens: 120,
      },
    ],
    page: 1,
    pageSize: 10,
    pages: 1,
    total: 2,
  };
}

async function routeInsights(page: Page): Promise<void> {
  await page.route('**/api/insights?*', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(buildResiliencePayload()),
    });
  });
}

async function routeConversations(page: Page): Promise<void> {
  await page.route('**/api/insights/conversations?*', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(buildConversationsPayload()),
    });
  });
}

/** Insights is a page of the workspace, so the specs open it there. */
async function openInsights(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.goto('/workspace/insights');
}

test.describe('Insights resilience, pagination, tables, and charts', () => {
  test('renders invalid, empty, legacy, and bounded future dates safely with singular agent copy and a keyboard and hover chart @scenario:insights-invalid-dates-and-sparkline', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await enableInsightsConfig(page);
    await routeInsights(page);
    await routeConversations(page);
    await openInsights(page);

    await expect(page.getByRole('combobox', { name: 'Scope' })).toContainText('1 agent');
    await expect(page.getByRole('combobox', { name: 'Scope' })).not.toContainText('All 1 agents');
    await expect(page.getByText('\u2014').filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText(/in [23]d/).filter({ visible: true })).toBeVisible();

    const chart = page.getByRole('slider', { name: /Messages, this period/ });
    await chart.focus();
    /** The tooltip describes the slider; the plot it floats over is decorative. */
    await expect(chart).toHaveAttribute('aria-describedby', /.+/);
    const tooltip = page.locator(`[id="${await chart.getAttribute('aria-describedby')}"]`);
    await expect(tooltip).toContainText('Dec 4');
    await expect(tooltip).toContainText('90');

    await page.keyboard.press('ArrowLeft');
    await expect(tooltip).toContainText('2026-02-30');
    await expect(tooltip).toContainText('30');

    await page.keyboard.press('Escape');
    await expect(chart).not.toHaveAttribute('aria-describedby', /.+/);

    await chart.scrollIntoViewIfNeeded();
    const box = await chart.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
      await expect(tooltip).toBeVisible();
    }

    expect(pageErrors).toEqual([]);
  });

  test('hides pagination on empty page 1 with pages=0 and recovers from an out-of-bounds page @scenario:insights-empty-pagination-and-recovery', async ({
    page,
  }) => {
    await enableInsightsConfig(page);

    let mode: 'empty-zero' | 'shrinking-pages' = 'empty-zero';
    let shrunk = false;
    const requestedPages: number[] = [];

    await page.route('**/api/insights?*', async (route) => {
      const base = buildResiliencePayload();
      const payload = mode === 'empty-zero' ? { ...base, topUsers: [], churnedUsers: [] } : base;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
    });
    await page.route('**/api/insights/conversations?*', async (route) => {
      const url = new URL(route.request().url());
      const requestedPage = Number(url.searchParams.get('page') ?? '1');
      if (mode === 'shrinking-pages') {
        requestedPages.push(requestedPage);
      }
      const base = buildConversationsPayload();
      let payload: TInsightsConversationsResponse;

      if (mode === 'empty-zero') {
        payload = { conversations: [], page: 1, pageSize: 10, pages: 0, total: 0 };
      } else if (requestedPage >= 3) {
        shrunk = true;
        payload = { ...base, conversations: [], page: requestedPage, pages: 1 };
      } else {
        payload = { ...base, page: requestedPage, pages: shrunk ? 1 : 3 };
      }

      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
    });

    await openInsights(page);
    const list = page.getByRole('region', { name: 'Latest conversations' });
    await expect(list.getByText('No activity in this period')).toBeVisible();
    await expect(page.getByText(/Page 1 of 0/)).toHaveCount(0);

    mode = 'shrinking-pages';
    await page.reload();
    await expect(list.getByText('Page 1 of 3')).toBeVisible();

    const prev = list.getByRole('button', { name: 'Prev' });
    const next = list.getByRole('button', { name: 'Next' });

    await next.click();
    await expect(list.getByText('Page 2 of 3')).toBeVisible();

    await next.click();
    await expect(list.getByText('Page 3 of 1')).toBeVisible();
    await expect(prev).toBeEnabled();
    await expect(next).toBeDisabled();

    await prev.click();
    await expect(list.getByText('Bounded future timestamp check')).toBeVisible();
    expect(requestedPages.slice(-2)).toEqual([3, 1]);
  });

  test('keeps the page within 320px, numbers unclipped, emails LTR in RTL, and truncated names in tooltips @scenario:insights-responsive-tables-and-rtl', async ({
    page,
  }) => {
    await enableInsightsConfig(page);
    await routeInsights(page);
    await routeConversations(page);

    await page.setViewportSize({ width: 320, height: 568 });
    await openInsights(page);
    await expect(page.getByRole('region', { name: 'Latest conversations' })).toBeVisible();

    const mobileChecks = await page.evaluate(() => {
      const docOverflow =
        document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const numericOverflows: string[] = [];
      for (const cell of document.querySelectorAll('td .tabular-nums')) {
        if (cell.scrollWidth > cell.clientWidth + 1) {
          numericOverflows.push(
            `${cell.textContent?.trim()} (${cell.scrollWidth}>${cell.clientWidth})`,
          );
        }
      }
      const centeredHeaders: string[] = [];
      /* Visible tables only: a chart's screen-reader table keeps the browser's default. */
      for (const th of document.querySelectorAll('th')) {
        if (!th.closest('.sr-only') && getComputedStyle(th).textAlign === 'center') {
          centeredHeaders.push(th.textContent?.trim() ?? '');
        }
      }
      return { docOverflow, numericOverflows, centeredHeaders };
    });

    expect(mobileChecks.docOverflow).toBeLessThanOrEqual(1);
    expect(mobileChecks.numericOverflows).toEqual([]);
    expect(mobileChecks.centeredHeaders).toEqual([]);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });

    const rtlChecks = await page.evaluate(() => {
      /** The email's own element, not a row that contains it. */
      const email = Array.from(document.querySelectorAll('span')).find(
        (el) => el.textContent === 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
      );
      const input = document.querySelector('input[placeholder*="Search"]') as HTMLElement | null;
      const inputPaddingRight = input ? parseFloat(getComputedStyle(input).paddingRight) : 0;
      return { emailDir: email?.getAttribute('dir'), inputPaddingRight };
    });

    expect(rtlChecks.emailDir).toBe('ltr');
    expect(rtlChecks.inputPaddingRight).toBeGreaterThanOrEqual(32);

    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
    });

    const truncatedEmail = page
      .getByRole('region', { name: 'Latest conversations' })
      .getByText('bartholomew.fitzgerald@northwindindustriesholdings.example.com')
      .first();
    await truncatedEmail.scrollIntoViewIfNeeded();
    await truncatedEmail.hover();
    await expect(
      page.getByRole('tooltip', {
        name: 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
      }),
    ).toBeVisible();
  });

  test('never scrolls the page or its column sideways, from a phone to a wide screen @scenario:insights-no-sideways-scroll', async ({
    page,
  }) => {
    await enableInsightsConfig(page);
    await routeInsights(page);
    await routeConversations(page);
    await openInsights(page);
    const region = page.getByRole('region', { name: 'Latest conversations' });
    await expect(region).toBeVisible();

    for (const width of [320, 768, 1024, 1440, 2560]) {
      await page.setViewportSize({ width, height: 900 });
      const card = await page.locator('section').first().boundingBox();
      await page.mouse.move(card!.x + 24, card!.y + 24);
      await page.mouse.wheel(240, 0);
      const shifted = await page.evaluate(() =>
        [document.scrollingElement!, ...document.querySelectorAll('[role="region"] *')]
          .filter((node) => node.scrollLeft > 0 && !node.closest('table, .overflow-x-auto'))
          .map((node) => `${node.tagName} ${node.scrollLeft}`),
      );
      expect({ width, shifted }).toEqual({ width, shifted: [] });
    }
  });
});
