import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { expect, test } from '@playwright/test';
import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { AgentDetail } from './agents.helpers';
import { cleanupAgent, selectAgent, uniqueAgentName } from './agents.helpers';
import { getAccessToken, messagesView, requestJson, sendMessage } from './helpers';
import {
  loginAdmin,
  setRuntimeAssistantProtection,
  restoreRuntimeFilters,
} from './content-filters.helpers';
import { withMongo } from './db';

const provider = `http://127.0.0.1:${process.env.E2E_LABEL_PORT || '8889'}/v1`;
const endpoint = 'Calculator Replay Fixture';
const approved = '62027';
const rejected = '73031';
const withheld = 'The tool result was withheld because it could not pass privacy checks.';

type Frame = { final?: boolean; sync?: boolean; responseMessage?: TMessage };

function finalFrame(wire: string, reattach = false): Frame {
  expect(wire).not.toContain(rejected);
  const frames = wire
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Frame);
  if (reattach) expect(frames).toContainEqual(expect.objectContaining({ sync: true }));
  const terminal = frames.filter((frame) => frame.final === true);
  expect(terminal).toHaveLength(1);
  return terminal[0];
}

function expectProtectedMessage(message: TMessage | null | undefined, allowed: boolean) {
  expect(JSON.stringify(message)).not.toContain(rejected);
  const calls = message?.content?.filter((part) => part.type === ContentTypes.TOOL_CALL);
  expect(calls).toHaveLength(1);
  expect(calls?.[0].tool_call).toMatchObject({ name: 'calculator' });
  const errors = message?.content?.filter((part) => part.type === ContentTypes.ERROR);
  if (allowed) {
    expect(calls?.[0].tool_call).toMatchObject({ output: approved });
    expect(errors).toHaveLength(0);
  } else {
    expect(calls?.[0].tool_call).not.toHaveProperty('output');
    expect(errors).toEqual([
      expect.objectContaining({ error: JSON.stringify({ type: ErrorTypes.TOOL_OUTPUT_WITHHELD }) }),
    ]);
  }
}

test('reattaches to protected calculator results without executing the tool again', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const admin = await loginAdmin(request);
  let agent: AgentDetail | undefined;
  const audits: string[] = [];
  const redisUri = process.env.REDIS_URI;
  const redisMode = process.env.E2E_STREAM_STORE === 'redis';
  if (redisMode && !redisUri) throw new Error('The Redis test lane must provide REDIS_URI');
  const redis =
    redisMode && redisUri
      ? new Redis(redisUri, {
          keyPrefix: `${process.env.REDIS_KEY_PREFIX}::`,
          maxRetriesPerRequest: 0,
          retryStrategy: () => null,
        })
      : undefined;
  try {
    await setRuntimeAssistantProtection(
      request,
      admin,
      {
        version: 1,
        toolText: {
          timeoutMs: 10_000,
          starterPatterns: [],
          customPatterns: [{ id: 'fixture', label: 'Synthetic result', regex: `^${rejected}$` }],
        },
      },
      endpoint,
      provider,
    );
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    agent = await requestJson<AgentDetail>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: uniqueAgentName('Protected Calculator'),
        provider: endpoint,
        model: 'gpt-4o-mini',
        tools: ['calculator'],
      },
    });

    for (const control of ['allow', 'withhold']) {
      const prompt = `E2E_CALCULATOR_RESULT:${control}:${randomUUID()}`;
      const audit = path.resolve(
        __dirname,
        '../../.generated',
        `${prompt.replaceAll(':', '-')}.calls`,
      );
      audits.push(audit);
      await selectAgent(page, agent.name!);
      const [live, start] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname.startsWith('/api/agents/chat/stream/'),
        ),
        sendMessage(page, prompt),
      ]);
      expect(start.ok()).toBe(true);
      expect(start.request().postDataJSON()).toMatchObject({ agent_id: agent.id });
      const { conversationId, streamId, generationCreatedAt } = await start.json();
      expect(conversationId).toEqual(expect.any(String));
      expect(streamId).toEqual(expect.any(String));
      expect(generationCreatedAt).toEqual(expect.any(Number));
      expect(new URL(live.url()).pathname).toBe(`/api/agents/chat/stream/${streamId}`);
      const allowed = control === 'allow';
      const visible = allowed ? 'Calculation complete.' : withheld;
      const liveFinal = finalFrame(await live.text());
      expectProtectedMessage(liveFinal.responseMessage, allowed);
      await expect(messagesView(page)).toContainText(visible);

      const saved = await withMongo((db) =>
        db.collection<TMessage>('messages').findOne({ conversationId, isCreatedByUser: false }),
      );
      expectProtectedMessage(saved, allowed);
      expect(saved?.messageId).toEqual(expect.any(String));
      expect(liveFinal.responseMessage?.messageId).toBe(saved?.messageId);
      expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');

      // Confirm the terminal payload exists in Redis independently of the server's live runtime.
      if (redis) {
        const [epoch, payload] = await redis.hmget(
          `stream:{${streamId}}:job`,
          'createdAt',
          'finalEvent',
        );
        expect(epoch).toBe(String(generationCreatedAt));
        const stored = JSON.parse(payload ?? 'null') as Frame | null;
        expect(stored?.final).toBe(true);
        expectProtectedMessage(stored?.responseMessage, allowed);
        expect(stored?.responseMessage?.messageId).toBe(saved?.messageId);
        expect(payload).not.toContain(rejected);
      }
      const replay = await request.get(
        `/api/agents/chat/stream/${streamId}?resume=true&generationCreatedAt=${generationCreatedAt}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(replay.ok()).toBe(true);
      const restored = finalFrame(await replay.text(), true);
      await replay.dispose();
      expectProtectedMessage(restored.responseMessage, allowed);
      expect(restored.responseMessage?.messageId).toBe(saved?.messageId);
      await page.reload();
      await expect(messagesView(page)).toContainText(visible);
      await expect(messagesView(page)).not.toContainText(rejected);
      expect(fs.readFileSync(audit, 'utf8')).toBe('call\n');
    }
  } finally {
    redis?.disconnect();
    try {
      await cleanupAgent(page, agent?.id);
    } finally {
      for (const audit of audits) fs.rmSync(audit, { force: true });
      await restoreRuntimeFilters(request, admin);
    }
  }
});
