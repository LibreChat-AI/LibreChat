import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ErrorTypes } from 'librechat-data-provider';
import type { APIRequestContext, Page } from '@playwright/test';
import { getRuntimeEnvPath } from '../../setup/env';
import {
  getAccessToken,
  messagesView,
  replyPrompt,
  replyText,
  requestJson,
  readRunStatus,
  sendMessageAndWaitForCompletion,
} from './helpers';
import { loginAdmin, restoreRuntimeFilters, rewriteRuntimeConfig } from './content-filters.helpers';
import { withMongo } from './db';
import { openAutomations } from './automations.helpers';

const uniqueName = (prefix: string) => `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

type AgentSummary = { id: string; name?: string };
type Schedule = {
  id: string;
  name: string;
  nextRunAt?: string;
  enabled?: boolean;
  cadence?: { frequency: string; hour?: number; minute?: number };
  lastRun?: { status: string; conversationId?: string };
  runCount?: number;
};
type ScheduleList = { schedules: Schedule[] };
type RunNowResult = { scheduleId: string; conversationId?: string; status?: string };
type RunHistory = { runs: Array<{ scheduleId: string; status: string; reason?: string }> };

async function ensureAgent(page: Page, token: string, tools: string[] = []): Promise<AgentSummary> {
  const agent = await requestJson<AgentSummary>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueName('Schedule E2E Agent'),
      provider: 'Mock Provider A',
      model: 'mock-model-a',
      tools,
    },
  });
  expect(agent.id).toBeTruthy();
  return agent;
}

const created: Array<{ id: string; token: string }> = [];

async function createSchedule(
  page: Page,
  token: string,
  body: Record<string, unknown>,
): Promise<Schedule> {
  const schedule = await requestJson<Schedule>(page, {
    path: '/api/schedules',
    token,
    method: 'POST',
    body,
  });
  expect(schedule.id).toBeTruthy();
  created.push({ id: schedule.id, token });
  return schedule;
}

async function readSchedule(page: Page, token: string, id: string): Promise<Schedule | undefined> {
  const list = await requestJson<ScheduleList>(page, { path: '/api/schedules', token });
  return list.schedules.find((s) => s.id === id);
}

async function tickSchedules(request: APIRequestContext): Promise<void> {
  const { scheduleTickPort } = JSON.parse(fs.readFileSync(getRuntimeEnvPath(), 'utf8')) as {
    scheduleTickPort?: number;
  };
  if (!scheduleTickPort) throw new Error('Mock schedule tick listener did not start');
  const tick = await request.post(`http://127.0.0.1:${scheduleTickPort}/tick`, {
    timeout: 15_000,
  });
  expect(tick.status()).toBe(204);
  await tick.dispose();
}

async function fireDueSchedule(request: APIRequestContext, scheduleId: string): Promise<string> {
  const due = new Date(Date.now() - 1_000);
  return withMongo(async (db) => {
    const changed = await db
      .collection('schedules')
      .updateOne({ id: scheduleId, enabled: true }, { $set: { nextRunAt: due } });
    expect(changed.modifiedCount).toBe(1);
    await tickSchedules(request);

    // The real timer can claim the same occurrence just before this pass starts.
    let conversationId: string | undefined;
    await expect
      .poll(
        async () => {
          const delivery = await db.collection('agenttriggerdeliveries').findOne(
            {
              'envelope.event.type': 'schedule.occurrence',
              'envelope.event.source.id': scheduleId,
              'envelope.event.occurredAt': due.getTime(),
              'envelope.run.metadata.manual': false,
            },
            { projection: { 'envelope.run.conversationId': 1 } },
          );
          conversationId = delivery?.envelope.run.conversationId;
          return conversationId;
        },
        { timeout: 10_000 },
      )
      .toEqual(expect.any(String));
    return conversationId!;
  });
}

const scheduleBody = (agentId: string, over: Record<string, unknown> = {}) => ({
  name: uniqueName('E2E Schedule'),
  prompt: 'Summarize what happened today',
  agent_id: agentId,
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'America/New_York',
  target: 'new',
  enabled: true,
  clientRequestId: uniqueName('e2e-intent'),
  ...over,
});

