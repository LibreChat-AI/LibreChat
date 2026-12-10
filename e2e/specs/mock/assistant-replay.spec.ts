import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Constants, ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessage } from 'librechat-data-provider';
import type { Page } from '@playwright/test';
import {
  messagesView,
  selectMockEndpoint,
  sendMessage,
  sendMessageAndWaitForCompletion,
} from './helpers';
import {
  loginAdmin,
  restoreRuntimeFilters,
  setRuntimeAssistantProtection,
} from './content-filters.helpers';
import { withMongo } from './db';

const provider = `http://127.0.0.1:${process.env.E2E_LABEL_PORT || '8889'}`;
const endpoint = { label: 'Assistant Replay Fixture', model: 'gpt-4o-mini' };
const approved = 'Approved replay prefix. '.repeat(6);
const rejected = 'private phrase example';
const blocked = Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON;

type Frame = {
  event?: string;
  data?: Agents.MessageDeltaEvent;
  sync?: boolean;
  resumeState?: Agents.ResumeState;
  final?: boolean;
  responseMessage?: TMessage;
};

type ProviderRequest = {
  stream: boolean;
  cancelled?: boolean;
  messages: { role: string; content: unknown }[];
};

function text(parts?: Agents.MessageContent) {
  if (typeof parts === 'string') return parts;
  return parts?.map((part) => (part.type === ContentTypes.TEXT ? part.text : '')).join('');
}

function frames(wire: string): Frame[] {
  expect(wire).not.toContain('private');
  return wire
    .split('\n')
    .slice(0, -1) // The latest progress event can end in a partial line.
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Frame);
}

function deltas(events: Frame[]) {
  return events
    .filter((frame) => frame.event === 'on_message_delta')
    .map((frame) => text(frame.data?.delta.content))
    .join('');
}

function expectBlocked(message?: TMessage | null) {
  expect(message).toMatchObject({ finish_reason: blocked });
  expect(text(message?.content)).toBe(approved);
  expect(JSON.stringify(message)).not.toContain('private');
}

async function captureStreams(page: Page) {
  const wires = new Map<string, string>();
  await page.exposeFunction('captureAssistantStream', (url: string, wire: string) => {
    wires.set(url, wire);
  });
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      this.addEventListener('progress', () => {
        if (
          !this.responseURL ||
          !new URL(this.responseURL).pathname.startsWith('/api/agents/chat/stream/')
        )
          return;
        void (
          window as Window & {
            captureAssistantStream?(url: string, wire: string): Promise<void>;
          }
        ).captureAssistantStream?.(this.responseURL, this.responseText);
      });
      send.apply(this, args);
    };
  });
  return wires;
}

