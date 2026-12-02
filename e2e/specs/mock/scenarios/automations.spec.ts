import { expect, test } from '@playwright/test';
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

  test('lists a schedule and an event subscription as pipelines, starts either kind, and shows what both did @scenario:automations-page', async ({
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

    /** Both kinds, under their agent, each with its trigger first. */
    await page.goto('/automations');
    await expect(page.getByRole('heading', { level: 1, name: 'Automations' })).toBeVisible();
    const agent = page.getByRole('region', { name: staged.agent.name });
    const scheduleRow = agent.locator(`[data-schedule="${schedule.id}"]`);
    await expect(scheduleRow.locator('[data-step="source"]')).toContainText('Schedule');
    const subscriptionRow = agent.locator(`[data-subscription="${subscription.id}"]`);
    await expect(subscriptionRow.locator('[data-step="source"]')).toContainText('GitHub');

    // The name filter still narrows both kinds in the restyled toolbar.
    const filter = page.getByRole('textbox', { name: 'Filter by name...' });
    await filter.fill(schedule.name);
    await expect(scheduleRow).toBeVisible();
    await expect(subscriptionRow).toHaveCount(0);
    await filter.clear();
    await expect(subscriptionRow).toBeVisible();

    /** A subscription's step opens its dialog on that step. */
    await subscriptionRow.locator('[data-step="conditions"]').click();
    const edit = page.getByRole('dialog', { name: 'Edit event subscription' });
    await expect(edit.getByRole('heading', { name: 'Conditions' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(edit).toBeHidden();

    /** New automation offers each trigger the caller can use; Schedule opens its page. */
    await page.getByTestId('automations-new').click();
    await page.getByRole('menuitem', { name: 'Schedule' }).click();
    const create = page.getByRole('form', { name: 'New schedule' });
    await expect(create).toBeVisible();
    await page.getByRole('button', { name: 'Back to automations' }).click();
    await expect(create).toBeHidden();

    /** Activity lists every scheduled run among the events, each naming its agent. */
    await page.getByRole('tab', { name: 'Activity', exact: true }).click();
    const entries = page.getByTestId('event-activity-entry').filter({ hasText: staged.agent.name });
    await expect(entries.filter({ hasText: 'Scheduled run' })).toHaveCount(2);
    await expect(entries.filter({ hasText: 'A pull request review is submitted' })).toHaveCount(1);

    await page.goto('/automations?trigger=schedule');
    await expect(scheduleRow).toBeVisible();
    await expect(subscriptionRow).toHaveCount(0);

    /** The old Events address still lands here. */
    await page.goto('/events?tab=activity');
    await expect(page).toHaveURL(/\/automations\?tab=activity$/);

    /**
     * The agent builder holds both kinds in one Automations section: the schedule as its
     * pipeline, and the subscription in its Events part.
     */
    await page.goto('/c/new');
    const events = await openEvents(page, staged.agent.name);
    const section = page.getByTestId('agent-automations');
    await expect(section.getByRole('heading', { name: 'Automations' })).toBeVisible();
    await expect(section.locator(`[data-schedule="${schedule.id}"]`)).toBeVisible();
    await expect(events.locator(`[data-subscription="${subscription.id}"]`)).toBeVisible();
    await expect(section.getByTestId('automations-new')).toBeVisible();
  });
});
