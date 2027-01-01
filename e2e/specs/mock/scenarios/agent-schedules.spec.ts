import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { RunGrantView } from 'librechat-data-provider';
import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  requestJson,
  sendMessage,
  messagesView,
  getAccessToken,
} from '../helpers';
import {
  uniqueLabel,
  isResumeRequest,
  APPROVAL_TOOL_ID,
  composerApprovalPanel,
} from '../approvals.helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { openAutomations } from '../automations.helpers';
import { loginAdmin } from '../content-filters.helpers';

type Schedule = {
  id: string;
  name: string;
  origin?: { conversationId: string };
  startsAt?: string;
  maxRuns?: number;
  runsUsed?: number;
};

const callTool = (name: string, args: object) =>
  `E2E_DEFERRED_CALL:${JSON.stringify({ name, args })}`;

async function createScheduler(page: Page, limits?: object, tools: string[] = []): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token: await getAccessToken(page),
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Scheduler'),
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: ['schedule', ...tools],
      ...(limits && { tool_options: { schedule: { limits } } }),
    },
  });
  await page.goto(`${NEW_CHAT_PATH}?agent_id=${encodeURIComponent(agent.id)}`, { timeout: 10000 });
  return agent.id;
}

async function schedulesOf(page: Page, agentId: string): Promise<Schedule[]> {
  const { schedules } = await requestJson<{ schedules: Array<Schedule & { agent_id: string }> }>(
    page,
    { path: '/api/schedules', token: await getAccessToken(page) },
  );
  return schedules.filter(({ agent_id }) => agent_id === agentId);
}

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

const reply = (page: Page, tool: string) =>
  messagesView(page)
    .getByText(new RegExp(`^E2E ${tool}:`))
    .last();

