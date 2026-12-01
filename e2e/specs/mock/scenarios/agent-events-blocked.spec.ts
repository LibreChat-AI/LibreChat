import { expect, test } from '@playwright/test';
import {
  stage,
  review,
  deliver,
  subscribe,
  latestRuns,
  allowTools,
  openEvents,
  undoAfterEach,
  conversationIds,
  setRuntimeEvents,
  listSubscriptions,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';

/**
 * A deployment whose run collection still carries the unique indexes of earlier releases cannot
 * put an event subscription's run on record, so it turns every event away. That is the lane
 * today: its database is built from a schema that still declares those indexes. This file goes
 * when the indexes do; `agent-events-runs.spec.ts` then holds what an event starts.
 */
test.describe('agent events while their runs cannot be recorded', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('the Events section says events cannot start runs, and a routed event starts nothing @scenario:event-runs-blocked-until-upgrade', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events blocked');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    await allowTools(request, token, subscription.id);

    /** The list itself says the deployment cannot record a run, and the section shows it. */
    expect((await listSubscriptions(request, token, staged.agent.id)).recorded).toBe(false);
    const region = await openEvents(page, staged.agent.name);
    await expect(region.getByTestId('event-card')).toHaveCount(1);
    await expect(
      region.getByRole('alert').filter({ hasText: 'Events cannot start runs on this deployment' }),
    ).toBeVisible();

    /** The event is still verified, routed and queued: the refusal comes when it fires. */
    const before = await conversationIds(staged.userId);
    const routed = await deliver(request, 'pull_request_review', review(42, 4301));
    expect(routed.status).toBe(202);
    expect(routed.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await expect
      .poll(() => pendingDeliveries(subscription.id), {
        timeout: 60_000,
        intervals: [250, 500, 1000],
      })
      .toBe(0);

    /** Fired and turned away: no conversation, no run row, nothing on the card. */
    expect(await conversationIds(staged.userId)).toEqual(before);
    expect(await latestRuns(request, token, subscription.id)).toEqual([]);
    const reopened = await openEvents(page, staged.agent.name);
    await expect(reopened.getByTestId('event-card')).toHaveCount(1);
    await expect(reopened.getByText('No event has arrived yet.')).toBeVisible();
  });
});
