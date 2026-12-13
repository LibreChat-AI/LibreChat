import { expect, test } from '@playwright/test';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  requestJson,
  selectMockEndpoint,
  sendMessage,
} from '../helpers';

const route = '/api/agents/session-handoff/';
const enabled =
  process.env.E2E_SESSION_HANDOFF === 'true' && process.env.E2E_MODEL_SPECS_ENFORCE !== 'true';

async function source(page: Page) {
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  expect((await sendMessage(page, 'E2E_REPLY:handoff-source')).ok()).toBe(true);
  await expect(
    page.getByTestId('messages-view').getByText('E2E reply handoff-source'),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/c\/(?!new)[^/]+$/);
  return page.url();
}

async function openMenu(page: Page) {
  await page.getByRole('button', { name: 'Chat options', exact: true }).click();
}

test('does not send handoff requests on a disabled deployment', async ({ page }) => {
  test.skip(enabled || process.env.E2E_MODEL_SPECS_ENFORCE === 'true', 'Default-off profile');
  const requests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes(route)) requests.push(req.url());
  });
  await source(page);
  await openMenu(page);
  await expect(page.getByRole('menuitem', { name: 'Export', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Hand Off Session' })).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('reviews the pinned text and confirms once, even after losing the HTTP acknowledgement', async ({
  page,
}) => {
  test.skip(!enabled, 'Opt in with E2E_SESSION_HANDOFF=true');
  await page.goto(NEW_CHAT_PATH);
  const name = uniqueAgentName('Handoff target');
  const agent = await requestJson<{ id: string }>(page, {
    path: '/api/agents',
    token: await getAccessToken(page),
    method: 'POST',
    body: {
      name,
      instructions: 'Continue the selected chat.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  let confirmations = 0;
  try {
    const original = await source(page);
    await page.route(`**${route}confirmations`, async (request) => {
      confirmations++;
      const response = await request.fetch({ maxRetries: 0 });
      expect(response.ok()).toBe(true);
      await request.abort();
    });
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Hand Off Session' }).click();
    const dialog = page.getByRole('dialog', { name: 'Hand Off Session' });
    await expect(dialog.getByRole('option', { name })).toBeAttached();
    await dialog.getByLabel('Target agent').selectOption(agent.id);
    await dialog.getByLabel('New input').fill('E2E_REPLY:handoff-copy');
    await dialog.getByRole('button', { name: 'Review Selection' }).click();
    await expect(
      dialog
        .getByRole('list', { name: 'Selected transcript (oldest first)' })
        .getByRole('listitem'),
    ).toHaveCount(2);
    await expect(dialog.getByText('E2E reply handoff-source', { exact: true })).toBeVisible();
    await expect(
      dialog.getByText(`Target agent: ${name} (${agent.id})`, { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText('New input: E2E_REPLY:handoff-copy', { exact: true }),
    ).toBeVisible();
    const capture = process.env.E2E_HANDOFF_CAPTURE;
    if (capture) await dialog.screenshot({ path: path.join(capture, 'handoff-confirmation.png') });
    expect(confirmations).toBe(0);
    await dialog.getByRole('button', { name: 'Copy and Start Agent' }).click();
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
    await expect(page).toHaveURL(original);
    await expect(page.getByTestId('messages-view').getByText('E2E reply handoff-copy')).toHaveCount(
      0,
    );
    await page.reload();
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Hand Off Session' }).click();
    await expect
      .poll(async () => {
        const status = await dialog.getByRole('status').textContent();
        if (status?.includes('reply was saved')) return true;
        const check = dialog.getByRole('button', { name: 'Check Status' });
        if (await check.isEnabled().catch(() => false)) await check.click();
        return false;
      })
      .toBe(true);
    await expect(dialog.getByRole('button', { name: 'Copy and Start Agent' })).toHaveCount(0);
    await dialog.getByRole('link', { name: 'Open Copied Chat' }).click();
    await expect(
      page.getByTestId('messages-view').getByText('E2E reply handoff-copy'),
    ).toBeVisible();
    expect(page.url()).not.toBe(original);
    expect(confirmations).toBe(1);
  } finally {
    await cleanupAgent(page, agent.id);
  }
});
