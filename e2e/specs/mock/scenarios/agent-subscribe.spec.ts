import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Stage } from '../events.helpers';
import {
  REPO,
  stage,
  review,
  grantOf,
  deliver,
  latestRuns,
  revokeTools,
  EVENT_REPLY,
  undoAfterEach,
  connectAccount,
  ACCOUNT_SIGN_IN,
  conversationIds,
  setRuntimeEvents,
  listSubscriptions,
  restoreRuntimeEvents,
} from '../events.helpers';
import { APPROVAL_TOOL_ID, composerApprovalPanel, isResumeRequest } from '../approvals.helpers';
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

async function answer(page: Page, decision: string) {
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

  const wanted = ['web_search', APPROVAL_TOOL_ID];
  const needs = { tools: wanted, why: 'To look things up and note them.' };
  const instructions = 'E2E_REPLY:event-turn Say what the reviewer wants.';

  async function prepare(page: Page, tools: string[] = []): Promise<Stage & { token: string }> {
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(page.request, token, {}, ACCOUNT_SIGN_IN);
    const staged = await stage(page.request, token, 'E2E Follower', ['subscribe', ...tools]);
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

    await sendMessage(page, callTool('subscribe', { item, instructions, days: 3 }));
    const panel = composerApprovalPanel(page);
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(panel).toContainText(`Follow in this chat: ${item}`);
    await expect(panel).toContainText('Say what the reviewer wants.');
    const terms = panel.getByTestId('approval-subscribe');
    await expect(terms).toContainText('All event types');
    await expect(terms).toContainText('People with write access only, no bots');
    await expect(terms).toContainText('3 days at most');
    await expect(panel.getByTestId('follow-choice')).toContainText(agent.name);
    expect((await listSubscriptions(page.request, token, agent.id)).subscriptions).toEqual([]);

    await answer(page, 'Follow without tools');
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

  /** Has the chat follow the pull request with both tools the agent asks for. */
  async function followWithTools(page: Page, { agent, token }: Stage & { token: string }) {
    await sendMessage(page, callTool('subscribe', { item, instructions, needs, bots: true }));
    const panel = composerApprovalPanel(page);
    await expect(panel).toBeVisible({ timeout: 30_000 });
    return {
      panel,
      choice: panel.getByTestId('follow-choice'),
      accept: async () => {
        await answer(page, 'Follow with 2 tools');
        await expect(reply(page, 'subscribe')).toContainText('"subscribed"', { timeout: 30_000 });
        const { subscriptions } = await listSubscriptions(page.request, token, agent.id);
        expect(subscriptions).toHaveLength(1);
        return subscriptions[0].id;
      },
    };
  }

  test('allows on the card what the agent asks for, and nothing by itself @scenario:agent-subscribe-allows-tools-on-the-card', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const staged = await prepare(page, wanted);
    const { token } = staged;
    undo.push(await connectAccount(page, token));
    await openChat(page, staged);

    const { panel, choice, accept } = await followWithTools(page, staged);
    await expect(panel.getByTestId('approval-subscribe')).toContainText(
      'People with write access and bots',
    );
    await expect(choice).toContainText(needs.why);
    await expect(choice).toContainText('approval_probe on e2e-memory');
    await expect(choice).toContainText('1 that only reads');
    await expect(choice.getByRole('button', { name: 'Follow with 2 tools' })).toBeVisible();
    await expect(choice.locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
    const id = await accept();
    const { state, tools } = await grantOf(page.request, token, id);
    expect(state).toBe('active');
    expect([...tools.allowed].sort()).toEqual([...wanted].sort());

    /** The next item has the access already. Its person gives it no tools all the same. */
    await sendMessage(page, callTool('subscribe', { item: `${REPO}#62`, needs }));
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(
      choice.getByRole('button', { name: 'Follow with the 2 tools it has' }),
    ).toBeVisible();
    await expect(choice.getByRole('button', { name: /^Follow with 2 tools$/ })).toHaveCount(0);
    await answer(page, 'Follow without tools');
    await expect(follows(page)).toContainText(`Watching ${REPO}#62`, { timeout: 30_000 });
    const after = await grantOf(page.request, token, id);
    expect([...after.tools.allowed].sort()).toEqual([...wanted].sort());
  });

  test('keeps every answer in view in a low window @scenario:agent-subscribe-answers-in-view', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    const named = [
      'approval_probe',
      'create_work_item',
      'padded_echo',
      'recall_fact',
      'remember_fact',
      'slow_echo',
    ].map((tool) => `${tool}_mcp_e2e-memory`);
    const why = 'To look into the findings of a review, note them, and answer whoever wrote them.';
    const staged = await prepare(page, ['web_search', ...named]);
    undo.push(await connectAccount(page, staged.token));
    await openChat(page, staged);
    const panel = composerApprovalPanel(page);
    const answers = panel.getByTestId('follow-answer');
    const ask = async (number: number, tools: string[], count: number) => {
      const args = { item: `${REPO}#${number}`, instructions, needs: { tools, why }, bots: true };
      await sendMessage(page, callTool('subscribe', args));
      await expect(answers).toHaveCount(count, { timeout: 30_000 });
      for (const entry of await answers.all()) await expect(entry).toBeInViewport({ ratio: 1 });
    };

    await ask(60, named, 3);
    const choice = panel.getByTestId('follow-choice');
    await expect(choice).toContainText('slow_echo on e2e-memory');
    await choice.getByRole('button', { name: 'Choose tools' }).click();
    await expect(choice.getByRole('checkbox').first()).toBeInViewport({ ratio: 1 });
    await expect(choice.getByRole('button', { name: 'Select all' })).toBeInViewport({ ratio: 1 });
    await answer(page, 'Don’t follow');
    await expect(panel).toBeHidden({ timeout: 30_000 });

    await ask(61, named.slice(0, 3), 3);
    await answer(page, 'Follow with 3 tools');
    await expect(reply(page, 'subscribe')).toContainText('"subscribed"', { timeout: 30_000 });
    /** Access that is too small has one answer more. */
    await ask(62, ['web_search', ...named], 4);
    await answer(page, 'Don’t follow');
    await expect(panel).toBeHidden({ timeout: 30_000 });
  });

  test('offers the tools it asked for under an event that had none @scenario:agent-subscribe-allows-tools-from-the-notice', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const staged = await prepare(page, wanted);
    const { token } = staged;
    undo.push(await connectAccount(page, token));
    await openChat(page, staged);
    const { accept } = await followWithTools(page, staged);
    const id = await accept();

    await revokeTools(page.request, token, id);
    const delivered = await deliver(page.request, 'pull_request_review', review(60, 6201));
    expect(delivered.body).toMatchObject({ code: 'routed', enqueued: 1 });
    await expect(messagesView(page).getByText(EVENT_REPLY, { exact: true })).toHaveCount(1, {
      timeout: 60_000,
    });
    await page.reload();
    const turn = page.getByTestId('event-turn');
    await expect(turn).toContainText('no tools are allowed for these runs');
    await expect(turn).toContainText('approval_probe on e2e-memory');
    await turn.getByRole('button', { name: 'Allow these 2 tools' }).click();
    await expect(turn).toContainText('Tools are allowed now.');
    const { state, tools } = await grantOf(page.request, token, id);
    expect(state).toBe('active');
    expect([...tools.allowed].sort()).toEqual([...wanted].sort());
    await expect(turn.getByRole('button', { name: 'Continue now' })).toBeVisible();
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
    await answer(page, 'Don’t follow');
    await expect(reply(page, 'subscribe')).toBeVisible({ timeout: 30_000 });
    expect((await listSubscriptions(page.request, token, agent.id)).subscriptions).toEqual([]);
    await expect(follows(page)).toHaveCount(0);
  });
});
