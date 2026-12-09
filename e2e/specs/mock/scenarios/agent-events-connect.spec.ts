import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext } from '@playwright/test';
import {
  ACCOUNT,
  openEvents,
  undoAfterEach,
  setRuntimeEvents,
  restoreRuntimeEvents,
} from '../events.helpers';
import { uniqueAgentName } from '../agents.helpers';
import { getAccessToken } from '../helpers';

/** What the fake GitHub App (`e2e/setup/fake-github-app.js`) holds and redeems. */
const INSTALLATION = 4400;
const CODE = 'e2e-events-code';
const SETUP = '/api/agents/events/setup';

type Listed = { connections: Array<{ id: string; installation: string }> };
type Failed = { letters: Array<{ id: string }> };

async function connections(request: APIRequestContext, token: string): Promise<Listed> {
  const response = await request.get(`${SETUP}/connections`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as Listed;
  await response.dispose();
  return body;
}

/**
 * Failed deliveries belong to the tenant, not to the spec whose run failed, and they outlive it:
 * a queued turn another spec left dead would otherwise decide what the dialog lists here. This
 * spec starts from none, dismissing them through the route the dialog dismisses them with.
 */
async function dismissFailedDeliveries(request: APIRequestContext, token: string): Promise<void> {
  const headers = { Authorization: `Bearer ${token}` };
  const failed = async (): Promise<Failed> => {
    const response = await request.get(`${SETUP}/dead?limit=200`, { headers });
    const body = (await response.json()) as Failed;
    await response.dispose();
    return body;
  };
  for (const { id } of (await failed()).letters) {
    const response = await request.delete(`${SETUP}/dead/${encodeURIComponent(id)}`, { headers });
    await response.dispose();
  }
  expect((await failed()).letters, 'failed deliveries that could not be dismissed').toEqual([]);
}

/**
 * Setting events up from the app itself: whoever holds the events grants connects a provider
 * account from Automations, leaves for the provider in the same tab, and lands back in
 * Connections. The fake install page returns a code, installation and state to the callback.
 */
test.describe('connecting an account for agent events from the app', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('a manager connects in Automations, returns to Connections, and removes it again @scenario:event-connection-from-the-app', async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);

    const name = uniqueAgentName('Events connect');
    const created = await request.post('/api/agents', {
      headers: { Authorization: `Bearer ${token}` },
      data: { name, provider: 'Mock Provider A', model: 'mock-model-a', tools: [] },
    });
    expect(created.status()).toBe(201);
    const agent = (await created.json()) as { id: string };
    await created.dispose();
    undo.push(async (api) => {
      const headers = { Authorization: `Bearer ${token}` };
      for (const connection of (await connections(api, token)).connections) {
        await api.delete(`${SETUP}/connections/${encodeURIComponent(connection.id)}`, { headers });
      }
      await api.delete(`/api/agents/${encodeURIComponent(agent.id)}`, { headers });
    });
    expect((await connections(request, token)).connections).toEqual([]);
    await dismissFailedDeliveries(request, token);

    /** GitHub's side of an install: back to the Callback URL with what it was handed. */
    const left: string[] = [];
    let binds = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === `${SETUP}/connections`) {
        binds++;
      }
    });
    await page.route(/^https:\/\/localhost:\d+\/github-apps\//, async (route) => {
      const url = new URL(route.request().url());
      left.push(url.pathname);
      const back = new URL('/events/connect/github', baseURL);
      back.searchParams.set('code', CODE);
      back.searchParams.set('installation_id', String(INSTALLATION));
      back.searchParams.set('setup_action', 'install');
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><script>location.replace(${JSON.stringify(back.href)})</script>`,
      });
    });
    /** Nothing is connected: a manager is offered the way to connect, not told to ask. */
    const region = await openEvents(page, name);
    await expect(
      region.getByText(
        'No account is connected to send events yet. Connect one so agents can be subscribed.',
      ),
    ).toBeVisible();
    /** New automation offers no event provider while nothing is connected. */
    const create = page.getByTestId('agent-automations').getByTestId('automations-new');
    await create.click();
    await expect(page.getByRole('menuitem', { name: 'Schedule' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    const agentPath = new URL(page.url());
    const path = '/automations?tab=connections';
    await page.goto(path);
    await expect(page).toHaveURL(new URL('/workspace/automations/activity', baseURL).href);
    const dialog = page.getByRole('dialog', { name: 'Connections' });
    await expect(dialog).toBeVisible();
    const dialogA11y = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(dialogA11y.violations).toEqual([]);

    const github = dialog.getByRole('button', { name: /^GitHub / });
    await expect(github).toHaveAccessibleName(/Not connected/);
    await github.click();
    await expect(dialog.getByText('Nothing is connected yet.')).toBeVisible();
    await expect(dialog.getByText('No delivery has failed for good.')).toBeVisible();
    /** Operators still register the provider-facing Callback URL. */
    await dialog.getByText('Setup details for administrators').click();
    await expect(dialog.getByText(`${baseURL}/events/connect/github`)).toBeVisible();

    await dialog.getByRole('button', { name: 'Connect GitHub' }).click();
    const confirmation = `${ACCOUNT} is connected. Its events can now start agent runs.`;
    await expect(page.getByText(confirmation, { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(page).toHaveURL(new URL('/workspace/automations/activity', baseURL).href);
    await expect(dialog).toBeVisible();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/\/installations\/new$/);
    await github.click();
    await expect(dialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await expect(dialog.getByTestId('event-connection')).toContainText('Active');
    const bound = await connections(request, token);
    expect(bound.connections.map((entry) => entry.installation)).toEqual([String(INSTALLATION)]);
    expect(binds).toBe(1);
    expect(
      await page.evaluate(() => window.sessionStorage.getItem('events_connect_pending')),
    ).toBeNull();

    // Closing the Connections dialog reveals the Settings > Account > Connected accounts row.
    await dialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(dialog).toBeHidden();
    const settingsRow = page.getByTestId('settings-event-connections');
    await expect(settingsRow).toBeVisible();
    await expect(settingsRow).toContainText('1 connection active');

    await page.reload();
    await page.goto(path);
    await expect(dialog).toBeVisible();
    await github.click();
    await expect(dialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await expect(page.getByText(confirmation, { exact: true })).toHaveCount(0);
    expect(binds).toBe(1);

    /** The agent can now be subscribed. */
    await page.goto(`${agentPath.pathname}${agentPath.search}`);
    const again = await openEvents(page, name);
    await page.getByTestId('agent-automations').getByTestId('automations-new').click();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(again.getByText('This agent is not subscribed to any events.')).toBeVisible();

    /** Removing asks first, and says what would stop. */
    await again.getByRole('button', { name: 'Manage connections' }).click();
    const removeDialog = page.getByRole('dialog', { name: 'Connections' });
    await expect(removeDialog).toBeVisible();
    await removeDialog.getByRole('button', { name: /^GitHub / }).click();
    await expect(removeDialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await removeDialog.getByRole('button', { name: `Connection options: ${ACCOUNT}` }).click();
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    const ask = page.getByRole('dialog', { name: 'Remove connection' });
    await expect(ask.getByTestId('connection-usage')).toHaveText(
      'Event subscriptions that stop: 0. Watched pull requests that stop: 0.',
    );
    await ask.getByRole('button', { name: 'Remove' }).click();
    await expect(removeDialog.getByText('Nothing is connected yet.')).toBeVisible();
    expect((await connections(request, token)).connections).toEqual([]);
  });
});
