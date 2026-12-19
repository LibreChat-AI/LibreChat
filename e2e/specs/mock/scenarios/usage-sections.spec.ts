import { expect, test } from '../fixtures';

test('usage follows the dashboard period even without conversations @scenario:usage-sections', async ({
  page,
}) => {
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