test('reattaches before a batched assistant privacy block and retains only the approved prefix', async ({
  page,
  request,
}) => {
  test.skip(process.env.E2E_STREAM_STORE !== 'redis', 'Requires the standalone Redis fixture');
  test.setTimeout(120_000);
  const uri = process.env.REDIS_URI;
  if (!uri) throw new Error('The Redis test lane must provide REDIS_URI');
  const admin = await loginAdmin(request);
  const redis = new Redis(uri, {
    keyPrefix: `${process.env.REDIS_KEY_PREFIX}::`,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  const prompt = `E2E_ASSISTANT_OUTPUT: redis replay:${randomUUID()}`;
  const followUp = `E2E_ASSISTANT_OUTPUT: approved:${randomUUID()}`;
  const outgoing = async (user: string) => {
    const response = await request.get(`${provider}/__e2e/requests`);
    try {
      expect(response.ok()).toBe(true);
      const { requests } = (await response.json()) as { requests: ProviderRequest[] };
      return requests.filter(
        ({ stream, messages }) =>
          stream &&
          messages.at(-1)?.role === 'user' &&
          JSON.stringify(messages.at(-1)?.content).includes(user),
      );
    } finally {
      await response.dispose();
    }
  };
  try {
    await setRuntimeAssistantProtection(
      request,
      admin,
      {
        version: 1,
        assistantText: {
          timeoutMs: 60_000,
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'Private phrase', regex: rejected }],
          batching: { batchBytes: 128, flushMs: 25 },
        },
      },
      endpoint.label,
      `${provider}/v1`,
    );
    const wires = await captureStreams(page);
    await page.goto('/c/new');
    await selectMockEndpoint(page, endpoint);
    const [live, start] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname.startsWith('/api/agents/chat/stream/'),
      ),
      sendMessage(page, prompt),
    ]);
    expect(start.ok()).toBe(true);
    const { conversationId, streamId, generationCreatedAt } = (await start.json()) as {
      conversationId: string;
      streamId: string;
      generationCreatedAt: number;
    };
    expect(conversationId).toEqual(expect.any(String));
    expect(streamId).toEqual(expect.any(String));
    expect(generationCreatedAt).toEqual(expect.any(Number));
    const route = `/api/agents/chat/stream/${streamId}`;
    expect(new URL(live.url()).pathname).toBe(route);
    const view = messagesView(page);
    const prefix = view.getByText(approved.trim(), { exact: true });
    const notice = view.getByText('Blocked by reply privacy checks', { exact: false });
    await expect(prefix).toBeVisible();
    await expect.poll(() => wires.get(live.url())).toContain(approved);
    expect(deltas(frames(wires.get(live.url()) ?? ''))).toBe(approved);

    const key = `stream:{${streamId}}`;
    await expect
      .poll(async () => {
        const rows = await redis.xrange(`${key}:chunks`, '-', '+');
        expect(JSON.stringify(rows)).not.toContain('private');
        return deltas(
          rows.map(([, fields]) => JSON.parse(fields[fields.indexOf('event') + 1]) as Frame),
        );
      })
      .toBe(approved);

    // Destroy the first document and its live stream before visiting the conversation again.
    const lease = `${key}:subscriber-leases:${generationCreatedAt}`;
    await expect.poll(() => redis.zcard(lease)).toBe(1);
    await page.goto('about:blank');
    await expect.poll(() => redis.zcard(lease)).toBe(0);
    const reattached = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === route && url.searchParams.get('resume') === 'true';
    });
    await page.goto(`/c/${conversationId}`);
    const replay = await reattached;
    expect(replay.ok()).toBe(true);
    expect(new URL(replay.url()).searchParams.get('generationCreatedAt')).toBe(
      String(generationCreatedAt),
    );
    await expect
      .poll(() => {
        const sync = frames(wires.get(replay.url()) ?? '').find((frame) => frame.sync);
        return text(sync?.resumeState?.aggregatedContent);
      })
      .toBe(approved);
    await expect(prefix).toBeVisible();
    await expect(notice).toHaveCount(0);
    expect(await redis.hmget(`${key}:job`, 'createdAt', 'status', 'finalEvent')).toEqual([
      String(generationCreatedAt),
      'running',
      null,
    ]);

    const release = await request.post(`${provider}/__e2e/release`);
    expect(release.ok()).toBe(true);
    await release.dispose();
    await expect(notice).toBeVisible();
    await expect
      .poll(() => outgoing(prompt))
      .toEqual([expect.objectContaining({ cancelled: true })]);
    const events = frames(await replay.text());
    const finals = events.filter((frame) => frame.final);
    expect(finals).toHaveLength(1);
    expect(deltas(events)).toBe('');
    expectBlocked(finals[0].responseMessage);

    const [epoch, payload] = await redis.hmget(`${key}:job`, 'createdAt', 'finalEvent');
    expect(epoch).toBe(String(generationCreatedAt));
    const stored = JSON.parse(payload ?? 'null') as Frame | null;
    expect(stored?.final).toBe(true);
    expect(payload).not.toContain('private');
    expectBlocked(stored?.responseMessage);
    const saved = await withMongo((db) =>
      db.collection<TMessage>('messages').findOne({ conversationId, isCreatedByUser: false }),
    );
    expectBlocked(saved);
    expect(saved?.messageId).toEqual(expect.any(String));
    expect(stored?.responseMessage?.messageId).toBe(saved?.messageId);
    expect(finals[0].responseMessage?.messageId).toBe(saved?.messageId);

    await page.reload();
    await expect(notice).toBeVisible();
    await expect(prefix).toBeVisible();
    await expect(view).not.toContainText('private');
    await sendMessageAndWaitForCompletion(page, followUp);
    const calls = await outgoing(followUp);
    expect(calls).toHaveLength(1);
    const [next] = calls;
    expect(next?.messages).toContainEqual(
      expect.objectContaining({ role: 'user', content: expect.stringContaining(prompt) }),
    );
    expect(next?.messages.filter(({ role }) => role === 'assistant')).toEqual([]);
    expect(JSON.stringify(next)).not.toContain('Approved replay prefix.');
    expect(JSON.stringify(next)).not.toContain('private');
  } finally {
    redis.disconnect();
    try {
      await request.post(`${provider}/__e2e/reset`);
    } finally {
      await restoreRuntimeFilters(request, admin);
    }
  }
});
