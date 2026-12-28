import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Stage } from '../events.helpers';
import {
  REPO,
  stage,
  review,
  deliver,
  latestRuns,
  EVENT_REPLY,
  undoAfterEach,
  connectAccount,
  ACCOUNT_SIGN_IN,
  conversationIds,
  setRuntimeEvents,
  listSubscriptions,
  restoreRuntimeEvents,
} from '../events.helpers';
import { composerApprovalPanel, isResumeRequest } from '../approvals.helpers';
import { getAccessToken, messagesView, sendMessage } from '../helpers';
import { openAgentEventEditor } from '../automations.helpers';

const item = `${REPO}#60`;
const callTool = (name: string, args: object) =>
  `E2E_DEFERRED_CALL:${JSON.stringify({ name, args })}`;
const reply = (page: Page, tool: string) =>
  messagesView(page)
    .getByText(new RegExp(`^E2E ${tool}:`))
    .last();
const follows = (page: Page) =>
  page.getByRole('list', { name: 'Pull requests and issues this conversation follows' });

async function answer(page: Page, decision: 'Approve' | 'Reject') {
  const panel = composerApprovalPanel(page);
  await panel.getByRole('button', { name: decision, exact: true }).click();
  await Promise.all([
    page.waitForResponse(
      (candidate) => isResumeRequest(candidate.request()) && candidate.status() === 200,
    ),
    panel.getByRole('button', { name: 'Continue', exact: true }).click(),
  ]);
}

/**
 * A chat that follows a pull request because its agent asked to, against the fake GitHub App and
 * the fake sign-in of a person's own account (`e2e/setup/fake-github-app.js`).
 */
test.describe('subscriptions an agent makes in a chat', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  async function prepare(page: Page): Promise<Stage & { token: string }> {
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(page.request, token, {}, ACCOUNT_SIGN_IN);
    const staged = await stage(page.request, token, 'E2E Follower', ['subscribe']);
    undo.push(staged.cleanup);
    return { ...staged, token };
  }
  const openChat = (page: Page, { agent }: Stage) =>
    page.goto(`/c/new?endpoint=agents&agent_id=${encodeURIComponent(agent.id)}`);

  test('asks first, answers events in the chat without tools, and ends in Automations @scenario:agent-subscribes-after-approval', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const staged = await prepare(page);
    const { agent, token, userId } = staged;
    undo.push(await connectAccount(page, token));
    await openChat(page, staged);

    const instructions = 'E2E_REPLY:event-turn Say what the reviewer wants.';
    await sendMessage(page, callTool('subscribe', { item, instructions, days: 3 }));
    const panel = composerApprovalPanel(page);
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(panel).toContainText(`Follow in this chat: ${item}`);
    await expect(panel).toContainText('Say what the reviewer wants.');
    const terms = panel.getByTestId('approval-subscribe');
    await expect(terms).toContainText(agent.name);
    await expect(terms).toContainText('All event types');
    await expect(terms).toContainText('People with write access only, no bots');
    await expect(terms).toContainText('3 days at most');
    await expect(terms).toContainText('It can use no tools for them');
    expect((await listSubscriptions(page.request, token, agent.id)).subscriptions).toEqual([]);

    await answer(page, 'Approve');
    await expect(reply(page, 'subscribe')).toContainText('"subscribed"', { timeout: 30_000 });
    await expect(follows(page)).toContainText(`Watching ${item}`);
    const chat = new URL(page.url()).pathname;
    const { subscriptions } = await listSubscriptions(page.request, token, agent.id);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({ madeBy: 'agent', enabled: true });

    /** The review is answered here, and in no other chat of the agent's. */
    const chats = await conversationIds(userId, agent.id);
    expect(chats.map((id) => `/c/${id}`)).toEqual([chat]);
    const delivered = await deliver(page.request, 'pull_request_review', review(60, 6101));
    expect(delivered.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await expect(messagesView(page).getByText(EVENT_REPLY, { exact: true })).toHaveCount(1, {
      timeout: 60_000,
    });
    await expect
      .poll(
        async () =>
          (await latestRuns(page.request, token, subscriptions[0].id)).map((run) => run.status),
        { timeout: 60_000 },
      )
      .toEqual(['success']);
    expect(await conversationIds(userId, agent.id)).toEqual(chats);

    /** A pull request no chat follows starts nothing. */
    const other = await deliver(page.request, 'pull_request_review', review(61, 6102));
    expect(other.body.enqueued ?? 0).toBe(0);

    /** Automations shows what is followed and from where; removing it there ends it. */
    const editor = await openAgentEventEditor(page, agent.name, /Followed by the agent/);
    const followed = editor.getByTestId('event-followed');
    await expect(followed.getByRole('listitem')).toHaveCount(1);
    await expect(followed.getByRole('link', { name: item, exact: true })).toBeVisible();
    /** The link names the chat, so two follows of one item can be told apart. */
    await expect(
      followed.getByRole('link', { name: new RegExp(`^Open .+, the chat that follows ${item}$`) }),
    ).toHaveAttribute('href', new RegExp(`${chat}$`));
    await followed.getByRole('button', { name: `Stop watching ${item}` }).click();
    await expect(followed).toContainText('Nothing is followed at the moment');
    const after = await deliver(page.request, 'pull_request_review', review(60, 6103));
    expect(after.body.enqueued ?? 0).toBe(0);
  });

  test('follows nothing the person cannot see themselves @scenario:agent-subscribe-needs-own-access', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const staged = await prepare(page);
    const { agent, token } = staged;
    await openChat(page, staged);
    await sendMessage(page, callTool('subscribe', { item }));
    await expect(reply(page, 'subscribe')).toContainText('"unlinked"', { timeout: 30_000 });
    await expect(composerApprovalPanel(page)).toHaveCount(0);

    undo.push(await connectAccount(page, token));
    await openChat(page, staged);
    await sendMessage(page, callTool('subscribe', { item: `${REPO}#404` }));
    await expect(reply(page, 'subscribe')).toContainText('"hidden"', { timeout: 30_000 });
    await expect(composerApprovalPanel(page)).toHaveCount(0);
    expect((await listSubscriptions(page.request, token, agent.id)).subscriptions).toEqual([]);
  });

  test('follows nothing when the person refuses @scenario:agent-subscribe-rejected', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const staged = await prepare(page);
    const { agent, token } = staged;
    undo.push(await connectAccount(page, token));
    await openChat(page, staged);
    await sendMessage(page, callTool('subscribe', { item }));
    await expect(composerApprovalPanel(page)).toBeVisible({ timeout: 30_000 });
    await answer(page, 'Reject');
    await expect(reply(page, 'subscribe')).toBeVisible({ timeout: 30_000 });
    expect((await listSubscriptions(page.request, token, agent.id)).subscriptions).toEqual([]);
    await expect(follows(page)).toHaveCount(0);
  });
});