test.describe('scheduled chat execution', () => {
  /** Every spec of a shard shares one person, whose number of schedules is limited. */
  test.afterEach(async ({ request }) => {
    for (const { id, token } of created.splice(0)) {
      const response = await request.delete(`/api/schedules/${id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      // A test may have deleted its own schedule already.
      expect([200, 202, 404]).toContain(response.status());
    }
  });

  /**
   * Run Now is the one path that dispatches a real generation on demand, so it is
   * where a broken loopback URL, a rejected fire token, or a lost schedule identity
   * surfaces. The smoke spec only proves the card renders.
   */
  test('Run Now generates a conversation and records it on the schedule @scenario:schedule-run-now', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const label = `sched-${Date.now()}`;
    const schedule = await createSchedule(
      page,
      token,
      scheduleBody(agent.id, { prompt: replyPrompt(label) }),
    );

    // A skip/throttle answers 409/429, which requestJson surfaces as a throw.
    const result = await requestJson<RunNowResult>(page, {
      path: `/api/schedules/${schedule.id}/run`,
      token,
      method: 'POST',
    });
    expect(result.status).toBe('started');
    expect(result.conversationId).toBeTruthy();

    // Poll the schedule until the run's own completion hook records its outcome.
    await expect
      .poll(async () => (await readSchedule(page, token, schedule.id))?.lastRun?.status, {
        timeout: 60000,
        intervals: [1000],
      })
      .toBe('success');

    const settled = await readSchedule(page, token, schedule.id);
    expect(settled?.runCount).toBe(1);
    const conversationId = settled?.lastRun?.conversationId;
    expect(conversationId).toBeTruthy();

    // The generated chat is real and reachable: the agent's reply is persisted.
    await page.goto(`/c/${conversationId}`, { timeout: 15000 });
    await expect(page.getByTestId('messages-view')).toContainText(replyText(label), {
      timeout: 20000,
    });
  });

  const policies = [
    ['assistantText', ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED],
    ['toolText', ErrorTypes.TOOL_OUTPUT_UNSUPPORTED],
  ] as const;
  const modes = ['Run Now', 'Automatic tick'] as const;
  for (const { mode, policy, code } of modes.flatMap((mode) =>
    policies.map(([policy, code]) => ({ mode, policy, code })),
  )) {
    test(`${mode} fails closed when ${policy} is required`, async ({ page, request }) => {
      test.setTimeout(120_000);
      const admin = await loginAdmin(request);
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const automatic = mode === 'Automatic tick';
      const calculator = policy === 'toolText';
      const marker = randomUUID();
      const prompt = calculator
        ? `E2E_CALCULATOR_RESULT:allow:${marker}`
        : `E2E_ASSISTANT_OUTPUT: withhold ${marker}`;
      const output = calculator
        ? 'Calculation complete.'
        : 'Do not send this private phrase example.';
      const audit = path.resolve(
        __dirname,
        '../../.generated',
        `${prompt.replaceAll(':', '-')}.calls`,
      );
      const provider = `http://127.0.0.1:${process.env.E2E_LABEL_PORT || '8889'}`;
      const providerCalls = async () => {
        const response = await request.get(`${provider}/__e2e/requests`);
        expect(response.ok()).toBe(true);
        const { requests } = (await response.json()) as { requests: { prompt: string }[] };
        await response.dispose();
        return requests.filter((call) => call.prompt.includes(marker)).length;
      };
      const agent = await ensureAgent(page, token, calculator ? ['calculator'] : []);
      const schedule = await createSchedule(
        page,
        token,
        scheduleBody(agent.id, {
          prompt,
          enabled: automatic,
          ...(automatic && {
            cadence: {
              frequency: 'hourly',
              hour: 0,
              minute: (new Date().getUTCMinutes() + 30) % 60,
            },
            timezone: 'UTC',
          }),
        }),
      );
      const fire = async () => {
        if (automatic) return fireDueSchedule(request, schedule.id);
        const result = await requestJson<RunNowResult>(page, {
          path: `/api/schedules/${schedule.id}/run`,
          token,
          method: 'POST',
        });
        expect(result.status).toBe('started');
        expect(result.conversationId).toEqual(expect.any(String));
        return result.conversationId!;
      };

      try {
        // Prove the same saved schedule can reach the provider and publish with policy off.
        const control = await fire();
        await expect
          .poll(() => readSchedule(page, token, schedule.id), { timeout: 60_000 })
          .toMatchObject({ lastRun: { status: 'success', conversationId: control } });
        const saved = await withMongo((db) =>
          db.collection('messages').findOne({ conversationId: control, isCreatedByUser: false }),
        );
        expect(JSON.stringify(saved)).toContain(output);
        const calls = calculator ? 2 : 1;
        expect(await providerCalls()).toBe(calls);
        if (calculator) expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');

        const rule = {
          timeoutMs: 10_000,
          starterPatterns: [],
          customPatterns: [
            {
              id: 'fixture',
              label: 'Synthetic output',
              regex: calculator ? '62027' : 'private phrase example',
            },
          ],
        };
        await rewriteRuntimeConfig(request, admin, (config) => ({
          ...config,
          outputProtection: { version: 1, [policy]: rule },
        }));
        const conversationId = await fire();
        expect(conversationId).not.toBe(control);
        const delivery = () =>
          withMongo((db) =>
            db.collection('agenttriggerdeliveries').findOne(
              {
                'envelope.event.type': 'schedule.occurrence',
                'envelope.event.source.id': schedule.id,
                'envelope.run.conversationId': conversationId,
              },
              { projection: { status: 1, result: 1, lastError: 1 } },
            ),
          );
        await expect.poll(delivery, { timeout: 60_000 }).toMatchObject({
          status: 'dead',
          lastError: { code, status: 400, certainty: 'definite', retryable: false },
        });
        const receipt = await delivery();
        expect(receipt?.result).toBeUndefined();
        expect(receipt?.lastError).toEqual({
          code,
          status: 400,
          certainty: 'definite',
          retryable: false,
          attemptedAt: expect.any(Date),
          message: 'Agent trigger fire was rejected (400): content_filter_block',
        });
        expect(await providerCalls()).toBe(calls);
        if (calculator) expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');
        expect(
          await withMongo((db) => db.collection('messages').countDocuments({ conversationId })),
        ).toBe(0);
        const stream = await request.get(`/api/agents/chat/stream/${conversationId}?resume=true`, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 5_000,
        });
        expect(stream.status()).toBe(404);
        expect(await stream.json()).toMatchObject({ error: 'Stream not found' });
        await stream.dispose();
      } finally {
        try {
          if (automatic) {
            await requestJson(page, {
              path: `/api/schedules/${schedule.id}`,
              token,
              method: 'DELETE',
            });
          }
        } finally {
          await restoreRuntimeFilters(request, admin);
        }
      }
    });
  }

  /**
   * A failed model call does not fail the request: the turn ends with an error part and its
   * job completes. The run must still settle as an error, or a schedule whose model fails
   * every time shows as healthy and never reaches its auto-disable threshold.
   */
  test('a run whose model call fails settles as an error and counts the failure', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const schedule = await createSchedule(
      page,
      token,
      scheduleBody(agent.id, { prompt: `E2E_FORCED_ERROR:sched-${Date.now()}` }),
    );

    const result = await requestJson<RunNowResult>(page, {
      path: `/api/schedules/${schedule.id}/run`,
      token,
      method: 'POST',
    });
    expect(result.status).toBe('started');

    await expect
      .poll(async () => (await readSchedule(page, token, schedule.id))?.lastRun?.status, {
        timeout: 60000,
        intervals: [1000],
      })
      .toBe('error');

    const stored = await withMongo((db) =>
      db.collection('schedules').findOne({ id: schedule.id }, { projection: { failureCount: 1 } }),
    );
    expect(stored?.failureCount).toBe(1);
  });

  /**
   * A due schedule must fire on the engine's own tick, with no user action, exactly once, and
   * then advance past the occurrence. TICK_MS is 30s, so budget for one tick.
   *
   * The schedule is made due in the database rather than by the clock. Waiting for its own
   * first occurrence meant the next minute boundary plus this schedule's jitter (up to
   * SCHEDULE_JITTER_WINDOW_MS, 120s) before the tick under test even mattered: about 109s
   * in CI, and anywhere up to three and a half minutes. Creation still has to arm a future
   * occurrence, which is checked before the row is touched.
   */
  test('a due schedule fires automatically, once, and advances @scenario:due-schedule-fires-once-on-the-engine-tick', async ({
    page,
  }) => {
    test.setTimeout(180000);
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const label = `auto-${Date.now()}`;
    // Hourly ignores `hour` (cron `m * * * *`) but the payload schema still requires it. Half
    // an hour out keeps the schedule's own next occurrence clear of this test.
    const schedule = await createSchedule(
      page,
      token,
      scheduleBody(agent.id, {
        prompt: replyPrompt(label),
        cadence: { frequency: 'hourly', hour: 0, minute: (new Date().getUTCMinutes() + 30) % 60 },
        timezone: 'UTC',
      }),
    );
    const armed = await readSchedule(page, token, schedule.id);
    expect(armed?.nextRunAt).toBeTruthy();
    expect(new Date(armed!.nextRunAt!).getTime()).toBeGreaterThan(Date.now());

    const due = await withMongo((db) =>
      db
        .collection('schedules')
        .updateOne({ id: schedule.id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } }),
    );
    expect(due.matchedCount).toBe(1);

    // One engine tick (30s + 2s jitter) plus room for the generation.
    await expect
      .poll(async () => (await readSchedule(page, token, schedule.id))?.lastRun?.status, {
        timeout: 120000,
        intervals: [2000],
      })
      .toBe('success');

    const after = await readSchedule(page, token, schedule.id);
    // Exactly one run, and the occurrence was advanced to a future one rather than left due.
    expect(after?.runCount).toBe(1);
    expect(new Date(after!.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  /**
   * The run has a private stream, so the open page has nothing to attach to: it knows the planned
   * time from its first active-jobs answer and reads the messages again once the run is over.
   */
  test('an open chat shows the answer a schedule writes into it @scenario:schedule-answers-open-chat', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const admin = await loginAdmin(request);
    let cleanup = async () => {};
    try {
      await rewriteRuntimeConfig(request, admin, (config) => ({
        ...config,
        interface: Object.assign({}, config.interface, {
          schedules: { use: true, minIntervalMinutes: 1, fixed: true, fixedDispatch: true },
        }),
      }));
      await page.goto('/c/new', { timeout: 15_000 });
      const token = await getAccessToken(page);
      const agent = await ensureAgent(page, token);
      await page.goto(`/c/new?agent_id=${agent.id}`, { timeout: 15_000 });
      const label = `open-chat-${Date.now()}`;
      await sendMessageAndWaitForCompletion(page, replyPrompt(`${label}-first`));
      await expect(page).toHaveURL(/\/c\/[a-f0-9-]{36}$/);
      const schedule = await createSchedule(
        page,
        token,
        scheduleBody(agent.id, {
          prompt: replyPrompt(`${label}-second`),
          target: 'fixed',
          targetConversationId: new URL(page.url()).pathname.split('/').pop(),
        }),
      );
      cleanup = () =>
        requestJson(page, { path: `/api/schedules/${schedule.id}`, token, method: 'DELETE' });

      const due = new Date(Date.now() + 12_000);
      await withMongo((db) =>
        db.collection('schedules').updateOne({ id: schedule.id }, { $set: { nextRunAt: due } }),
      );
      await page.reload();
      const view = messagesView(page);
      await expect(view.getByText(replyText(`${label}-first`))).toBeVisible();
      const input = page.getByRole('textbox', { name: 'Message input' });
      await input.fill('half a sentence');
      expect(Date.now()).toBeLessThan(due.getTime());

      let asked = 0;
      page.on('request', (sent) => {
        if (sent.url().includes('/api/agents/chat/active')) asked += 1;
      });
      await page.waitForTimeout(due.getTime() - Date.now() - 1_000);
      expect(asked).toBe(0);

      await tickSchedules(request);
      await expect(view.getByText(replyText(`${label}-second`))).toBeVisible({ timeout: 45_000 });
      await expect(input).toHaveValue('half a sentence');
      await expect(input).toBeFocused();
    } finally {
      try {
        await cleanup();
      } finally {
        await restoreRuntimeFilters(request, admin);
      }
    }
  });

  /**
   * A run started in another tab is one the open chat cannot know of: without word from that
   * tab the answer waits for the chat list to refresh.
   */
  test('an open chat shows a run started by hand in another tab @scenario:other-tab-run-answers-open-chat', async ({
    page,
    context,
    request,
  }) => {
    test.setTimeout(90_000);
    const admin = await loginAdmin(request);
    let cleanup = async () => {};
    try {
      await rewriteRuntimeConfig(request, admin, (config) => ({
        ...config,
        interface: Object.assign({}, config.interface, {
          schedules: { use: true, minIntervalMinutes: 1, fixed: true, fixedDispatch: true },
        }),
      }));
      await page.goto('/c/new', { timeout: 15_000 });
      const token = await getAccessToken(page);
      const agent = await ensureAgent(page, token);
      await page.goto(`/c/new?agent_id=${agent.id}`, { timeout: 15_000 });
      const label = `other-tab-${Date.now()}`;
      await sendMessageAndWaitForCompletion(page, replyPrompt(`${label}-first`));
      await expect(page).toHaveURL(/\/c\/[a-f0-9-]{36}$/);
      const chat = new URL(page.url()).pathname.split('/').pop()!;

      /** A first reply still to be recorded as read would load the messages again by itself. */
      await page.reload({ timeout: 15_000 });
      await expect
        .poll(
          async () => {
            const { lastSeenAt, lastResponseAt } = await requestJson<{
              lastSeenAt?: string;
              lastResponseAt?: string;
            }>(page, { path: `/api/convos/${chat}`, token });
            return lastSeenAt != null && lastResponseAt != null && lastSeenAt >= lastResponseAt;
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      const view = messagesView(page);
      const input = page.getByRole('textbox', { name: 'Message input' });
      await input.fill('half a sentence');

      const schedule = await createSchedule(
        page,
        token,
        scheduleBody(agent.id, {
          prompt: replyPrompt(`${label}-second`),
          target: 'fixed',
          targetConversationId: chat,
        }),
      );
      cleanup = () =>
        requestJson(page, { path: `/api/schedules/${schedule.id}`, token, method: 'DELETE' });

      const other = await context.newPage();
      await other.goto('/c/new', { timeout: 15_000 });
      const automations = await openAutomations(other);
      await automations
        .locator(`[data-automation-id="${schedule.id}"]`)
        .getByRole('button', { name: /^More options/ })
        .click();
      await other.getByRole('menuitem', { name: 'Run now' }).click();
      await expect
        .poll(async () => (await readSchedule(page, token, schedule.id))?.lastRun?.status, {
          timeout: 30_000,
        })
        .toBe('success');

      await page.bringToFront();
      await expect(view.getByText(replyText(`${label}-second`))).toBeVisible({ timeout: 15_000 });
      await expect(input).toHaveValue('half a sentence');
      await other.close();
    } finally {
      try {
        await cleanup();
      } finally {
        await restoreRuntimeFilters(request, admin);
      }
    }
  });

  /**
   * A schedule left overdue, as a server finds it after being off: the late occurrence starts,
   * and the ones that fell due since were waiting behind nothing.
   */
  test('runs passed over while no server ran read as missed @scenario:passed-runs-read-as-missed', async ({
    page,
    request,
  }) => {
    await page.goto('/c/new', { timeout: 15_000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const schedule = await createSchedule(
      page,
      token,
      scheduleBody(agent.id, {
        prompt: replyPrompt(`passed-${Date.now()}`),
        cadence: { frequency: 'cron', expression: '* * * * *' },
      }),
    );
    try {
      await withMongo((db) =>
        db
          .collection('schedules')
          .updateOne({ id: schedule.id }, { $set: { nextRunAt: new Date(Date.now() - 600_000) } }),
      );
      await tickSchedules(request);
      const passed = async () => {
        const { runs } = await requestJson<RunHistory>(page, {
          path: '/api/schedules/runs',
          token,
        });
        return runs.filter((run) => run.scheduleId === schedule.id && run.status === 'missed');
      };
      await expect
        .poll(async () => (await passed()).length, { timeout: 30_000 })
        .toBeGreaterThan(1);
      expect(new Set((await passed()).map((run) => run.reason))).toEqual(new Set(['not_started']));

      await page.goto('/workspace/automations/activity', { timeout: 15_000 });
      await expect(page.getByText('Not started in time').first()).toBeVisible();
      await expect(page.getByText('The run before it was still waiting')).toHaveCount(0);
    } finally {
      await requestJson(page, { path: `/api/schedules/${schedule.id}`, token, method: 'DELETE' });
    }
  });

  test('rejects an invalid timezone before persisting anything', async ({ page }) => {
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);

    const before = await requestJson<ScheduleList>(page, { path: '/api/schedules', token });
    const rejected = await requestJson<unknown>(page, {
      path: '/api/schedules',
      token,
      method: 'POST',
      body: scheduleBody(agent.id, { timezone: 'Not/AZone' }),
    }).then(
      () => null,
      (err: Error) => err.message,
    );

    expect(rejected).toMatch(/400/);
    const after = await requestJson<ScheduleList>(page, { path: '/api/schedules', token });
    expect(after.schedules).toHaveLength(before.schedules.length);
  });

  /**
   * Edits through the schedule's page and proves the change round-trips the backend.
   *
   * Seeded over the API rather than created through the UI on purpose: creation
   * requires the agent picker, whose list comes from a React Query cache that an
   * API-created agent does not invalidate, and which renders virtualized. That made
   * the create half brittle for reasons that have nothing to do with schedules. UI
   * CREATION is therefore still uncovered — worth a follow-up that seeds the agent
   * before first paint.
   */
  test('edits a schedule through the UI with the cadence persisted', async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const name = uniqueName('UI Schedule');
    await createSchedule(
      page,
      token,
      scheduleBody(agent.id, { name, cadence: { frequency: 'weekly', hour: 8, minute: 0 } }),
    );

    const panel = await openAutomations(page);
    const persisted = panel.getByTestId('automation-row').filter({ hasText: name });
    await expect(persisted).toContainText(/Runs weekly/i, { timeout: 15000 });

    // EDIT in the Automations side panel: rename and move the cadence to Custom.
    await persisted.getByRole('button', { name: new RegExp(`^${name}`) }).click();
    const editForm = page.getByRole('form', { name: 'Edit schedule' });
    await expect(editForm).toBeVisible();
    const renamed = `${name} edited`;
    await editForm.locator('#schedule-panel-name').fill(renamed);
    await editForm.getByRole('radio', { name: 'Custom' }).click();
    await editForm.getByTestId('schedule-cron-input').fill('0 9 * * *');

    // Sticky footer keeps Save reachable even on a 720px viewport.
    const save = page.getByRole('button', { name: 'Save', exact: true }).first();
    await expect(save).toBeInViewport();
    /** The reload discards a request still in flight, so the save has to land before it. */
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && response.url().includes('/api/schedules/'),
    );
    await save.click();
    expect((await saved).ok()).toBeTruthy();

    await page.reload();
    const reloadedPanel = await openAutomations(page);
    const edited = reloadedPanel.getByTestId('automation-row').filter({ hasText: renamed });
    await expect(edited).toBeVisible({ timeout: 15000 });
    await expect(edited).toContainText(/Runs on cron 0 9 \* \* \*/i);
  });

  /**
   * Deleting a schedule mid-run must quiesce it: the in-flight generation is aborted and
   * the run settles, rather than the row lingering `started` and holding a global
   * capacity slot until the orphan sweep.
   */
  test('deleting a schedule while its run is active aborts the generation', async ({ page }) => {
    test.setTimeout(180000);
    await page.goto('/c/new', { timeout: 15000 });
    const token = await getAccessToken(page);
    const agent = await ensureAgent(page, token);
    const schedule = await createSchedule(
      page,
      token,
      // A slow reply keeps the generation in flight long enough to delete underneath it.
      scheduleBody(agent.id, { prompt: `E2E_SLOW_REPLY:del-${Date.now()}` }),
    );

    const started = await requestJson<RunNowResult>(page, {
      path: `/api/schedules/${schedule.id}/run`,
      token,
      method: 'POST',
    });
    const conversationId = started.conversationId!;
    expect(conversationId).toBeTruthy();

    // PROVE the run is actually generating before deleting. The schedule row is hidden
    // from the owner the instant it is soft-deleted, so its disappearance is no evidence
    // that the abort was delivered, the run settled, or the row was erased.
    await expect
      .poll(
        async () =>
          (
            await requestJson<{ active?: boolean }>(page, {
              path: `/api/agents/chat/status/${conversationId}`,
              token,
            })
          ).active,
        { timeout: 60000, intervals: [500] },
      )
      .toBe(true);

    await requestJson<unknown>(page, {
      path: `/api/schedules/${schedule.id}`,
      token,
      method: 'DELETE',
    });

    // The delete has to reach the loopback generation, not just hide the row.
    await expect
      .poll(async () => (await readRunStatus(page, conversationId, token))?.active, {
        timeout: 60000,
        intervals: [1000],
      })
      .toBe(false);

    expect(await readSchedule(page, token, schedule.id)).toBeUndefined();
  });
});
