import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import {
  REPO,
  stage,
  checks,
  review,
  thread,
  deliver,
  subscribe,
  latestRuns,
  allowTools,
  EVENT_REPLY,
  SUBSCRIPTIONS,
  reviewComment,
  undoAfterEach,
  conversationIds,
  setRuntimeEvents,
  listSubscriptions,
  postedComments,
  pendingDeliveries,
  restoreRuntimeEvents,
} from '../events.helpers';
import { openAgentEventEditor } from '../automations.helpers';
import { getAccessToken, sendMessageAndWaitForCompletion } from '../helpers';

/**
 * Every delivery queued for the subscription has fired and its turn was admitted; the turn itself
 * may still be running, and the conversation it starts is stored only as it runs, so a spec that
 * counts conversations waits for `settled` first.
 */
async function drained(subscriptionId: string) {
  await expect
    .poll(() => pendingDeliveries(subscriptionId), {
      timeout: 90_000,
      intervals: [250, 500, 1000],
    })
    .toBe(0);
}

/**
 * Waits for the subscription's run rows to read `statuses`, newest first. A drained queue only
 * means each turn was admitted; the row settles when the turn ends.
 */
async function settled(
  request: APIRequestContext,
  token: string,
  subscriptionId: string,
  statuses: string[],
) {
  await expect
    .poll(async () => (await latestRuns(request, token, subscriptionId)).map((r) => r.status), {
      timeout: 60_000,
      intervals: [250, 500, 1000],
    })
    .toEqual(statuses);
}

