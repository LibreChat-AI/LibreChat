import express from 'express';
import request from 'supertest';
import { tenantStorage } from '@librechat/data-schemas';
import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { GenerationJobMetadata } from '~/types/stream';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createGetConversationHandler } from './load';

const conversationId = '3e2ab396-29ef-48dc-a505-8a4d4d819372';
const owner = { id: 'owner', tenantId: 'tenant-a' };
const managers: GenerationJobManagerClass[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.destroy()));
  jest.restoreAllMocks();
});

async function setup(
  options: {
    stored?: Pick<TConversation, 'conversationId' | 'subagentThread'>;
    user?: { id: string; tenantId?: string } | null;
    metadata?: Partial<GenerationJobMetadata>;
    expiresAt?: number;
    prompt?: boolean;
    now?: () => number;
    resolveTarget?: Parameters<typeof createGetConversationHandler>[0]['resolveTarget'];
  } = {},
) {
  const jobs = new GenerationJobManagerClass();
  const store = new InMemoryJobStore({ ttlAfterComplete: 60_000 });
  jobs.configure({
    jobStore: store,
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  jobs.initialize();
  managers.push(jobs);
  const tenantId =
    options.metadata && 'tenantId' in options.metadata ? options.metadata.tenantId : owner.tenantId;
  const job = await tenantStorage.run({ tenantId: tenantId || undefined, userId: owner.id }, () =>
    jobs.createJob(conversationId, owner.id, conversationId, {
      initialMetadata: {
        tenantId,
        conversationId,
        isNewConversation: true,
        endpoint: EModelEndpoint.agents,
        agent_id: 'agent-clock',
        model: 'test-model',
        userMessage: {
          messageId: 'input-message',
          parentMessageId: String(Constants.NO_PARENT),
          conversationId,
          text: 'Use the protected clock',
        },
        ...options.metadata,
      },
    }),
  );
  if (options.prompt !== false) {
    await jobs.emitChunk(conversationId, {
      event: 'on_run_step',
      data: {
        id: 'oauth-step',
        runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'oauth-call', name: 'oauth_mcp_clock', args: '' }],
        },
      },
    });
    await jobs.emitChunk(conversationId, {
      event: 'on_run_step_delta',
      data: {
        id: 'oauth-step',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'oauth_mcp_clock', args: '' }],
          auth: 'https://fixture.example/authorize',
          expires_at: options.expiresAt ?? Date.now() + 60_000,
        },
      },
    });
  }
  const getConvo = jest
    .fn<
      Promise<Pick<TConversation, 'conversationId' | 'subagentThread'> | null>,
      [string, string]
    >()
    .mockResolvedValue(options.stored ?? null);
  const logger = { error: jest.fn() };
  const handler = createGetConversationHandler({
    getConvo,
    jobs,
    logger,
    now: options.now,
    resolveTarget: options.resolveTarget,
  });
  const app = express();
  app.get('/:conversationId', async (req, res) => {
    await handler(
      {
        params: req.params,
        query: req.query,
        user: options.user === null ? undefined : (options.user ?? owner),
      },
      res,
    );
  });
  return { app, jobs, job, store, getConvo, logger };
}

test('recovers a real first-turn OAuth job without writing draft history or exposing its prompt', async () => {
  const { app, jobs, job, getConvo } = await setup();
  const stateSpy = jest.spyOn(jobs, 'getResumeState');
  const result = await request(app).get(`/${conversationId}`).expect(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body).toEqual({
    conversationId,
    endpoint: 'agents',
    agent_id: 'agent-clock',
    model: 'test-model',
    title: 'New Chat',
    user: owner.id,
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.createdAt).toISOString(),
  });
  expect(getConvo).toHaveBeenCalledWith(owner.id, conversationId);
  expect(stateSpy).toHaveBeenCalledWith(conversationId, undefined, {
    readIf: expect.any(Function),
  });
  expect(JSON.stringify(result.body)).not.toMatch(/authorize|authURL|protected clock/);
});

test.each([undefined, ''])('normalizes the application tenant alias %s', async (tenantId) => {
  const { app } = await setup({
    user: { id: owner.id, tenantId },
    metadata: { tenantId: tenantId === '' ? undefined : '' },
  });
  const result = await request(app).get(`/${conversationId}`).expect(200);
  expect(result.body.conversationId).toBe(conversationId);
});

test('recovers a first turn while its captured retention deadline is still live', async () => {
  const { app } = await setup({
    metadata: { retentionExpiresAt: new Date(Date.now() + 60_000).toISOString() },
  });
  const result = await request(app).get(`/${conversationId}`);
  expect(result.status).toBe(200);
});

test.each([
  { isNewConversation: false },
  { isNewConversation: undefined },
  { retentionExpiresAt: new Date(0).toISOString() },
  { retentionExpiresAt: 'invalid' },
])('denies ineligible metadata before reading private resume content: %j', async (metadata) => {
  const { app, store } = await setup({ metadata });
  const snapshot = jest.spyOn(store, 'getRunSteps');
  await request(app).get(`/${conversationId}`).expect(404);
  expect(snapshot).not.toHaveBeenCalled();
});

