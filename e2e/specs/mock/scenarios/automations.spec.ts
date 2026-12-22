import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext } from '@playwright/test';
import {
  stage,
  review,
  deliver,
  subscribe,
  latestRuns,
  allowTools,
  openEvents,
  undoAfterEach,
  setRuntimeEvents,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { openAutomations, newAutomation } from '../automations.helpers';
import { getAccessToken } from '../helpers';

type Schedule = { id: string; name: string; lastRun?: { firedAt?: string } };

async function api<T>(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body !== undefined && { data: body }),
  });
  expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

test.describe('automations', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('lists schedules and event triggers in the panel, shows all runs in Activity table, redirects legacy URLs, and passes axe @scenario:automations-page', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((client) => restoreRuntimeEvents(client, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Automations');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    await allowTools(request, token, subscription.id);

    const schedule = await api<Schedule>(request, token, 'POST', '/api/schedules', {
      name: `Automations digest ${Date.now()}`,
      prompt: 'Summarize what happened today',
      agent_id: staged.agent.id,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      clientRequestId: `automations-${Date.now()}`,
    });
    undo.push(async (client) => {
      await api(client, token, 'DELETE', `/api/schedules/${encodeURIComponent(schedule.id)}`);
    });

    /**
     * Two scheduled runs and one event: Activity lists every run a schedule made, not only its
     * latest. A second Run now waits until the first has settled, so it is its own occurrence.
     */
    const lastFired = async () =>
      (
        await api<Schedule>(
          request,
          token,
          'GET',
          `/api/schedules/${encodeURIComponent(schedule.id)}`,
        )
      ).lastRun?.firedAt;
    await api(request, token, 'POST', `/api/schedules/${encodeURIComponent(schedule.id)}/run`, {});
    await expect.poll(lastFired, { timeout: 90_000 }).not.toBeUndefined();
    const first = await lastFired();
    await expect
      .poll(
        async () =>
          (
            await request.fetch(`/api/schedules/${encodeURIComponent(schedule.id)}/run`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
              data: {},
            })
          ).ok(),
        { timeout: 60_000, intervals: [1_000, 2_000] },
      )
      .toBe(true);
    await expect.poll(lastFired, { timeout: 90_000 }).not.toBe(first);
    const ran = await deliver(request, 'pull_request_review', review(81, 8101));
    expect(ran.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await expect.poll(() => pendingDeliveries(subscription.id), { timeout: 90_000 }).toBe(0);
    await expect
      .poll(async () => (await latestRuns(request, token, subscription.id)).map((r) => r.status), {
        timeout: 60_000,
      })
      .toEqual(['success']);

    /** Reload after enabling runtime events so startupConfig picks up agentEventsEnabled. */
    await page.goto('/c/new');
    /** Both kinds in the Automations side panel, searchable across schedules and event triggers. */
    const panel = await openAutomations(page);
    const scheduleRow = panel.locator(`[data-automation-id="${schedule.id}"]`);
    const subscriptionRow = panel.locator(`[data-automation-id="${subscription.id}"]`);
    await expect(scheduleRow).toBeVisible();
    await expect(subscriptionRow).toBeVisible();

    const filter = panel.getByRole('textbox', { name: 'Search automations' });
    await filter.fill(schedule.name);
    await expect(scheduleRow).toBeVisible();
    await expect(subscriptionRow).toHaveCount(0);
    await filter.clear();
    await expect(subscriptionRow).toBeVisible();

    /** Create menu opens the in-panel schedule editor cleanly. */
    await newAutomation(page).click();
    await page.getByRole('menuitem', { name: 'Schedule' }).click();
    const create = page.getByRole('form', { name: 'New schedule' });
    await expect(create).toBeVisible();
    await page.getByRole('button', { name: 'Back to automations' }).click();
    await expect(create).toBeHidden();

    /** The Activity page renders Activity in VirtualizedDataTable with every scheduled run and event. */
    await page.goto('/automations');
    await expect(page.getByRole('heading', { level: 1, name: 'Activity' })).toBeVisible();
    const entries = page.getByTestId('event-activity-entry').filter({ hasText: staged.agent.name });
    await expect(entries.filter({ hasText: schedule.name })).toHaveCount(2);
    await expect(entries.filter({ hasText: 'A pull request review is submitted' })).toHaveCount(1);

    const activityScan = await new AxeBuilder({ page })
      .include('[data-testid="automations-activity-page"]')
      .analyze();
    expect(activityScan.violations).toEqual([]);

    /** Filtering Activity by ?automation= narrows to just that schedule's runs. */
    await page.goto(`/automations?automation=schedule:${encodeURIComponent(schedule.id)}`);
    const filteredEntries = page.getByTestId('event-activity-entry');
    await expect(filteredEntries.filter({ hasText: schedule.name })).toHaveCount(2);
    await expect(
      filteredEntries.filter({ hasText: 'A pull request review is submitted' }),
    ).toHaveCount(0);

    /** Legacy `/events` and `?tab=` URLs redirect cleanly. */
    await page.goto('/events?tab=activity');
    await expect(page).toHaveURL(/\/workspace\/automations\/activity$/);

    await page.goto('/events?tab=all');
    await expect(page).toHaveURL(/\/workspace\/automations\/activity\?scope=everyone$/);

    await page.goto('/c/new');
    const section = await openEvents(page, staged.agent.name);
    await expect(section.getByRole('heading', { name: 'Automations', exact: true })).toHaveCount(1);
    await expect(section.getByRole('heading', { name: 'Events', exact: true })).toHaveCount(0);
  });
});
