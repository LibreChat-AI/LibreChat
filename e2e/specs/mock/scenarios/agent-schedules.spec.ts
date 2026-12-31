import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  requestJson,
  sendMessage,
  messagesView,
  getAccessToken,
} from '../helpers';
import { composerApprovalPanel, isResumeRequest, uniqueLabel } from '../approvals.helpers';
import { cleanupAgent, uniqueAgentName } from '../agents.helpers';
import { openAutomations } from '../automations.helpers';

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

async function createScheduler(page: Page, limits?: object): Promise<string> {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token: await getAccessToken(page),
    method: 'POST',
    body: {
      name: uniqueAgentName('E2E Scheduler'),
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      tools: ['schedule'],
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
