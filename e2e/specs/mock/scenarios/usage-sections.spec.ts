import { expect, test } from '../fixtures';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('sidebarPresentation', JSON.stringify('workspace'));
  });
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        insightsEnabled: true,
        interface: { ...config.interface, usageStats: true },
      },
    });
  });
  await page.route('**/api/insights/access', (route) =>
    route.fulfill({ json: { access: true, scopes: ['all'] } }),
  );
  const summary = { totalMessages: 0, totalConversations: 0 };
  const to = new Date().toISOString();
  await page.route('**/api/insights?*', (route) =>
    route.fulfill({
      json: {
        scope: 'all',
        agents: [],
        range: { from: to, to, bucket: 'day' },
        summary,
        previous: summary,
        churnedUsers: [],
      },
    }),
  );
  await page.route('**/api/insights/usage/sections?*', (route) => {
    const days = new URL(route.request().url()).searchParams.get('days');
    const uses = days === '30' ? 214 : 59;
    return route.fulfill({
      json: ['skill', 'prompt', 'mcp', 'agent'].map((kind) => ({
        kind,
        uses: kind === 'prompt' ? uses : 0,
        users: kind === 'prompt' ? 8 : 0,
        items:
          kind === 'prompt' ? [{ name: 'Project notes', itemId: 'notes', uses, users: 8 }] : [],
        daily: [{ date: to.slice(0, 10), uses }],
      })),
    });
  });
  await page.route('**/api/insights/usage/comparison?*', (route) =>
    route.fulfill({ json: { page: 1, items: [], hasMore: false } }),
  );
});

test('usage follows the dashboard period even without conversations @scenario:usage-sections', async ({
  page,
}) => {
  await page.goto('/workspace/insights');
  const usage = page.getByRole('region', { name: 'Usage', exact: true });
  await expect(usage.getByText('Project notes').first()).toBeVisible();
  await expect(usage.getByText('59', { exact: true }).first()).toBeVisible();
  await page.getByText(/^(Last 30 days|30d)$/).click();
  await expect(usage.getByText('214', { exact: true }).first()).toBeVisible();
  await page.route('**/api/insights/usage/sections?*', (route) => route.fulfill({ status: 403 }));
  await page.getByText(/^(Last 7 days|7d)$/).click();
  await expect(page.getByText('No activity in this period')).toBeVisible();
  await expect(usage).toHaveCount(0);
});

test('comparison sorts, filters, and rechecks the item on open @scenario:usage-comparison', async ({
  page,
}) => {
  const skill = { kind: 'skill', itemId: 'brief', name: 'Research brief', uses: 83, users: 21 };
  const prompt = { kind: 'prompt', itemId: 'recap', name: 'Weekly recap', uses: 46, users: 24 };
  await page.route('**/api/insights/usage/comparison?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    let items = [skill, prompt];
    if (params.get('order') === 'asc') items.reverse();
    if (params.has('kind')) items = items.filter((item) => item.kind === params.get('kind'));
    return route.fulfill({ json: { page: 1, items, hasMore: false } });
  });
  await page.route('**/api/insights/usage/item?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('days') !== '7' || params.get('itemId') !== 'recap') {
      return route.fulfill({ status: 404 });
    }
    return route.fulfill({ json: { ...prompt, limited: false, daily: [], partial: false } });
  });
  await page.goto('/workspace/insights');
  const table = page.getByRole('region', { name: 'Compare usage' });
  const first = table.getByRole('row').nth(1);
  await expect(first).toContainText('Research brief');
  await table.getByRole('button', { name: 'Uses', exact: true }).click();
  await expect(first).toContainText('Weekly recap');
  await first.click();
  const report = page.getByRole('dialog');
  await expect(report.getByText('46', { exact: true }).first()).toBeVisible();
  const refreshed = page.waitForResponse('**/api/insights/usage/sections?*');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
  await expect(report.getByText('46', { exact: true }).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(report).toHaveCount(0);
  await table.getByText('All', { exact: true }).click();
  await page.getByRole('option', { name: 'Skill', exact: true }).click();
  await expect(table.getByText('Weekly recap')).toHaveCount(0);
  await table.getByRole('button', { name: 'Research brief' }).press('Enter');
  await expect(page.getByRole('dialog')).toContainText('This item is no longer available.');
});
