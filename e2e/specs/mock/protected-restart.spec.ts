import fs from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { expect, request as playwrightRequest, test } from '@playwright/test';
import { Constants, ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { Agents, TMessage } from 'librechat-data-provider';
import type { AgentDetail } from './agents.helpers';
import {
  loginAdmin,
  restoreRuntimeFilters,
  setRuntimeAssistantProtection,
} from './content-filters.helpers';
import { restartRejected } from '../../fixtures/calculator.cjs';
import { cleanupAgent, selectAgent, uniqueAgentName } from './agents.helpers';
import { getAccessToken, requestJson, sendMessage } from './helpers';
import { withMongo } from './db';

const provider = `http://127.0.0.1:${process.env.E2E_LABEL_PORT || '8889'}`;
const endpoint = 'Protected Restart Fixture';
const approved = 'Approved replay prefix. '.repeat(6);
const toolResult = '62027';
const toolWithheld = JSON.stringify({ type: ErrorTypes.TOOL_OUTPUT_WITHHELD });
const approvedCall = {
  type: ContentTypes.TOOL_CALL,
  tool_call: expect.objectContaining({ name: 'calculator', output: toolResult }),
};

type Start = { conversationId: string; streamId: string; generationCreatedAt: number };
type Frame = {
  final?: boolean;
  responseMessage?: TMessage;
  sync?: boolean;
  resumeState?: Agents.ResumeState;
};
type Call = {
  stream: boolean;
  cancelled?: boolean;
  messages: { role: string; content: unknown }[];
};

function frames(wire: string): Frame[] {
  return wire
    .split('\n\n')
    .slice(0, -1)
    .flatMap((event) => {
      const data = event.split('\n').find((line) => line.startsWith('data: '));
      return data == null ? [] : [JSON.parse(data.slice(6)) as Frame];
    });
}

function auditPath(prompt: string) {
  return path.resolve(__dirname, '../../.generated', `${prompt.replaceAll(':', '-')}.calls`);
}

test.skip(
  process.env.E2E_STREAM_STORE !== 'redis' ||
    process.env.E2E_REPLICAS !== '2' ||
    process.env.E2E_REPLICA_DIAGNOSTIC !== 'true',
  'Requires the two-process Redis recovery fixture',
);

test('distinguishes the rejected calculator result from numeric event timing', () => {
  const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
  const timing = sse({ event: 'on_tool_preparation', data: { observed_at: 1796730318801 } });
  const result = sse({
    event: 'on_run_step_completed',
    data: {
      result: {
        type: ContentTypes.TOOL_CALL,
        tool_call: { name: 'calculator', output: restartRejected },
      },
    },
  });
  expect(timing).toContain('73031');
  expect(timing).not.toContain(restartRejected);
  expect(timing + result).toContain(restartRejected);
});

for (const policy of ['assistantText', 'toolText'] as const) {
  test(`${policy} fails closed when its generation owner is killed`, async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const admin = await loginAdmin(request);
    const uri = process.env.REDIS_URI;
    if (!uri) throw new Error('The Redis test lane must provide REDIS_URI');
    const redis = new Redis(uri, {
      keyPrefix: `${process.env.REDIS_KEY_PREFIX}::`,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    const assistant = policy === 'assistantText';
    const rejected = assistant ? 'private' : restartRejected;
    let agentId: string | undefined;
    const audits: string[] = [];
    const replica = async (action: 'stop' | 'restart') => {
      const control = await request.post('/__e2e/replica', {
        headers: {
          'x-e2e-target': action === 'stop' ? '2' : '1',
          ...(action === 'stop' && { 'x-e2e-stop-primary': 'true' }),
          ...(action === 'restart' && { 'x-e2e-restart-primary': 'true' }),
        },
      });
      expect(control.ok()).toBe(true);
      const result = await control.json();
      await control.dispose();
      return result;
    };
    let stopped = false;
    try {
      await setRuntimeAssistantProtection(
        request,
        admin,
        {
          version: 1,
          [policy]: {
            timeoutMs: 60_000,
            starterPatterns: [],
            customPatterns: [
              {
                id: 'fixture',
                label: 'Synthetic output',
                regex: assistant ? 'private phrase example' : `^${rejected}$`,
              },
            ],
            ...(assistant && { batching: { batchBytes: 128, flushMs: 25 } }),
          },
        },
        endpoint,
        `${provider}/v1`,
      );
      await page.goto('/c/new');
      const token = await getAccessToken(page);
      const headers = {
        Authorization: `Bearer ${token}`,
        'User-Agent': await page.evaluate(() => navigator.userAgent),
      };
      const agent = await requestJson<AgentDetail>(page, {
        path: '/api/agents',
        token,
        method: 'POST',
        body: {
          name: uniqueAgentName('Protected Restart'),
          provider: endpoint,
          model: 'gpt-4o-mini',
          tools: assistant ? [] : ['calculator'],
        },
      });
      agentId = agent.id;
      const start = async (prompt: string) => {
        await page.goto('/c/new');
        await selectAgent(page, agent.name!);
        const response = await sendMessage(page, prompt);
        expect(response.ok()).toBe(true);
        expect(await response.headerValue('x-e2e-serving-replica')).toBe('1');
        expect(response.request().postDataJSON()).toMatchObject({ agent_id: agent.id });
        const run = (await response.json()) as Start;
        expect(run).toMatchObject({
          conversationId: expect.any(String),
          streamId: expect.any(String),
          generationCreatedAt: expect.any(Number),
        });
        return run;
      };
      const calls = async () => {
        const response = await request.get(`${provider}/__e2e/requests`);
        try {
          expect(response.ok()).toBe(true);
          const result = (await response.json()) as { requests: Call[] };
          return result.requests.filter(({ stream }) => stream);
        } finally {
          await response.dispose();
        }
      };
      const messages = (run: Start) =>
        withMongo((db) =>
          db
            .collection<TMessage>('messages')
            .find({ conversationId: run.conversationId })
            .toArray(),
        );
      const expectRetained = (content: Agents.ResumeState['aggregatedContent']) => {
        if (assistant) expect(JSON.stringify(content)).toContain(approved);
        else expect(content).toContainEqual(expect.objectContaining(approvedCall));
      };
      const control = async (allow: boolean) => {
        const id = randomUUID();
        const prompt = assistant
          ? `E2E_ASSISTANT_OUTPUT: ${allow ? 'approved' : 'withhold'} ${id}`
          : `E2E_CALCULATOR_RESULT:${allow ? 'allow' : 'withhold'}:${id}:restart-control`;
        if (!assistant) audits.push(auditPath(prompt));
        const run = await start(prompt);
        const response = await request.get(`/api/agents/chat/stream/${run.streamId}?resume=true`, {
          headers,
        });
        expect(response.ok()).toBe(true);
        const wire = await response.text();
        await response.dispose();
        expect(wire).not.toContain(rejected);
        const final = frames(wire).filter((frame) => frame.final);
        expect(final).toHaveLength(1);
        const message = final[0].responseMessage;
        const saved = (await messages(run)).find((row) => row.messageId === message?.messageId);
        expect(saved).toBeDefined();
        for (const row of [message, saved]) {
          const output = JSON.stringify(row);
          expect(output).not.toContain(rejected);
          if (assistant) {
            if (allow) expect(output).toContain('approved answer.');
            else expect(row?.finish_reason).toBe(Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON);
            continue;
          }
          const calls = row?.content?.filter((part) => part.type === ContentTypes.TOOL_CALL);
          const errors = row?.content?.filter((part) => part.type === ContentTypes.ERROR);
          expect(calls).toHaveLength(1);
          expect(calls?.[0].tool_call).toMatchObject({ name: 'calculator' });
          if (allow) {
            expect(calls?.[0].tool_call).toMatchObject({ output: toolResult });
            expect(errors).toHaveLength(0);
          } else {
            expect(calls?.[0].tool_call).not.toHaveProperty('output');
            expect(errors).toEqual([expect.objectContaining({ error: toolWithheld })]);
          }
        }
        if (!assistant) expect(fs.readFileSync(auditPath(prompt), 'utf8')).toBe('call\n');
      };
      await control(true);
      await control(false);

      const prompt = assistant
        ? `E2E_ASSISTANT_OUTPUT: redis replay:${randomUUID()}`
        : `E2E_CALCULATOR_RESULT:allow:${randomUUID()}:restart`;
      const audit = auditPath(prompt);
      if (!assistant) audits.push(audit);
      const before = (await calls()).length;
      const run = await start(prompt);
      const key = `stream:{${run.streamId}}`;
      await expect
        .poll(async () => {
          const rows = await redis.xrange(`${key}:chunks`, '-', '+');
          const payload = JSON.stringify(rows);
          expect(payload).not.toContain(rejected);
          if (assistant) return payload.includes(approved);
          return rows.some(([, fields]) => {
            const event = JSON.parse(fields[fields.indexOf('event') + 1]) as {
              event: string;
              data?: { result?: Agents.ToolEndEvent };
            };
            const call = event.data?.result?.tool_call;
            return (
              event.event === 'on_run_step_completed' &&
              call?.name === 'calculator' &&
              call.output === toolResult
            );
          });
        })
        .toBe(true);
      const generationCalls = async () => (await calls()).slice(before);
      await expect
        .poll(async () => (await generationCalls()).map((call) => call.messages.at(-1)?.role))
        .toEqual(assistant ? ['user'] : ['user', 'tool']);
      const pending = await generationCalls();
      expect(JSON.stringify(pending[0].messages.at(-1)?.content)).toContain(prompt);
      expect(pending.at(-1)?.cancelled).toBeUndefined();
      if (!assistant) expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');
      expect(await redis.hmget(`${key}:job`, 'createdAt', 'status', 'finalEvent')).toEqual([
        String(run.generationCreatedAt),
        'running',
        null,
      ]);
      // The harness only replies after SIGKILL has been observed; it cannot drain this run.
      const crash = await replica('stop');
      stopped = crash.stopped === true;
      expect(crash).toMatchObject({ target: 2, stopped: true });
      await expect.poll(async () => (await generationCalls()).at(-1)?.cancelled).toBe(true);

      const statusPath = `/api/agents/chat/status/${run.conversationId}`;
      const status = async () => {
        const response = await request.get(statusPath, { headers });
        try {
          expect(response.ok()).toBe(true);
          expect(response.headers()['x-e2e-serving-replica']).toBe('2');
          expect(await response.text()).not.toContain(rejected);
          return await response.json();
        } finally {
          await response.dispose();
        }
      };
      const route = `/api/agents/chat/stream/${run.streamId}?resume=true&generationCreatedAt=${run.generationCreatedAt}`;
      if (assistant) {
        if (!baseURL) throw new Error('Protected restart requires a base URL');
        const tenantId = `protected-replay-${randomUUID()}`;
        const email = `${tenantId}@example.test`;
        const password = `Synthetic!${randomUUID()}`;
        const foreign = await playwrightRequest.newContext({
          baseURL,
          extraHTTPHeaders: { 'X-Tenant-Id': tenantId },
        });
        try {
          const registration = await foreign.post('/api/auth/register', {
            data: { email, name: 'Foreign replay fixture', password, confirm_password: password },
          });
          expect(registration.ok()).toBe(true);
          await registration.dispose();
          const login = await foreign.post('/api/auth/login', { data: { email, password } });
          expect(login.ok()).toBe(true);
          const { token } = await login.json();
          await login.dispose();
          expect(typeof token).toBe('string');
          const accounts = await withMongo((db) =>
            db.collection('users').countDocuments({ email, tenantId }),
          );
          expect(accounts).toBe(1);
          for (const path of [statusPath, route]) {
            const denied = await foreign.get(path, {
              headers: { Authorization: `Bearer ${token}` },
              timeout: 5_000,
            });
            try {
              expect(denied.headers()['x-e2e-serving-replica']).toBe('2');
              expect(denied.status()).toBe(403);
              const wire = await denied.text();
              expect(wire).not.toContain(approved);
              expect(wire).not.toContain(rejected);
              expect(wire).not.toContain('aggregatedContent');
              expect(wire).not.toContain('resumeState');
            } finally {
              await denied.dispose();
            }
          }
        } finally {
          await foreign.dispose();
          await withMongo((db) => db.collection('users').deleteOne({ email, tenantId }));
        }
      }
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 10_000);
      try {
        // Inspect the actual SSE wire from replica 2, not just its JSON snapshot.
        const response = await fetch(new URL(route, page.url()), { headers, signal: abort.signal });
        expect(response.status).toBe(200);
        expect(response.headers.get('x-e2e-serving-replica')).toBe('2');
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let wire = '';
        let sync: Frame | undefined;
        while (sync == null) {
          const { done, value } = await reader.read();
          expect(done, 'SSE ended before replaying a sync frame').toBe(false);
          wire += value;
          expect(wire).not.toContain(rejected);
          const events = frames(wire);
          expect(events.some((frame) => frame.final)).toBe(false);
          sync = events.find((frame) => frame.sync);
        }
        expectRetained(sync.resumeState?.aggregatedContent);
      } finally {
        clearTimeout(timeout);
        abort.abort();
      }

      const recovered = await status();
      expect(recovered).toMatchObject({ createdAt: run.generationCreatedAt, status: 'running' });
      expectRetained(recovered.aggregatedContent);
      expect(JSON.stringify(recovered)).not.toContain('Calculation complete.');

      // Move only the liveness clock past the 20-minute Redis failsafe. The other
      // app's real cleanup must retire the original job and its replay data.
      await redis.hset(`${key}:job`, 'lastActiveAt', String(Date.now() - 21 * 60_000));
      await expect.poll(async () => (await status()).active, { timeout: 75_000 }).toBe(false);
      expect(await redis.exists(`${key}:job`, `${key}:chunks`, `${key}:runsteps`)).toBe(0);
      const replay = await request.get(route, { headers, timeout: 5_000 });
      expect(replay.headers()['x-e2e-serving-replica']).toBe('2');
      expect(replay.status()).toBe(404);
      expect(await replay.json()).toMatchObject({ error: 'Stream not found' });
      expect(await replay.text()).not.toContain(rejected);
      await replay.dispose();
      const saved = await messages(run);
      expect(saved).toContainEqual(
        expect.objectContaining({ isCreatedByUser: true, text: prompt }),
      );
      expect(saved.filter((row) => !row.isCreatedByUser)).toEqual([]);
      expect(await generationCalls()).toHaveLength(assistant ? 1 : 2);
      if (!assistant) expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');
    } finally {
      redis.disconnect();
      try {
        await cleanupAgent(page, agentId);
        for (const audit of audits) fs.rmSync(audit, { force: true });
      } finally {
        try {
          await restoreRuntimeFilters(request, admin);
        } finally {
          if (stopped) expect(await replica('restart')).toMatchObject({ target: 1 });
        }
      }
    }
  });
}