test.each(['abort', 'retention', 'provenance'] as const)(
  'rechecks %s eligibility after reading the resume snapshot',
  async (change) => {
    const { app, jobs, job, store } = await setup();
    const read = store.getRunSteps.bind(store);
    jest.spyOn(store, 'getRunSteps').mockImplementationOnce(async (...args) => {
      const steps = await read(...args);
      if (change === 'abort') {
        await jobs.abortJob(conversationId, { expectedCreatedAt: job.createdAt });
      } else {
        await jobs.updateMetadata(
          conversationId,
          change === 'retention'
            ? { retentionExpiresAt: new Date(0).toISOString() }
            : { isNewConversation: false },
          job.createdAt,
        );
      }
      return steps;
    });
    const result = await request(app).get(`/${conversationId}`);
    expect(result.status).toBe(404);
  },
);

test('rejects retention expiry during the snapshot while the OAuth prompt is still live', async () => {
  const startedAt = Date.now();
  let now = startedAt;
  const { app, store } = await setup({
    now: () => now,
    metadata: { retentionExpiresAt: new Date(startedAt + 60_000).toISOString() },
    expiresAt: startedAt + 3_600_000,
  });
  const read = store.getRunSteps.bind(store);
  jest.spyOn(store, 'getRunSteps').mockImplementationOnce(async (...args) => {
    const steps = await read(...args);
    now = startedAt + 120_000;
    return steps;
  });
  const result = await request(app).get(`/${conversationId}`);
  expect(result.status).toBe(404);
});

test('denies another owner before reading private resume content', async () => {
  const { app, store } = await setup({ user: { ...owner, id: 'other-owner' } });
  const snapshot = jest.spyOn(store, 'getRunSteps');
  await request(app).get(`/${conversationId}`).expect(404);
  expect(snapshot).not.toHaveBeenCalled();
});

test('returns established history unchanged without a generation lookup', async () => {
  const stored = { conversationId, title: 'Established history', endpoint: EModelEndpoint.agents };
  const { app, jobs } = await setup({ stored });
  const lookup = jest.spyOn(jobs, 'getResumeState');
  const result = await request(app).get(`/${conversationId}`).expect(200);
  expect(result.body).toEqual(stored);
  expect(lookup).not.toHaveBeenCalled();
});

test('serves established history when target resolution fails', async () => {
  const stored = { conversationId, endpoint: 'retired-provider', messages: ['saved-message'] };
  const resolveTarget = jest.fn().mockRejectedValue(new Error('private provider failure'));
  const { app, logger } = await setup({ stored, resolveTarget });
  const result = await request(app).get(`/${conversationId}`).expect(200);

  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body).toEqual({ ...stored, targetResolutionFailed: true });
  expect(resolveTarget).toHaveBeenCalledWith(expect.objectContaining({ user: owner }), stored);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private provider failure');
});

test('does not recover hidden subagent history through the top-level route', async () => {
  const { app, jobs } = await setup({
    stored: {
      conversationId,
      subagentThread: {
        parentConversationId: 'parent',
        parentMessageId: 'message',
        rootConversationId: 'parent',
        parentToolCallId: 'call',
        subagentType: 'agent',
        subagentKind: 'agent',
        depth: 1,
      },
    },
  });
  const lookup = jest.spyOn(jobs, 'getResumeState');
  await request(app).get(`/${conversationId}`).expect(404);
  expect(lookup).not.toHaveBeenCalled();
});

test.each([
  ['another owner', { user: { id: 'other-owner', tenantId: owner.tenantId } }],
  ['same owner in another tenant', { user: { ...owner, tenantId: 'tenant-b' } }],
  ['temporary chat', { metadata: { isTemporary: true } }],
  ['established turn with missing history', { metadata: { isNewConversation: false } }],
  ['legacy job without first-turn proof', { metadata: { isNewConversation: undefined } }],
  ['expired retention', { metadata: { retentionExpiresAt: new Date(0).toISOString() } }],
  ['invalid retention', { metadata: { retentionExpiresAt: 'not-a-deadline' } }],
  ['empty retention', { metadata: { retentionExpiresAt: '' } }],
  ['missing originating message', { metadata: { userMessage: undefined } }],
  [
    'empty originating message identity',
    {
      metadata: {
        userMessage: { messageId: '', conversationId },
      },
    },
  ],
  ['another endpoint', { metadata: { endpoint: 'openAI' } }],
  ['missing agent', { metadata: { agent_id: undefined } }],
  [
    'mismatched message conversation',
    {
      metadata: {
        userMessage: {
          messageId: 'input-message',
          parentMessageId: String(Constants.NO_PARENT),
          conversationId: 'different',
          text: 'Use the protected clock',
        },
      },
    },
  ],
  ['expired prompt', { expiresAt: Date.now() - 60_000 }],
  ['missing prompt', { prompt: false }],
] satisfies Array<[string, Parameters<typeof setup>[0]]>)(
  'fails closed for %s',
  async (_name, options) => {
    const { app } = await setup(options);
    const result = await request(app).get(`/${conversationId}`);
    expect(result.status).toBe(404);
  },
);

