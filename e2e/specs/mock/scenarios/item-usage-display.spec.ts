import { randomUUID } from 'node:crypto';
import { getAccessToken, requestJson } from '../helpers';
import { expect, test } from '../fixtures';

test('a prompt owner changes the usage period without retaining restricted data @scenario:item-usage-display', async ({
  page,
}) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        interface: { ...config.interface, usageStats: true, sidebarPresentation: 'workspace' },
      },
    });
  });
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const { group } = await requestJson<{ group: { _id: string } }>(page, {
    token,
    path: '/api/prompts',
    method: 'POST',
    body: {
      prompt: { prompt: 'Draft a short outline.', type: 'text' },
      group: { name: 'Outline ' + randomUUID() },
    },
  });
  try {
    await page.route('**/api/insights/usage/item?**', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('days') === '90') return route.fulfill({ status: 500 });
      const item = { kind: 'prompt', itemId: group._id, name: 'Outline' };
      const lastUsed = new Date().toISOString();
      const json =
        params.get('days') === '7'
          ? { ...item, uses: 3, users: 2, limited: true }
          : {
              ...item,
              uses: 17,
              users: 8,
              limited: false,
              partial: true,
              failed: 0,
              lastUsed,
              daily: [{ date: lastUsed.slice(0, 10), uses: 17, failed: 0 }],
            };
      await route.fulfill({ json });
    });
    await page.goto('/workspace/prompts?prompt=' + group._id);
    const block = page.getByRole('region', { name: 'Usage', exact: true });
    await expect(block.getByText('Daily uses', { exact: true }).first()).toBeVisible();
    await expect(block.getByText('Last used')).toBeVisible();
    await block.getByText('30 days').click();
    await page.getByRole('option', { name: '7 days' }).click();
    await expect(block.getByText('Limited data')).toBeVisible();
    await expect(block.getByText('Last used')).toHaveCount(0);
    await expect(block.getByText('Daily uses')).toHaveCount(0);
    await block.getByText('7 days').click();
    await page.getByRole('option', { name: '90 days' }).click();
    await expect(block.getByText('Could not load usage')).toBeVisible();
    await expect(block.getByText('Limited data')).toHaveCount(0);
    await expect(block.getByText(/Retrying automatically in [345]s/)).toBeVisible({
      timeout: 10000,
    });
    await page.route('**/api/insights/usage/item?**', (route) => route.fulfill({ status: 404 }));
    await block.getByRole('button', { name: 'Try again' }).click();
    await expect(block).toHaveCount(0);
  } finally {
    await requestJson(page, { token, method: 'DELETE', path: '/api/prompts/groups/' + group._id });
  }
});
