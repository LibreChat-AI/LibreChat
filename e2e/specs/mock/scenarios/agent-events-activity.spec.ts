import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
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
  listSubscriptions,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';

/**
 * The card's menu stays open behind a dialog it opened and closes a moment after a click
 * elsewhere, so the menu button is pressed only while the menu is closed.
 */
async function choose(page: Page, card: Locator, item: string) {
  const entry = page.getByRole('menuitem', { name: item });
  await expect(async () => {
    if (!(await entry.isVisible())) {
      await card
        .getByRole('button', { name: /^Event subscription options/ })
        .click({ timeout: 2_000 });
    }
    await entry.click({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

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

    const region = await openEvents(page, staged.agent.name);
    const card = region.getByTestId('event-card');
    await choose(page, card, 'Activity');
    const activity = page.getByRole('dialog', { name: 'What events did' });
    const entries = activity.getByTestId('event-activity-entry');
    await expect(entries).toHaveCount(2);
    await expect(entries.nth(0)).toContainText('Skipped');
    await expect(entries.nth(0)).toContainText(
      'A bot caused it, and the subscription leaves bots out.',
    );
    await expect(entries.nth(1)).toContainText('Starts a chat');
    await expect(entries.nth(1).getByRole('link', { name: 'Open the chat' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(activity).toBeHidden();

    /** The test runs a sample through the same rules and starts nothing. */
    const before = await pendingDeliveries(subscription.id);
    await choose(page, card, 'Test with a sample event');
    const tester = page.getByRole('dialog', { name: 'Test with a sample event' });
    await tester.getByRole('button', { name: 'Test', exact: true }).click();
    const result = tester.getByTestId('event-test-result');
    await expect(result).toContainText('It would start a run.');
    const [stored] = (await listSubscriptions(request, token, staged.agent.id)).subscriptions;
    await expect(tester.getByTestId('event-test-input')).toHaveText(stored.prompt);
    expect(await pendingDeliveries(subscription.id)).toBe(before);
  });
});