async function setEnabled(
  request: APIRequestContext,
  token: string,
  agentId: string,
  enabled: boolean,
) {
  const [current] = (await listSubscriptions(request, token, agentId)).subscriptions;
  const changed = await request.patch(`${SUBSCRIPTIONS}/${encodeURIComponent(current.id)}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { enabled, expectedRevision: current.revision },
  });
  expect(changed.status(), await changed.text()).toBe(200);
}

/**
 * What an event starts, against the fake GitHub App (`e2e/setup/fake-github-app.js`): the model
 * is the lane's fake and answers every event with `EVENT_REPLY`; signatures, routing, the trigger
 * queue, the runs, their records and the browser are real. Each scenario turns events on for
 * itself, and they are turned off again after it, so the file runs in the serial project.
 */
test.describe('agent events that start runs', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('a watched pull request sends its review and its checks into the open conversation until the agent stops watching @scenario:watched-pull-request-events-arrive-as-turns', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events watch');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      watch: true,
    });
    await allowTools(request, token, subscription.id);
    const item = `${REPO}#60`;

    /** The tools are offered in a saved conversation, so the agent watches on its second turn. */
    await page.goto(`/c/new?endpoint=agents&agent_id=${encodeURIComponent(staged.agent.id)}`);
    const first = await sendMessageAndWaitForCompletion(page, 'Hello before watching.');
    const watching = ((await first.json()) as { conversationId: string }).conversationId;
    /** A public repository the install reads but does not hold sends no events: refused. */
    const outside = 'example-org/public-docs#3';
    await sendMessageAndWaitForCompletion(page, `Follow this too. E2E_WATCH:${outside}`);
    await expect(page.getByText(`E2E watch called for ${outside}`).first()).toBeVisible();
    await sendMessageAndWaitForCompletion(page, `Follow this one. E2E_WATCH:${item}`);
    await expect(page.getByText(`E2E watch called for ${item}`).first()).toBeVisible();
    const follows = page.getByRole('list', {
      name: 'Pull requests and issues this conversation follows',
    });
    await expect(follows).toContainText(`Watching ${item}`);
    await expect(follows.getByRole('listitem')).toHaveCount(1);
    const conversations = await conversationIds(staged.userId, staged.agent.id);
    const replies = page.getByText(EVENT_REPLY, { exact: true });
    await expect(replies).toHaveCount(0);

    /** A review: one more turn here, drawn in the tab that is already open, and no new chat. */
    const reviewed = await deliver(request, 'pull_request_review', review(60, 6001));
    expect(reviewed.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: { watched: 1 } });
    await expect(
      page.getByText(`Review submitted on ${item} by example-reviewer`, { exact: true }),
    ).toBeAttached({ timeout: 60_000 });
    await expect(replies).toHaveCount(1, { timeout: 60_000 });

    /** The checks finishing: another. */
    const checked = await deliver(request, 'check_suite', checks(60, 6002));
    expect(checked.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: { watched: 1 } });
    await expect(page.getByText(new RegExp(`^Checks finished on ${item} by `))).toBeAttached({
      timeout: 60_000,
    });
    await expect(replies).toHaveCount(2, { timeout: 60_000 });
    await drained(subscription.id);
    expect(await conversationIds(staged.userId, staged.agent.id)).toEqual(conversations);
    expect(page.url()).toContain(watching);

    /** The agent stops watching: the row goes, and the next review starts a chat of its own. */
    await sendMessageAndWaitForCompletion(page, `That is enough. E2E_UNWATCH:${item}`);
    await expect(page.getByText(`E2E unwatch called for ${item}`).first()).toBeVisible();
    await expect(follows).toHaveCount(0);
    const before = await thread(watching);
    const later = await deliver(request, 'pull_request_review', review(60, 6003));
    expect(later.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: {} });
    await expect
      .poll(async () => (await conversationIds(staged.userId, staged.agent.id)).length, {
        timeout: 60_000,
      })
      .toBe(conversations.length + 1);
    await drained(subscription.id);
    expect(await thread(watching)).toEqual(before);
    await expect(replies).toHaveCount(2);
  });

  test('a burst of events about one pull request inside the gather window arrives as one turn @scenario:event-burst-gathered-into-one-turn', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events burst');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      window: { ms: 4000 },
    });
    await allowTools(request, token, subscription.id);
    const conversations = await conversationIds(staged.userId, staged.agent.id);

    /** A review, a comment on it and the checks, all on #50 and all inside four seconds. */
    for (const [event, payload] of [
      ['pull_request_review', review(50, 5001)],
      ['pull_request_review_comment', reviewComment(50, 5002)],
      ['check_suite', checks(50, 5003)],
    ] as const) {
      const answer = await deliver(request, event, payload);
      expect(answer.status).toBe(202);
      expect(answer.body).toMatchObject({ code: 'routed', enqueued: 1 });
    }
    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);

    /** One conversation, one run on record, one turn that names all three. */
    const after = await conversationIds(staged.userId, staged.agent.id);
    expect(after).toHaveLength(conversations.length + 1);
    const started = after.filter((id) => !conversations.includes(id))[0];
    await page.goto(`/c/${encodeURIComponent(started)}`);
    await expect(page.getByText(`3 events on ${REPO}#50`, { exact: true })).toBeAttached();
    await expect(page.getByText(EVENT_REPLY, { exact: true })).toHaveCount(1);
    expect(await thread(started)).toEqual({ count: 2, settled: true });

    /** The turn reads as the event, not as a message the reader sent: the instructions are
     *  folded away, and the subscription it ran under is one click off. */
    const card = page.getByTestId('event-turn');
    await expect(card).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: /^Event\b/ })).toBeVisible();
    const instructions = card.getByText(/Say what changed on this pull request/);
    await expect(instructions).toHaveCount(0);
    await card.getByRole('button', { name: 'Instructions sent to the agent' }).click();
    await expect(instructions).toBeVisible();
    await card
      .getByRole('button', { name: 'Open the event subscription that started this turn' })
      .click();
    const editor = page.getByTestId('automations-event-panel-editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('heading', { level: 2 })).toBeFocused();
  });

  test('a grouped conversation begins with its whole first burst in one turn @scenario:event-group-first-burst-one-turn', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events group burst');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      window: { ms: 4000 },
      group: { by: 'item' },
    });
    await allowTools(request, token, subscription.id);
    const conversations = await conversationIds(staged.userId, staged.agent.id);

    /** The review starts the pull request's conversation; the comment and the checks arrive
     *  before the window closes and join that start instead of waiting to continue it. */
    for (const [event, payload] of [
      ['pull_request_review', review(52, 5201)],
      ['pull_request_review_comment', reviewComment(52, 5202)],
      ['check_suite', checks(52, 5203)],
    ] as const) {
      const answer = await deliver(request, event, payload);
      expect(answer.status).toBe(202);
      expect(answer.body).toMatchObject({ code: 'routed', enqueued: 1 });
    }
    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);

    /** One conversation, one run, and its one turn names all three events. */
    const after = await conversationIds(staged.userId, staged.agent.id);
    expect(after).toHaveLength(conversations.length + 1);
    const started = after.filter((id) => !conversations.includes(id))[0];
    await page.goto(`/c/${encodeURIComponent(started)}`);
    await expect(page.getByText(`3 events on ${REPO}#52`, { exact: true })).toBeAttached();
    await expect(page.getByText(EVENT_REPLY, { exact: true })).toHaveCount(1);
    expect(await thread(started)).toEqual({ count: 2, settled: true });
  });

  test("the instructions' placeholders are filled in with the event's values, and a name nothing fills is left as written @scenario:event-placeholders-filled-in", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events fields');
    undo.push(staged.cleanup);
    /** The fake model answers with the token after the marker: the filled-in pull request. */
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      prompt: 'E2E_REPLY:{{repo}}#{{number}} by {{actor}} ({{review.state}}), see {{ticket}}.',
    });
    await allowTools(request, token, subscription.id);
    expect((await listSubscriptions(request, token, staged.agent.id)).placeholders).toBe(true);
    const conversations = await conversationIds(staged.userId, staged.agent.id);

    const answer = await deliver(request, 'pull_request_review', review(51, 5101));
    expect(answer.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);
    const started = (await conversationIds(staged.userId, staged.agent.id)).filter(
      (id) => !conversations.includes(id),
    )[0];

    await page.goto(`/c/${encodeURIComponent(started)}`);
    /** The fake model echoes the token after its marker, so the run itself was given the values. */
    await expect(page.getByText(`E2E reply ${REPO}#51`, { exact: true })).toBeVisible();
    /** The turn keeps the instructions the agent was given, folded in its event card: values
     *  in, an unknown name as written. */
    const card = page.getByTestId('event-turn');
    await card.getByRole('button', { name: 'Instructions sent to the agent' }).click();
    await expect(
      card.getByText(
        `E2E_REPLY:${REPO}#51 by example-reviewer (changes_requested), see {{ticket}}.`,
        { exact: true },
      ),
    ).toBeVisible();
  });

  test('a condition lets the event that meets it start a run and skips the one that does not @scenario:event-condition-skips-unmatched', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events condition');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      when: { match: 'all', rules: [{ field: 'labels', op: 'contains', value: 'needs-agent' }] },
    });
    expect(subscription.when?.rules).toHaveLength(1);
    await allowTools(request, token, subscription.id);
    const before = await conversationIds(staged.userId, staged.agent.id);

    /** The fixture pull request carries `needs-agent`, so its review starts a run. */
    const ran = await deliver(request, 'pull_request_review', review(45, 4501));
    expect(ran.body).toMatchObject({ code: 'routed', enqueued: 1 });

    /** The same review on a pull request with no labels meets no condition: skipped, not queued. */
    const plain = review(46, 4601);
    const bare = {
      ...plain,
      pull_request: { ...(plain.pull_request as Record<string, unknown>), labels: [] },
    } as typeof plain;
    const skipped = await deliver(request, 'pull_request_review', bare);
    expect(skipped.body).toMatchObject({ code: 'routed', enqueued: 0, skipped: { condition: 1 } });

    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);
    expect(await conversationIds(staged.userId, staged.agent.id)).toHaveLength(before.length + 1);
    const editor = await openAgentEventEditor(page, staged.agent.name);
    await expect(editor.getByRole('button', { name: /Conditions/ })).toContainText('1 rule');
  });

  test("a subscription that replies posts its run's answer back on the pull request, once @scenario:event-answer-posted-back", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events reply');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      after: [{ kind: 'reply' }],
    });
    await allowTools(request, token, subscription.id);
    const before = (await postedComments(request)).length;

    const ran = await deliver(request, 'pull_request_review', review(71, 7101));
    expect(ran.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);

    /** The answer the run left, on the pull request the review was about, and nowhere else. */
    await expect
      .poll(async () => (await postedComments(request)).slice(before), {
        timeout: 30_000,
        intervals: [250, 500, 1000],
      })
      .toEqual([{ repo: REPO, number: 71, body: EVENT_REPLY }]);
    await expect
      .poll(async () => (await latestRuns(request, token, subscription.id))[0]?.reply, {
        timeout: 15_000,
      })
      .toEqual({ status: 'sent' });
    const editor = await openAgentEventEditor(page, staged.agent.name);
    await editor.getByRole('button', { name: /Conversation and reply/ }).click();
    await expect(
      editor.getByRole('checkbox', { name: 'Reply where the event came from' }),
    ).toBeChecked();
    await expect(editor.getByTestId('event-last-reply')).toHaveText('The answer was posted back.');

    /** The same review delivered again is the same run: nothing more is posted. */
    const again = await deliver(request, 'pull_request_review', review(71, 7101));
    expect(again.body).toMatchObject({ code: 'routed' });
    await drained(subscription.id);
    expect((await postedComments(request)).slice(before)).toHaveLength(1);
  });

  test('the subscription card shows the last run, and why an event did not start one @scenario:event-card-shows-last-run-and-refusal', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events card');
    undo.push(staged.cleanup);
    /** The window holds an event for three seconds, long enough to change things under it. */
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      window: { ms: 3000 },
    });
    await allowTools(request, token, subscription.id);

    /** Nothing has arrived, and the deployment can record a run: no notice about an upgrade. */
    expect((await listSubscriptions(request, token, staged.agent.id)).recorded).not.toBe(false);
    let editor = await openAgentEventEditor(page, staged.agent.name);
    await expect(editor.getByText('No event has arrived yet')).toBeVisible();
    await expect(editor.getByText('Events cannot start runs on this deployment')).toHaveCount(0);

    /** An event that runs to the end. */
    const ran = await deliver(request, 'pull_request_review', review(43, 4301));
    expect(ran.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await drained(subscription.id);
    /** Reopen the editor so Recent runs fetches the settled run. */
    await settled(request, token, subscription.id, ['success']);
    await editor.getByRole('button', { name: 'Back to automations' }).click();
    editor = await openAgentEventEditor(page, staged.agent.name);
    await expect(editor.getByTestId('event-last-run')).toContainText('Ran');

    /** An event whose subscription is turned off before it fires: refused, with the reason. */
    const held = await deliver(request, 'pull_request_review', review(44, 4401));
    expect(held.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await setEnabled(request, token, staged.agent.id, false);
    await drained(subscription.id);
    expect(await latestRuns(request, token, subscription.id)).toEqual([
      expect.objectContaining({ status: 'refused', reason: 'binding_mismatch' }),
      expect.objectContaining({ status: 'success' }),
    ]);
    await editor.getByRole('button', { name: 'Back to automations' }).click();
    editor = await openAgentEventEditor(page, staged.agent.name);
    const line = editor.getByTestId('event-last-run');
    await expect(line).toContainText('Not run');
    await expect(
      editor.getByText(
        'The subscription was off or changed, or its tool access no longer matched it.',
      ),
    ).toBeVisible();
  });

  test("a pull request's review and its checks share one new chat when runs are grouped by pull request @scenario:events-grouped-by-item-share-one-chat", async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events grouped');
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
      group: { by: 'item' },
    });
    await allowTools(request, token, subscription.id);
    const item = `${REPO}#70`;
    const before = await conversationIds(staged.userId, staged.agent.id);

    /** The review starts a chat, which then follows the pull request for the subscription. */
    const reviewed = await deliver(request, 'pull_request_review', review(70, 7001));
    expect(reviewed.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: {} });
    await expect
      .poll(async () => (await conversationIds(staged.userId, staged.agent.id)).length, {
        timeout: 60_000,
      })
      .toBe(before.length + 1);
    const [started] = (await conversationIds(staged.userId, staged.agent.id)).filter(
      (id) => !before.includes(id),
    );

    /** The checks finishing on it: a second turn in that chat, not a second chat. */
    const checked = await deliver(request, 'check_suite', checks(70, 7002));
    expect(checked.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: {} });
    await drained(subscription.id);
    await expect
      .poll(() => thread(started), { timeout: 90_000, intervals: [250, 500, 1000] })
      .toEqual({ count: 4, settled: true });
    expect(await conversationIds(staged.userId, staged.agent.id)).toHaveLength(before.length + 1);

    await page.goto(`/c/${encodeURIComponent(started)}`);
    await expect(page.getByText(EVENT_REPLY, { exact: true })).toHaveCount(2);
    await expect(
      page.getByRole('list', { name: 'Pull requests and issues this conversation follows' }),
    ).toContainText(`Watching ${item}`);
  });

  test('a turn that ran without tools offers them in the chat, and the agent goes on with it @scenario:events-allow-tools-from-the-chat', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token);
    const staged = await stage(request, token, 'Events no tools', ['web_search']);
    undo.push(staged.cleanup);
    const subscription = await subscribe(request, token, {
      connection: staged.connection,
      agentId: staged.agent.id,
    });
    const before = await conversationIds(staged.userId, staged.agent.id);
    const reviewed = await deliver(request, 'pull_request_review', review(75, 7501));
    expect(reviewed.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await drained(subscription.id);
    await settled(request, token, subscription.id, ['success']);
    const [started] = (await conversationIds(staged.userId, staged.agent.id)).filter(
      (id) => !before.includes(id),
    );

    await page.goto(`/c/${encodeURIComponent(started)}`);
    const turn = page.getByTestId('event-turn');
    await expect(turn).toContainText('no tools are allowed for these runs');
    await turn.getByRole('button', { name: 'Choose tools' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    /** Opening the dialog allows nothing. */
    await expect(turn).toContainText('no tools are allowed for these runs');

    await allowTools(request, token, subscription.id);
    await turn.getByRole('button', { name: 'Choose tools' }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(turn).toContainText('Tools are allowed now.');
    await turn.getByRole('button', { name: 'Continue now' }).click();
    await expect(
      page.getByText('You can use your tools now. Please continue with the event above.'),
    ).toBeVisible();
    await expect(turn).not.toContainText('Tools are allowed now.');
  });
});