test.describe('schedules an agent makes in a chat', () => {
  test('asks what, when and where, then shows it in Automations @scenario:agent-creates-a-schedule-after-approval', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = `Release check ${uniqueLabel()}`;
    let agentId: string | undefined;
    try {
      agentId = await createScheduler(page, { maxPerChat: 1 });
      const args = { name, prompt: 'Is the release out?', in_minutes: 120 };
      await sendMessage(page, callTool('create_schedule', args));

      const panel = composerApprovalPanel(page);
      await expect(panel).toBeVisible({ timeout: 30000 });
      await expect(panel).toContainText(`Create schedule: ${name}`);
      await expect(panel).toContainText('Is the release out?');
      const terms = panel.getByTestId('approval-schedule');
      await expect(terms).toContainText('E2E Scheduler');
      await expect(terms).toContainText('Once, in 2 hours, counted from your approval');
      await expect(terms).toContainText('In a new chat');
      // This server holds no run to a choice of tools, so the card says what a yes includes.
      await expect(panel).toContainText(/These runs can use all tools of E2E Scheduler/);
      await expect(panel.getByTestId('follow-choice')).toHaveCount(0);
      expect(await schedulesOf(page, agentId)).toEqual([]);

      await answer(page, 'Approve');
      await expect(reply(page, 'create_schedule')).toContainText('"created"', { timeout: 30000 });
      const [schedule] = await schedulesOf(page, agentId);
      const conversationId = new URL(page.url()).pathname.split('/').pop();
      expect(schedule).toMatchObject({ name, origin: { conversationId } });

      // The agent's own limit of one for each chat.
      await sendMessage(page, callTool('create_schedule', args));
      await expect(panel).toBeVisible({ timeout: 30000 });
      await answer(page, 'Approve');
      await expect(reply(page, 'create_schedule')).toContainText('chat_limit_reached', {
        timeout: 30000,
      });

      const automations = await openAutomations(page);
      await expect(automations.locator(`[data-automation-id="${schedule.id}"]`)).toContainText(
        name,
      );

      await sendMessage(page, callTool('cancel_schedule', { id: schedule.id }));
      await expect(reply(page, 'cancel_schedule')).toContainText('"cancelled"', { timeout: 30000 });
      expect(await schedulesOf(page, agentId)).toEqual([]);
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('creates nothing when the person refuses @scenario:agent-schedule-rejected', async ({
    page,
  }) => {
    test.setTimeout(120000);
    let agentId: string | undefined;
    try {
      agentId = await createScheduler(page);
      const args = { name: 'Digest', prompt: 'Sum up the day', cron: '0 9 * * 1-5' };
      await sendMessage(page, callTool('create_schedule', args));
      const terms = composerApprovalPanel(page).getByTestId('approval-schedule');
      await expect(terms).toContainText(/Runs weekdays at 0?9:00.* \(your time zone\)\. Next: /, {
        timeout: 30000,
      });
      await answer(page, 'Reject');
      await expect(reply(page, 'create_schedule')).toBeVisible({ timeout: 30000 });
      expect(await schedulesOf(page, agentId)).toEqual([]);
    } finally {
      await cleanupAgent(page, agentId);
    }
  });

  test('shows its first day and number of runs, which the page then changes @scenario:agent-schedule-start-and-count', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const name = `Beta round ${uniqueLabel()}`;
    let agentId: string | undefined;
    try {
      agentId = await createScheduler(page);
      const args = {
        name,
        prompt: 'What did testers report?',
        cron: '0 9 * * *',
        timezone: 'UTC',
        from: '2099-01-15T00:00',
        max_runs: 3,
      };
      await sendMessage(page, callTool('create_schedule', args));
      const terms = composerApprovalPanel(page).getByTestId('approval-schedule');
      await expect(terms).toContainText('2099-01-15 00:00', { timeout: 30000 });
      await expect(terms).toContainText(/Number of runs\s*3/);
      await expect(terms).toContainText(/Next: Jan 15, 2099/);

      await answer(page, 'Approve');
      await expect(reply(page, 'create_schedule')).toContainText('"created"', { timeout: 30000 });
      const start = { startsAt: '2099-01-15T00:00:00.000Z' };
      const [created] = await schedulesOf(page, agentId);
      expect(created).toMatchObject({ ...start, maxRuns: 3, runsUsed: 0 });

      const row = (await openAutomations(page)).locator(`[data-automation-id="${created.id}"]`);
      await expect(row).toContainText('Starts Jan 15');
      await expect(row).toContainText('0 of 3 runs');
      await row.getByRole('button', { name }).first().click();
      const runs = page.getByRole('spinbutton', { name: 'Number of runs' });
      await expect(runs).toHaveValue('3');
      await expect(page.getByLabel('First day')).toHaveValue('2099-01-15');
      await runs.fill('5');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect
        .poll(async () => (await schedulesOf(page, agentId!))[0])
        .toMatchObject({ ...start, maxRuns: 5, runsUsed: 0 });
    } finally {
      await cleanupAgent(page, agentId);
    }
  });
});

test.describe('tools for the runs of a schedule an agent makes', () => {
  test.use({ actionTimeout: 15_000, viewport: { width: 1280, height: 720 } });
  const wanted = ['web_search', APPROVAL_TOOL_ID];
  const needs = { tools: wanted, why: 'To look things up and note them.' };
  const daily = { cron: '0 9 * * *', timezone: 'UTC', from: '2099-01-15T00:00', max_runs: 3 };
  let agentId: string | undefined;
  let token: string;

  /** Each worker has its own account, so the setting holds for this file's person alone. */
  const override = async (page: Page) => {
    const { id } = await requestJson<{ id: string }>(page, { path: '/api/user', token });
    return `/api/admin/config/user/${id}`;
  };

  test.beforeEach(async ({ page, request }) => {
    agentId = await createScheduler(page, undefined, wanted);
    token = await loginAdmin(request);
    await requestJson(page, {
      path: await override(page),
      token,
      method: 'PUT',
      body: { overrides: { interface: { schedules: { mcpConsent: { enabled: true } } } } },
    });
  });
  test.afterEach(async ({ page, request }) => {
    await request.delete(await override(page), { headers: { Authorization: `Bearer ${token}` } });
    await cleanupAgent(page, agentId);
  });

  const ask = async (page: Page, args: object) => {
    await sendMessage(page, callTool('create_schedule', args));
    const panel = composerApprovalPanel(page);
    await expect(panel).toBeVisible({ timeout: 30_000 });
    return { panel, choice: panel.getByTestId('follow-choice') };
  };
  const grantOf = (page: Page, id: string) =>
    requestJson<RunGrantView>(page, { path: `/api/schedules/${id}/mcp-consent`, token });
  /** Runs the schedule now and opens the chat its run is in. */
  const run = async (page: Page, id: string) => {
    const { conversationId } = await requestJson<{ conversationId: string }>(page, {
      path: `/api/schedules/${id}/run`,
      token,
      method: 'POST',
    });
    await expect
      .poll(
        async () => {
          const path = '/api/schedules';
          const { schedules } = await requestJson<{
            schedules: Array<{ id: string; lastRun?: { status: string } }>;
          }>(page, { path, token });
          return schedules.find((item) => item.id === id)?.lastRun?.status;
        },
        { timeout: 60_000, intervals: [1000] },
      )
      .toBe('success');
    await page.goto(`/c/${conversationId}`, { timeout: 15_000 });
  };

  test('allows on the card what the agent asks for, and nothing by itself @scenario:agent-schedule-allows-tools-on-the-card', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const { panel, choice } = await ask(page, {
      name: 'Report',
      prompt: 'Report',
      needs,
      ...daily,
    });
    const terms = panel.getByTestId('approval-schedule');
    await expect(terms).toContainText(/Runs daily at 0?9:00/);
    await expect(terms).toContainText(/Number of runs\s*3/);
    await expect(terms).toBeInViewport({ ratio: 1 });
    await expect(choice).toContainText(needs.why);
    await expect(choice).toContainText('approval_probe on e2e-memory');
    await expect(choice.getByRole('button', { name: 'Schedule with 2 tools' })).toBeVisible();
    await expect(choice.getByRole('button', { name: 'Choose tools' })).toBeInViewport({ ratio: 1 });
    const answers = choice.getByTestId('follow-answer');
    await expect(answers).toHaveCount(3);
    for (const entry of await answers.all()) await expect(entry).toBeInViewport({ ratio: 1 });
    await expect(choice.locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
    await choice.getByRole('button', { name: 'Choose tools' }).click();
    for (const box of await choice.getByRole('checkbox').all())
      await expect(box).toBeInViewport({ ratio: 1 });
    await expect(choice.getByRole('checkbox', { checked: true })).toHaveCount(0);

    await answer(page, 'Schedule with 2 tools');
    await expect(reply(page, 'create_schedule')).toContainText('"created"', { timeout: 30_000 });
    const [schedule] = await schedulesOf(page, agentId!);
    const { state, tools } = await grantOf(page, schedule.id);
    expect(state).toBe('active');
    expect([...tools.allowed].sort()).toEqual([...wanted].sort());
  });

  test('makes a schedule without tools, whose run offers them in its chat @scenario:agent-schedule-allows-tools-after-a-run', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const prompt = 'E2E_REPLY:scheduled-turn Say what is new.';
    const { choice } = await ask(page, { name: 'News', prompt, ...daily });
    await expect(choice.getByTestId('follow-answer')).toHaveCount(2);
    await answer(page, 'Schedule without tools');
    await expect(reply(page, 'create_schedule')).toContainText('"created"', { timeout: 30_000 });
    const [schedule] = await schedulesOf(page, agentId!);
    expect(await grantOf(page, schedule.id)).toMatchObject({ state: 'missing', required: true });

    await run(page, schedule.id);
    const notice = messagesView(page).getByRole('status').filter({ hasText: 'Choose tools' });
    await expect(notice).toContainText('The agent had no tools in this run', { timeout: 30_000 });
    await notice.getByRole('button', { name: 'Choose tools' }).click();
    const dialog = page.getByRole('dialog', { name: 'Tool access' });
    await expect(dialog).toContainText('No tools allowed');
    await expect(dialog.getByRole('checkbox', { name: 'Run the whole agent' })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
  });

  test('offers in the chat of a run the tools it asked for and lost @scenario:agent-schedule-allows-asked-tools-from-the-notice', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const prompt = 'E2E_REPLY:scheduled-turn Say what is new.';
    await ask(page, { name: 'Notes', prompt, needs, ...daily });
    await answer(page, 'Schedule with 2 tools');
    await expect(reply(page, 'create_schedule')).toContainText('"created"', { timeout: 30_000 });
    const [schedule] = await schedulesOf(page, agentId!);
    const { revision } = await grantOf(page, schedule.id);
    await page.request.delete(`/api/schedules/${schedule.id}/mcp-consent`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { expectedRevision: revision },
    });

    await run(page, schedule.id);
    const view = messagesView(page);
    await view.getByRole('button', { name: 'Allow these 2 tools' }).click({ timeout: 30_000 });
    await expect(view.getByRole('button', { name: 'Continue now' })).toBeVisible();
    const { state, tools } = await grantOf(page, schedule.id);
    expect(state).toBe('active');
    expect([...tools.allowed].sort()).toEqual([...wanted].sort());
  });
});
