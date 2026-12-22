import { expect, test } from '@playwright/test';
import {
  stage,
  review,
  deliver,
  subscribe,
  latestRuns,
  allowTools,
  undoAfterEach,
  setRuntimeEvents,
  listSubscriptions,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { openAgentEventEditor } from '../automations.helpers';
import { getAccessToken } from '../helpers';

test.describe("a subscription's activity", () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('shows what each event did and why, and a test shows the instructions a sample would send @scenario:event-activity-and-test', async ({
    page,
    request,
  }) => {
    test.setTimeout(150_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events activity');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    await allowTools(request, token, subscription.id);

    /** One event runs; one is turned away because a bot caused it. */
    const ran = await deliver(request, 'pull_request_review', review(71, 7101));
    expect(ran.body).toMatchObject({ code: 'routed', enqueued: 1 });
    const byBot = review(72, 7201, 'ci-bot[bot]') as Record<string, Record<string, unknown>>;
    byBot.sender.type = 'Bot';
    (byBot.review.user as Record<string, unknown>).type = 'Bot';
    const bot = await deliver(request, 'pull_request_review', byBot);
    expect(bot.body).toMatchObject({ code: 'routed', enqueued: 0, skipped: { bot: 1 } });
    await expect.poll(() => pendingDeliveries(subscription.id), { timeout: 90_000 }).toBe(0);
    await expect
      .poll(async () => (await latestRuns(request, token, subscription.id)).map((r) => r.status), {
        timeout: 60_000,
      })
      .toEqual(['success']);

    /** Open the subscription in the Automations side panel and run a sample test first. */
    const editor = await openAgentEventEditor(page, staged.agent.name);
    const before = await pendingDeliveries(subscription.id);
    await editor.getByRole('button', { name: 'Test with a sample event' }).click();
    const tester = page.getByRole('dialog', { name: 'Test with a sample event' });
    await tester.getByRole('button', { name: 'Test', exact: true }).click();
    const result = tester.getByTestId('event-test-result');
    await expect(result).toContainText('It would start a run.');
    const [stored] = (await listSubscriptions(request, token, staged.agent.id)).subscriptions;
    await expect(tester.getByTestId('event-test-input')).toHaveText(stored.prompt);
    expect(await pendingDeliveries(subscription.id)).toBe(before);
    await page.keyboard.press('Escape');
    await expect(tester).toBeHidden();

    /** Follow View all to the filtered Activity table showing both the skipped and succeeded events. */
    await editor.getByRole('link', { name: 'View all' }).click();
    await expect(page).toHaveURL(
      new RegExp(
        `/workspace/automations/activity\\?automation=${encodeURIComponent(`event:${subscription.id}`)}`,
      ),
    );
    const activity = page.getByTestId('automations-activity-page');
    await expect(activity).toBeVisible();
    const rows = activity.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Skipped');
    await expect(rows.nth(0)).toContainText(
      'A bot caused it, and the subscription leaves bots out.',
    );
    await expect(rows.nth(1)).toContainText('Ran');
    await expect(rows.nth(1).getByRole('link', { name: 'Open chat' })).toBeVisible();
  });
});
