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

const quiet = {
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalCost: null,
  newUsers: null,
};

function buildResiliencePayload(): TInsightsResponse {
  return {
    scope: 'agents',
    agents: [{ id: 'agent-1', name: 'Alpha Analyst' }],
    range: { from: '2026-11-27T00:00:00.000Z', to: '2026-12-04T00:00:00.000Z', bucket: 'day' },
    summary: {
      totalConversations: 1_300_000,
      totalUsers: 1_000_000,
      totalMessages: 98_800_000,
      totalTokens: 12_300_000_000,
      totalCost: null,
      newUsers: null,
    },
    previous: quiet,
    previousTimeline: [],
    models: [],
    endpoints: [],
    topAgents: [],
    heatmap: [],
    quality: { responses: 0, errors: 0, positive: 0, negative: 0 },
    timeline: [
      { date: '', conversations: 10, users: 4, messages: 20, totalTokens: 400 },
      { date: 'not-a-date', conversations: 25, users: 8, messages: 50, totalTokens: 900 },
      { date: '2026-02-30', conversations: 15, users: 6, messages: 30, totalTokens: 600 },
      { date: '2026-12-04', conversations: 42, users: 12, messages: 90, totalTokens: 1800 },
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

test.describe('Insights resilience, pagination, tables, and sparkline', () => {
  test('renders invalid, empty, legacy, and bounded future dates safely with singular agent copy and keyboard/hover sparkline @scenario:insights-invalid-dates-and-sparkline', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await enableInsightsConfig(page);
    await routeInsights(page);
    await routeConversations(page);

    await page.goto('/insights');
    await expect(page.getByRole('heading', { name: 'Insights' })).toBeVisible();
    await expect(page.getByText('1 agent', { exact: true })).toBeVisible();
    await expect(page.getByText('All 1 agents')).toHaveCount(0);
    await expect(page.getByText('—').first()).toBeVisible();
    await expect(page.getByText(/in [23]d/)).toBeVisible();

    const sparkline = page.getByRole('img', { name: /Conversations over time/i });
    await sparkline.focus();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toContainText('Dec 4, 2026');
    await expect(tooltip).toContainText('42');

    await page.keyboard.press('ArrowLeft');
    await expect(tooltip).toContainText('—');
    await expect(tooltip).toContainText('15');

    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);

    await sparkline.scrollIntoViewIfNeeded();
    const box = await sparkline.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height / 2);
      await expect(tooltip).toBeVisible();
      const transform = await tooltip.evaluate((el) => (el as HTMLElement).style.transform);
      expect(transform).toContain('translate3d(');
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

    await page.goto('/insights');
    await expect(page.getByText('No data yet').first()).toBeVisible();
    await expect(page.getByText(/Page 1 of 0/)).toHaveCount(0);

    mode = 'shrinking-pages';
    await page.reload();
    await expect(page.getByText('Page 1 of 3')).toBeVisible();

    const prev = page.getByRole('button', { name: 'Prev' });
    const next = page.getByRole('button', { name: 'Next' });

    await next.click();
    await expect(page.getByText('Page 2 of 3')).toBeVisible();

    await next.click();
    await expect(page.getByText('Page 3 of 1')).toBeVisible();
    await expect(prev).toBeEnabled();
    await expect(next).toBeDisabled();

    await prev.click();
    await expect(page.getByText('Page 1 of 1')).toBeVisible();
    await expect(page.getByText('Bounded future timestamp check')).toBeVisible();
    expect(requestedPages.slice(-2)).toEqual([3, 1]);
  });

  test('keeps tables aligned, numeric cells unclipped at 320px, emails LTR-truncated in RTL, and truncated tooltips working @scenario:insights-responsive-tables-and-rtl', async ({
    page,
  }) => {
    await enableInsightsConfig(page);
    await routeInsights(page);
    await routeConversations(page);

    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/insights');
    await expect(page.getByRole('heading', { name: 'Insights' })).toBeVisible();

    const mobileChecks = await page.evaluate(() => {
      const docOverflow =
        document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const numericOverflows: string[] = [];
      for (const td of document.querySelectorAll('td.tabular-nums')) {
        if (td.scrollWidth > td.clientWidth + 1) {
          numericOverflows.push(`${td.textContent?.trim()} (${td.scrollWidth}>${td.clientWidth})`);
        }
      }
      const centeredHeaders: string[] = [];
      for (const th of document.querySelectorAll('th')) {
        const align = getComputedStyle(th).textAlign;
        if (align === 'center') {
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
      const email = Array.from(document.querySelectorAll('span')).find((el) =>
        el.textContent?.includes('bartholomew.fitzgerald@northwindindustriesholdings.example.com'),
      );
      const input = document.querySelector('input[placeholder*="Search"]') as HTMLElement | null;
      const inputPaddingRight = input ? parseFloat(getComputedStyle(input).paddingRight) : 0;
      return {
        emailDir: email?.getAttribute('dir'),
        inputPaddingRight,
      };
    });

    expect(rtlChecks.emailDir).toBe('ltr');
    expect(rtlChecks.inputPaddingRight).toBeGreaterThanOrEqual(32);

    await page.evaluate(() => {
      document.documentElement.dir = 'ltr';
    });

    const truncatedEmail = page
      .locator('table')
      .nth(2)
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
});