test('does not recover completed or deleted jobs', async () => {
  const { app, jobs, job, store } = await setup();
  await jobs.completeJob(conversationId, undefined, job.createdAt);
  expect((await request(app).get(`/${conversationId}`)).status).toBe(404);
  await store.deleteJob(conversationId, job.createdAt);
  expect((await request(app).get(`/${conversationId}`)).status).toBe(404);
});

test('does not recover an aborted job', async () => {
  const { app, jobs, job } = await setup();
  await jobs.abortJob(conversationId, { expectedCreatedAt: job.createdAt });
  expect((await request(app).get(`/${conversationId}`)).status).toBe(404);
});

test('does not return a replacement generations state', async () => {
  const { app, jobs, job, store } = await setup();
  const originalRead = store.getRunSteps.bind(store);
  jest.spyOn(store, 'getRunSteps').mockImplementationOnce(async (...args) => {
    const steps = await originalRead(...args);
    await jobs.completeJob(conversationId, undefined, job.createdAt);
    jest.spyOn(Date, 'now').mockReturnValue(job.createdAt + 100);
    const replacement = await tenantStorage.run(
      { tenantId: owner.tenantId, userId: owner.id },
      () => jobs.createJob(conversationId, owner.id, conversationId),
    );
    expect(replacement.createdAt).not.toBe(job.createdAt);
    return steps;
  });
  expect((await request(app).get(`/${conversationId}`)).status).toBe(404);
});

test('does not query generation storage for a malformed missing conversation ID', async () => {
  const { app, jobs } = await setup();
  const lookup = jest.spyOn(jobs, 'getResumeState');
  await request(app).get('/not-a-uuid').expect(404);
  expect(lookup).not.toHaveBeenCalled();
});

test('does not turn a storage outage into a missing-conversation redirect or leak diagnostics', async () => {
  const { app, store } = await setup();
  jest.spyOn(store, 'getJob').mockRejectedValueOnce(new Error('secret-token provider payload'));
  const result = await request(app).get(`/${conversationId}`).expect(500);
  expect(result.body).toEqual({ error: 'conversation_load_failed' });
});

test('does not attempt recovery after a database lookup failure', async () => {
  const { app, jobs, getConvo } = await setup();
  getConvo.mockRejectedValueOnce(new Error('secret-token query payload'));
  const lookup = jest.spyOn(jobs, 'getResumeState');
  const result = await request(app).get(`/${conversationId}`).expect(500);
  expect(result.body).toEqual({ error: 'conversation_load_failed' });
  expect(lookup).not.toHaveBeenCalled();
});

test('requires authentication before any data lookup', async () => {
  const { app, getConvo } = await setup({ user: null });
  await request(app).get(`/${conversationId}`).expect(401);
  expect(getConvo).not.toHaveBeenCalled();
});

describe('?missing=empty, for a caller asking about a chat that may not be written yet', () => {
  test('answers a chat with nothing to show 204 instead of 404, with an empty body', async () => {
    const { app } = await setup({ prompt: false });
    await request(app).get(`/${conversationId}`).expect(404);
    const result = await request(app).get(`/${conversationId}?missing=empty`).expect(204);
    expect(result.text).toBe('');
  });

  test('answers an owned child thread the same 204 as a missing chat', async () => {
    const { app } = await setup({
      prompt: false,
      stored: { conversationId, subagentThread: { parentConversationId: 'parent' } as never },
    });
    const result = await request(app).get(`/${conversationId}?missing=empty`);
    expect(result.status).toBe(204);
  });

  test('answers a non-uuid id with nothing stored 204', async () => {
    const { app } = await setup({ prompt: false });
    const result = await request(app).get('/not-a-uuid?missing=empty');
    expect(result.status).toBe(204);
  });

  test('still recovers a first-turn OAuth job as its read-only view', async () => {
    const { app } = await setup();
    const result = await request(app).get(`/${conversationId}?missing=empty`).expect(200);
    expect(result.body).toMatchObject({
      conversationId,
      title: 'New Chat',
      agent_id: 'agent-clock',
    });
  });

  test('returns a stored chat unchanged', async () => {
    const { app } = await setup({ prompt: false, stored: { conversationId } });
    const result = await request(app).get(`/${conversationId}?missing=empty`).expect(200);
    expect(result.body).toEqual({ conversationId });
  });

  test('keeps 404 for any other value of missing', async () => {
    const { app } = await setup({ prompt: false });
    const result = await request(app).get(`/${conversationId}?missing=yes`);
    expect(result.status).toBe(404);
  });
});
