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

  test('a manager connects in Automations, returns to Integrations, and removes it again @scenario:event-connection-from-the-app', async ({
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
    /** New automation offers no event provider while nothing is connected, so it goes straight to
     *  the one thing it can create. */
    const create = page.getByTestId('agent-automations').getByTestId('automations-new');
    await create.click();
    await expect(page.getByRole('form', { name: 'New schedule' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toHaveCount(0);
    const agentPath = new URL(page.url());
    const path = '/automations?tab=connections';
    await page.goto(path);
    await expect(page).toHaveURL(new URL('/workspace/automations/activity', baseURL).href);
    /**
     * The old Connections link opens Settings > Integrations (a tab on desktop, the drilled-in
     * panel on phones); GitHub opens as its own dialog.
     */
    const settings = page.getByRole('dialog', { name: /Settings/i });
    await expect(
      settings.getByRole('tabpanel').getByRole('heading', { name: 'Integrations', level: 3 }),
    ).toBeAttached();
    await settings.getByTestId('integration-github').click();
    const dialog = page.getByRole('dialog', { name: 'GitHub', exact: true });
    await expect(dialog).toBeVisible();
    const dialogA11y = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    expect(dialogA11y.violations).toEqual([]);

    await expect(dialog.getByTestId('event-connection')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Add organization', exact: true }).click();
    const confirmation = `${ACCOUNT} is connected. Its events can now start agent runs.`;
    await expect(page.getByText(confirmation, { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(page).toHaveURL(new URL('/workspace/automations/activity', baseURL).href);
    await expect(dialog).toBeVisible();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/\/installations\/new$/);
    await expect(dialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await expect(dialog.getByTestId('event-connection')).not.toContainText('Paused');
    const bound = await connections(request, token);
    expect(bound.connections.map((entry) => entry.installation)).toEqual([String(INSTALLATION)]);
    expect(binds).toBe(1);
    expect(
      await page.evaluate(() => window.sessionStorage.getItem('events_connect_pending')),
    ).toBeNull();

    // Closing the GitHub dialog shows GitHub among the connected integrations.
    await dialog.getByRole('button', { name: 'Close' }).first().click();
    await expect(dialog).toBeHidden();
    await expect(
      settings.getByText(`Events from ${ACCOUNT}. Your account isn’t connected`),
    ).toBeVisible();

    await page.reload();
    await page.goto(path);
    await settings.getByTestId('integration-github').click();
    await expect(dialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await expect(page.getByText(confirmation, { exact: true })).toHaveCount(0);
    expect(binds).toBe(1);

    /** The agent can now be subscribed. */
    await page.goto(`${agentPath.pathname}${agentPath.search}`);
    const again = await openEvents(page, name);
    await page.getByTestId('agent-automations').getByTestId('automations-new').click();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(again.getByText('This agent is not subscribed to any events')).toBeVisible();

    /** Removing asks first, and says what would stop. */
    await again.getByRole('button', { name: 'Manage connections' }).click();
    await settings.getByTestId('integration-github').click();
    const removeDialog = dialog;
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByTestId('event-connection')).toContainText(ACCOUNT);
    await removeDialog.getByRole('button', { name: `Manage ${ACCOUNT}` }).click();
    await page
      .getByRole('dialog', { name: ACCOUNT })
      .getByRole('button', { name: 'Remove' })
      .click();
    const ask = page.getByRole('alertdialog', { name: 'Remove connection' });
    await expect(ask).toContainText(
      'Event subscriptions that stop: 0. Watched pull requests that stop: 0.',
    );
    await ask.getByRole('button', { name: 'Remove' }).click();
    /* Until the removal is answered the question hides this dialog, whose rows then count zero. */
    await expect(ask).toHaveCount(0);
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByTestId('event-connection')).toHaveCount(0);
    expect((await connections(request, token)).connections).toEqual([]);
  });
});
