import express from 'express';
import request from 'supertest';
import { ChannelRunConflict } from '@librechat/data-schemas';
import { channelConfigSchema } from 'librechat-data-provider';
import { buildChannelResponseInput } from '@librechat/data-schemas';
import type {
  AgentChannelRecord,
  ChannelRunRecord,
  ChannelRunStorage,
} from '@librechat/data-schemas';
import type { ChannelThreadContext } from 'librechat-data-provider';
import type { SlackProfileReader } from './slackProfile';
import type { Response } from '~/agents/responses/types';
import { createChannelResponseCredentials } from './credentials';
import { createChannelResponseProjection } from './responses';
import { createChannelRunHandlers } from './runs';

const channel: AgentChannelRecord = {
  channelId: 'channel-1',
  tenantId: 'tenant-1',
  agentId: 'agent-1',
  createdBy: 'user-1',
  type: 'slack',
  status: 'active',
  credentialMode: 'per_user',
  revision: 'rev-1',
  slack: { teamId: 'T1', appId: 'A1', botUserId: 'BOT1', appIdVerified: true },
};

const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U1' };

const principal = {
  userId: 'user-1',
  channelRevision: 'rev-1',
  linkId: 'link-1',
  linkRevision: 'link-rev-1',
};

function failedRun(overrides: Partial<ChannelRunRecord> = {}): ChannelRunRecord {
  return {
    tenantId: 'tenant-1',
    channelId: 'channel-1',
    agentId: 'agent-1',
    runId: 'run-failed-1',
    laneId: 'lane-1',
    state: 'failed',
    sequence: 1,
    receivedAt: 1000,
    payloadHash: 'hash-1',
    principal,
    admission: {
      eventId: 'event-1',
      externalChannelId: 'C1',
      externalThreadKey: 'C1:1.001',
      externalMessageKey: 'C1:1.001',
      actor,
      input: 'Summarize Q4 results',
    },
    cancellationRequested: false,
    receipts: [],
    leaseEpoch: 1,
    leaseExpiresAt: 0,
    execution: {
      protocol: 'responses',
      responseId: 'resp_1',
      requestId: 'run-failed-1',
      conversationId: 'conv-123',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    },
    snapshot: {
      status: 'failed',
      retryable: true,
      responseId: 'resp_1',
      text: '',
      elapsedMs: 500,
    },
    ...overrides,
  };
}

describe('channel config telemetryFooter default', () => {
  it('defaults telemetryFooter to false and accepts opt-in true', () => {
    expect(channelConfigSchema.parse({}).telemetryFooter).toBe(false);
    expect(channelConfigSchema.parse({ telemetryFooter: true }).telemetryFooter).toBe(true);
  });
});

describe('channel run retry and conversationUrl', () => {
  function setup(
    stored: ChannelRunRecord | null,
    publicBaseUrl?: string,
    threadContext?: ChannelThreadContext,
  ) {
    const admit = jest.fn(async (input) => ({
      run: { ...failedRun(), runId: 'run-retried-2', admission: input.admission, state: 'queued' },
      duplicate: false,
    }));
    const claim = jest.fn(async () =>
      stored
        ? { ...stored, leaseOwner: 'worker-1', leaseEpoch: 2, leaseExpiresAt: Date.now() + 60_000 }
        : null,
    );
    const storage = {
      read: jest.fn(async () => stored),
      admit,
      claim,
    } as unknown as ChannelRunStorage;
    const config = channelConfigSchema.parse({ enabled: true });
    const handlers = createChannelRunHandlers({
      storage,
      guard: (handler) => (req, res, next) => {
        Promise.resolve(handler(req, res, { ...channel, threadContext }, config)).catch(next);
      },
      resolvePrincipal: async (_ch, reqActor) =>
        reqActor.externalUserId === actor.externalUserId ? principal : null,
      advance: jest.fn(),
      retireForAuthorityLoss: jest.fn(),
      publicBaseUrl,
      now: () => 5000,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs/claim', handlers.claim);
    app.post('/runs/:runId/retry', handlers.retry);
    return { app, admit };
  }

  it('exposes conversationUrl on presentRun when publicBaseUrl and responseId are present', async () => {
    const { app } = setup(failedRun({ state: 'delivering' }), 'https://chat.example.com');
    const response = await request(app).post('/runs/claim').send({ owner: 'worker-1' }).expect(200);
    expect(response.body.run.conversationUrl).toBe('https://chat.example.com/c/conv-123');
    const withoutBase = setup(failedRun({ state: 'delivering' }));
    const resNoBase = await request(withoutBase.app)
      .post('/runs/claim')
      .send({ owner: 'worker-1' })
      .expect(200);
    expect(resNoBase.body.run.conversationUrl).toBeUndefined();
  });

  it.each([
    ['everyone', 'slack-shortcut-summarize:1', 'slack-shortcut-summarize:retry:run-failed-1'],
    ['own', 'slack-shortcut-summarize:own:1', 'slack-shortcut-summarize:own:retry:run-failed-1'],
    ['own', 'slack-shortcut-summarize:1', null],
    ['off', 'slack-shortcut-summarize:own:1', null],
    ['off', 'Ev-mention', 'retry:run-failed-1'],
  ] as const)('with %s, tries %s again as %s', async (threadContext, eventId, retried) => {
    const run = failedRun();
    const { app, admit } = setup(
      { ...run, admission: { ...run.admission, eventId } },
      undefined,
      threadContext,
    );
    await request(app)
      .post('/runs/run-failed-1/retry')
      .send({ actor, revision: 'rev-1', externalChannelId: 'C1' })
      .expect(retried ? 201 : 409);
    expect(admit.mock.calls.map(([input]) => input.admission.eventId)).toEqual(
      retried ? [retried] : [],
    );
  });

  it('re-admits a transiently failed run once per failed runId and rejects non-retryable or foreign requests', async () => {
    const { app, admit } = setup(failedRun(), 'https://chat.example.com');
    const first = await request(app)
      .post('/runs/run-failed-1/retry')
      .send({ actor, revision: 'rev-1', externalChannelId: 'C1' })
      .expect(201);
    expect(first.body).toEqual({ runId: 'run-retried-2', duplicate: false });
    expect(admit).toHaveBeenCalledWith(
      expect.objectContaining({
        admission: expect.objectContaining({
          eventId: 'retry:run-failed-1',
          input: 'Summarize Q4 results',
        }),
      }),
      5000,
    );
    admit.mockResolvedValueOnce({
      run: { ...failedRun(), runId: 'run-retried-2', state: 'queued' },
      duplicate: true,
    });
    await request(app)
      .post('/runs/run-failed-1/retry')
      .send({ actor, revision: 'rev-1', externalChannelId: 'C1' })
      .expect(200, { runId: 'run-retried-2', duplicate: true });
    await request(app)
      .post('/runs/run-failed-1/retry')
      .send({
        actor: { ...actor, externalUserId: 'U_OTHER' },
        revision: 'rev-1',
        externalChannelId: 'C1',
      })
      .expect(403);
    const permanent = setup(
      failedRun({ snapshot: { status: 'failed', text: '', elapsedMs: 100, responseId: 'resp_1' } }),
    );
    await request(permanent.app)
      .post('/runs/run-failed-1/retry')
      .send({ actor, revision: 'rev-1', externalChannelId: 'C1' })
      .expect(409, { error: 'run_not_retryable' });
    expect(permanent.admit).not.toHaveBeenCalled();
  });
});

describe('response projection transient failure classification', () => {
  function projectWith(response: Partial<Response>) {
    const baseRun = failedRun({ state: 'executing', snapshot: undefined });
    const stored = {
      responseId: 'resp_1',
      agentId: 'agent-1',
      requestKey: 'channel:run-failed-1',
      conversationId: 'conv-123',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    };
    const project = createChannelResponseProjection({
      storage: { read: async () => stored as never },
      readResponse: async () => ({
        ok: true,
        response: {
          id: 'resp_1',
          object: 'response',
          created_at: 1,
          completed_at: 2,
          model: 'agent-1',
          background: true,
          store: true,
          status: 'failed',
          output: [],
          error: null,
          incomplete_details: null,
          ...response,
        } as Response,
      }),
      cancelResponse: jest.fn(),
      now: () => 5000,
    });
    return project(baseRun);
  }

  it.each([
    [
      'server_error',
      { status: 'failed' as const, error: { type: 'server_error' as const, message: 'err' } },
      true,
    ],
    [
      'too_many_requests',
      { status: 'failed' as const, error: { type: 'too_many_requests' as const, message: 'err' } },
      true,
    ],
    [
      'model_error',
      { status: 'failed' as const, error: { type: 'model_error' as const, message: 'err' } },
      true,
    ],
    [
      'incomplete/other',
      { status: 'incomplete' as const, incomplete_details: { reason: 'other' as const } },
      true,
    ],
    [
      'insufficient_quota',
      { status: 'failed' as const, error: { type: 'insufficient_quota' as const, message: 'err' } },
      undefined,
    ],
    [
      'invalid_request',
      { status: 'failed' as const, error: { type: 'invalid_request' as const, message: 'err' } },
      undefined,
    ],
  ])('classifies %s failure retryability', async (_label, response, expected) => {
    const result = await projectWith(response);
    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.retryable).toBe(expected);
  });

  it('delivers an answer that a limit ended, and offers no retry', async () => {
    const { snapshot } = await projectWith({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
    });
    expect(snapshot).toMatchObject({ status: 'completed', incomplete: 'content_filter' });
    expect(snapshot.retryable).toBeUndefined();
  });
});

describe('channel run prepareResponse context and assistant metadata cue', () => {
  const fence = { runId: 'run-ctx-1', owner: 'worker-1', epoch: 1 };

  function setupPrepare(options: {
    run: ChannelRunRecord;
    viewedChannelId?: string;
    viewedTeamId?: string;
    viewedUserId?: string;
    hasAssistantRecord?: boolean;
    lastViewedChannelId?: string;
    threadContext?: AgentChannelRecord['threadContext'];
    readSlackProfile?: SlackProfileReader;
    replace?: (asker: unknown, text: string) => Promise<string>;
  }) {
    const { threadContext, replace } = options;
    let current = structuredClone(options.run);
    const prepareExecution = jest.fn(async (_tenantId, _fence, _now, context) => {
      if (!current.execution) {
        let pinnedViewed: string | null | undefined;
        if (context?.viewedChannelId === null) {
          if (options.lastViewedChannelId) pinnedViewed = null;
        } else if (
          context?.viewedChannelId &&
          context.viewedChannelId !== current.admission.externalChannelId &&
          context.viewedChannelId !== options.lastViewedChannelId
        ) {
          pinnedViewed = context.viewedChannelId;
        }
        current = {
          ...current,
          state: 'executing',
          execution: {
            requestId: current.runId,
            conversationId: 'conv-ctx-1',
            parentMessageId: '00000000-0000-0000-0000-000000000000',
            ...(context?.threadContext ? { threadContext: context.threadContext } : {}),
            ...(pinnedViewed !== undefined ? { viewedChannelId: pinnedViewed } : {}),
            ...(context?.timezone ? { timezone: context.timezone } : {}),
            ...(context?.visuals ? { visuals: true as const } : {}),
          },
        };
      }
      return current;
    });
    const assistantRead = jest.fn(async () =>
      options.viewedChannelId || options.hasAssistantRecord
        ? {
            tenantId: 'tenant-1',
            channelId: 'channel-1',
            teamId: 'T1',
            externalUserId: actor.externalUserId,
            externalThreadKey: current.admission.externalThreadKey,
            userId: options.viewedUserId ?? principal.userId,
            ...(options.viewedChannelId ? { viewedChannelId: options.viewedChannelId } : {}),
            viewedTeamId: options.viewedTeamId ?? 'T1',
            updatedAtMs: 1000,
            expiresAt: new Date(999_999),
          }
        : null,
    );
    const finishUnstartedResponse = jest.fn(
      async (_tenantId, _fence, _now, failureCode): Promise<ChannelRunRecord> => ({
        ...current,
        state: 'delivering',
        snapshot: { status: 'failed', text: '', elapsedMs: 0, failureCode },
      }),
    );
    const storage = {
      read: jest.fn(async () => current),
      prepareExecution,
      finishUnstartedResponse,
    } as unknown as ChannelRunStorage;
    const config = channelConfigSchema.parse({ enabled: true });
    const handlers = createChannelRunHandlers({
      storage,
      ...(replace && { text: { replace } }),
      guard: (handler) => (req, res, next) => {
        Promise.resolve(handler(req, res, { ...channel, threadContext }, config)).catch(next);
      },
      resolvePrincipal: async (_ch, reqActor) =>
        reqActor.externalUserId === actor.externalUserId ? principal : null,
      responseCredential: async () => 'sk-bound-test-key',
      assistantContext: { upsert: jest.fn(), read: assistantRead },
      readSlackProfile: options.readSlackProfile,
      advance: jest.fn(),
      retireForAuthorityLoss: jest.fn(),
      now: () => 5000,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs/:runId/response/prepare', handlers.prepareResponse);
    return { app, prepareExecution, assistantRead, finishUnstartedResponse };
  }

  it('sends the time zone of the asking person, and the same one again on a retry', async () => {
    const run = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
    });
    const readSlackProfile = jest.fn(async () => ({ timezone: 'Asia/Tokyo' }));
    const { app } = setupPrepare({ run, readSlackProfile });
    const prepare = async () => {
      const { body } = await request(app)
        .post('/runs/run-ctx-1/response/prepare')
        .send({ fence })
        .expect(200);
      return body.request;
    };

    const first = await prepare();
    expect(first.timezone).toBe('Asia/Tokyo');
    readSlackProfile.mockResolvedValue({ timezone: 'Europe/Berlin' });
    expect(await prepare()).toEqual(first);
    expect(readSlackProfile.mock.calls).toEqual([
      [expect.objectContaining({ channelId: channel.channelId }), actor.externalUserId],
    ]);
  });

  it.each([
    ['a private chat', 'D1', {}],
    ['a channel', 'C1', { memory: 'none' }],
    ['a group chat', 'G1', { memory: 'none' }],
  ])('keeps memories out of an answer in %s that others read', async (_name, id, expected) => {
    const queued = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
    });
    const run = { ...queued, admission: { ...queued.admission, externalChannelId: id } };
    const { app } = setupPrepare({ run });
    const { body } = await request(app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    const { memory } = body.request;
    expect(memory === undefined ? {} : { memory }).toEqual(expected);
  });

  it.each([
    ['draws them', '?draws=visuals', '', { visuals: true }],
    ['does not say so', '', '?draws=visuals', {}],
  ])('offers visuals only when the gateway that asked first %s', async (_n, first, then, sent) => {
    const { app } = setupPrepare({
      run: failedRun({
        runId: 'run-ctx-1',
        state: 'queued',
        execution: undefined,
        snapshot: undefined,
      }),
    });
    for (const query of [first, then]) {
      const { body } = await request(app)
        .post(`/runs/run-ctx-1/response/prepare${query}`)
        .send({ fence })
        .expect(200);
      const { visuals } = body.request;
      expect(visuals === undefined ? {} : { visuals }).toEqual(sent);
    }
  });

  it('starts a run without a time zone when Slack gives none', async () => {
    const run = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
    });
    const { app } = setupPrepare({
      run,
      readSlackProfile: async () => ({ missing: 'missing_scope' }),
    });
    const { body } = await request(app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(body.request).not.toHaveProperty('timezone');
  });

  it('replaces private details in a thread once, before it is pinned', async () => {
    const run = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
    });
    const replace = jest.fn(async (_asker: unknown, text: string) => text.replace('Bob', '[X]'));
    const { app, prepareExecution } = setupPrepare({ run, replace });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { body } = await request(app)
        .post('/runs/run-ctx-1/response/prepare')
        .send({ fence, threadContext: 'From Bob' })
        .expect(200);
      expect(body.request.input).toBe('From [X]\n\nSummarize Q4 results');
    }
    expect(prepareExecution.mock.calls[0][3]).toEqual({ threadContext: 'From [X]' });
    expect(replace.mock.calls).toEqual([
      [expect.objectContaining({ principal: run.principal }), 'From Bob'],
    ]);
  });

  it.each(['its message', 'its thread'])(
    'ends a run without a key where %s could not be protected',
    async (part) => {
      const run = failedRun({
        runId: 'run-ctx-1',
        state: 'queued',
        execution: undefined,
        snapshot: undefined,
      });
      const lacks = part === 'its message' ? { withheld: true as const } : {};
      const { app, finishUnstartedResponse } = setupPrepare({
        run: { ...run, admission: { ...run.admission, ...lacks } },
        replace: async () => (part === 'its thread' ? '[withheld]' : 'From Bob'),
      });
      const { body } = await request(app)
        .post('/runs/run-ctx-1/response/prepare')
        .send({ fence, threadContext: 'From Bob' })
        .expect(200);
      expect(body.settled.snapshot.failureCode).toBe('content_blocked');
      expect(body).not.toHaveProperty('apiKey');
      expect(finishUnstartedResponse).toHaveBeenCalledTimes(1);
    },
  );

  it('pins hydrated threadContext once for deterministic retries and rejects oversized context', async () => {
    const queued = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
    });
    const { app, assistantRead } = setupPrepare({ run: queued });
    const context = '<slack_thread_context>\n[Alice]: Ship Friday?\n</slack_thread_context>';

    const first = await request(app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence, threadContext: context })
      .expect(200);
    expect(first.body.request.input).toBe(`${context}\n\nSummarize Q4 results`);
    expect(assistantRead).not.toHaveBeenCalled();

    // Retry with a different context keeps the already-pinned context so Responses idempotency matches.
    const retry = await request(app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({
        fence,
        threadContext: '<slack_thread_context>\n[Bob]: Late\n</slack_thread_context>',
      })
      .expect(200);
    expect(retry.body.request.input).toBe(first.body.request.input);

    await request(app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence, threadContext: 'x'.repeat(20_000) })
      .expect(400);
  });

  it.each([
    ['everyone', undefined, true],
    ['own', true, true],
    ['own', undefined, false],
    ['off', true, false],
  ] as const)(
    'with %s and a gateway that states %s, thread text reaches the run: %s',
    async (threadContext, ownThreadText, kept) => {
      const run = failedRun({
        runId: 'run-ctx-1',
        state: 'queued',
        execution: undefined,
        snapshot: undefined,
      });
      const { app } = setupPrepare({ run, threadContext });
      const { body } = await request(app)
        .post('/runs/run-ctx-1/response/prepare')
        .send({ fence, threadContext: 'From the thread', ownThreadText })
        .expect(200);
      expect(body.request.input).toBe(
        kept ? 'From the thread\n\nSummarize Q4 results' : 'Summarize Q4 results',
      );
    },
  );

  it('adds only a same-user non-content SlackAssistantContext metadata cue on DM threads', async () => {
    const dmRun = failedRun({
      runId: 'run-ctx-1',
      state: 'queued',
      execution: undefined,
      snapshot: undefined,
      admission: {
        eventId: 'event-dm-1',
        externalChannelId: 'D100',
        externalThreadKey: 'D100:1.001',
        externalMessageKey: 'D100:1.001',
        actor,
        input: 'Draft an update',
      },
    });
    const sameUser = setupPrepare({ run: dmRun, viewedChannelId: 'C777' });
    const ok = await request(sameUser.app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(ok.body.request.input).toContain('Slack channel C777');
    expect(ok.body.request.input).toContain('Channel messages are not attached automatically.');
    expect(ok.body.request.input.endsWith('\n\nDraft an update')).toBe(true);

    // Foreign user record or foreign team must never be attached.
    const foreignUser = setupPrepare({
      run: dmRun,
      viewedChannelId: 'C999',
      viewedUserId: 'other-user',
    });
    const deniedUser = await request(foreignUser.app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(deniedUser.body.request.input).toBe('Draft an update');

    const foreignTeam = setupPrepare({
      run: dmRun,
      viewedChannelId: 'C999',
      viewedTeamId: 'T_OTHER',
    });
    const deniedTeam = await request(foreignTeam.app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(deniedTeam.body.request.input).toBe('Draft an update');

    // Leaving a previously surfaced channel propagates an explicit cleared cue.
    const cleared = setupPrepare({
      run: dmRun,
      hasAssistantRecord: true,
      lastViewedChannelId: 'C777',
    });
    const clearedRes = await request(cleared.app)
      .post('/runs/run-ctx-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(clearedRes.body.request.input).toContain(
      'the user is no longer viewing a Slack channel beside this thread.',
    );
    expect(clearedRes.body.request.input.endsWith('\n\nDraft an update')).toBe(true);
    expect(cleared.prepareExecution).toHaveBeenCalledWith(
      'tenant-1',
      fence,
      5000,
      expect.objectContaining({ viewedChannelId: null }),
    );
  });

  it('authorizes Responses creation requests against the deterministically assembled pinned input', async () => {
    const pinnedRun = failedRun({
      runId: 'run-auth-1',
      state: 'executing',
      execution: {
        requestId: 'run-auth-1',
        conversationId: 'conv-auth-1',
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        protocol: 'responses',
        apiKeyId: 'key-1',
        encryptedApiKey: 'enc-key',
        threadContext: '<slack_thread_context>\n[Alice]: Deploy?\n</slack_thread_context>',
        viewedChannelId: 'C777',
        timezone: 'Asia/Tokyo',
      },
      snapshot: undefined,
    });
    const binding = { kind: 'channel_run' as const, id: `${channel.channelId}/${pinnedRun.runId}` };
    const credentials = createChannelResponseCredentials({
      encrypt: async (v) => v,
      decrypt: async (v) => v,
      storage: {
        read: jest.fn(async () => pinnedRun),
        attachResponseCredential: jest.fn(),
      },
      responses: { read: jest.fn() },
      getChannel: jest.fn(async () => channel),
      resolvePrincipal: async () => principal,
      createKey: jest.fn(),
      getKey: jest.fn(async () => ({
        id: 'key-1',
        name: 'Channel response run',
        binding,
        expiresAt: new Date(9_999_999_999_999),
      })) as never,
      deleteKey: jest.fn(),
      lifetimeMs: async () => 60_000,
      now: () => 5000,
    });
    const check = (
      input: unknown,
      timezone: string | undefined = 'Asia/Tokyo',
      memory: string | undefined = 'none',
      visuals?: boolean,
    ) =>
      credentials.authorizeRequest({
        keyId: 'key-1',
        binding,
        user: { _id: principal.userId, tenantId: 'tenant-1' } as never,
        request: {
          method: 'POST',
          originalUrl: '/api/agents/v1/responses',
          headers: { 'idempotency-key': `channel:${pinnedRun.runId}` },
          body: {
            model: pinnedRun.agentId,
            input,
            background: true,
            store: true,
            stream: false,
            timezone,
            ...(memory && { memory }),
            ...(visuals && { visuals }),
          },
        } as never,
      });

    expect(await check(buildChannelResponseInput(pinnedRun))).toBe(true);
    expect(await check(buildChannelResponseInput(pinnedRun), 'Europe/Berlin')).toBe(false);
    /** The gateway may not leave out that others read the answer. */
    expect(await check(buildChannelResponseInput(pinnedRun), undefined, '')).toBe(false);
    /** Nor ask for visuals that the run did not get. */
    expect(await check(buildChannelResponseInput(pinnedRun), undefined, undefined, true)).toBe(
      false,
    );
    expect(await check(pinnedRun.admission.input)).toBe(false);
    expect(await check('tampered input')).toBe(false);

    // Structured input arrays with owned image/document file_ids are strictly matched.
    const mediaRun = failedRun({
      ...pinnedRun,
      runId: 'run-auth-media',
      execution: {
        ...pinnedRun.execution!,
        requestId: 'run-auth-media',
      },
      inboundFiles: {
        ingested: [
          {
            externalFileId: 'F01',
            filename: 'chart.png',
            mediaType: 'image/png',
            bytes: 67,
            kind: 'image',
            fileId: 'lc-img-1',
          },
          {
            externalFileId: 'F02',
            filename: 'spec.pdf',
            mediaType: 'application/pdf',
            bytes: 120,
            kind: 'document',
            fileId: 'lc-pdf-2',
          },
        ],
        skipped: [],
      },
    });
    const mediaBinding = {
      kind: 'channel_run' as const,
      id: `${channel.channelId}/${mediaRun.runId}`,
    };
    const mediaCreds = createChannelResponseCredentials({
      encrypt: async (v) => v,
      decrypt: async (v) => v,
      storage: {
        read: jest.fn(async () => mediaRun),
        attachResponseCredential: jest.fn(),
      },
      responses: { read: jest.fn() },
      getChannel: jest.fn(async () => channel),
      resolvePrincipal: async () => principal,
      createKey: jest.fn(),
      getKey: jest.fn(async () => ({
        id: 'key-1',
        name: 'Channel response run',
        binding: mediaBinding,
        expiresAt: new Date(9_999_999_999_999),
      })) as never,
      deleteKey: jest.fn(),
      lifetimeMs: async () => 60_000,
      now: () => 5000,
    });
    const checkMedia = (input: unknown) =>
      mediaCreds.authorizeRequest({
        keyId: 'key-1',
        binding: mediaBinding,
        user: { _id: principal.userId, tenantId: 'tenant-1' } as never,
        request: {
          method: 'POST',
          originalUrl: '/api/agents/v1/responses',
          headers: { 'idempotency-key': `channel:${mediaRun.runId}` },
          body: {
            model: mediaRun.agentId,
            input,
            background: true,
            store: true,
            stream: false,
            timezone: 'Asia/Tokyo',
            memory: 'none',
          },
        } as never,
      });

    expect(await checkMedia(buildChannelResponseInput(mediaRun))).toBe(true);
    expect(await checkMedia(mediaRun.admission.input)).toBe(false);
    expect(
      await checkMedia([
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: 'https://evil.example/a.png' }],
        },
      ]),
    ).toBe(false);
  });
});

describe('inbound Slack file routes and prepareResponse assembly', () => {
  const fileRef = {
    externalFileId: 'F01',
    filename: 'chart.png',
    mediaType: 'image/png',
    bytes: 67,
    downloadUrl: 'https://files.slack.com/files-pri/T1-F01/chart.png',
  };

  function setupInbound(options?: {
    cancellationRequested?: boolean;
    run?: ChannelRunRecord;
    ingestResult?:
      | {
          status: 'ingested';
          file: {
            externalFileId: string;
            filename: string;
            mediaType: string;
            bytes: number;
            kind: 'image' | 'document' | 'text';
            fileId?: string;
            inlineText?: string;
          };
          limits?: { maxFiles?: number; maxTotalBytes?: number };
          cleanup?: () => Promise<void>;
        }
      | {
          status: 'skipped';
          skipped: {
            externalFileId: string;
            filename: string;
            reason:
              | 'missing_scope'
              | 'too_large'
              | 'total_limit'
              | 'unsupported_type'
              | 'vision_disabled'
              | 'files_disabled'
              | 'document_unsupported'
              | 'invalid_content'
              | 'download_failed';
          };
        };
  }) {
    let current: ChannelRunRecord =
      options?.run ??
      failedRun({
        runId: 'run-file-1',
        cancellationRequested: options?.cancellationRequested ?? false,
        state: 'queued',
        execution: undefined,
        snapshot: undefined,
        leaseOwner: 'worker-1',
        leaseEpoch: 2,
        leaseExpiresAt: 1_700_000_060_000,
        admission: {
          eventId: 'ev-file-1',
          externalChannelId: 'C100',
          externalThreadKey: 'C100:1.001',
          externalMessageKey: 'C100:1.001',
          actor,
          input: '',
          files: [fileRef],
        },
      });
    const ingest = jest.fn(
      async () =>
        options?.ingestResult ?? {
          status: 'ingested' as const,
          file: {
            externalFileId: 'F01',
            filename: 'chart.png',
            mediaType: 'image/png',
            bytes: 4,
            kind: 'image' as const,
            fileId: 'lc-file-1',
          },
        },
    );
    const storage = {
      admit: jest.fn(async ({ admission }: { admission: ChannelRunRecord['admission'] }) => {
        current = { ...current, admission };
        return { run: current, duplicate: false };
      }),
      read: jest.fn(async () => current),
      recordInboundFile: jest.fn(
        async (
          _tenantId: string,
          _fence: unknown,
          entry:
            | {
                kind: 'ingested';
                file: NonNullable<ChannelRunRecord['inboundFiles']>['ingested'][number];
              }
            | {
                kind: 'skipped';
                skipped: NonNullable<ChannelRunRecord['inboundFiles']>['skipped'][number];
              },
        ) => {
          const prev = current.inboundFiles ?? { ingested: [], skipped: [] };
          current = {
            ...current,
            inboundFiles:
              entry.kind === 'ingested'
                ? { ingested: [...prev.ingested, entry.file], skipped: prev.skipped }
                : { ingested: prev.ingested, skipped: [...prev.skipped, entry.skipped] },
          };
          return current;
        },
      ),
      prepareExecution: jest.fn(async () => {
        current = {
          ...current,
          state: 'executing',
          execution: {
            requestId: current.runId,
            conversationId: 'convo-file',
            parentMessageId: '00000000-0000-0000-0000-000000000000',
          },
        };
        return current;
      }),
      finishUnstartedResponse: async () => ({
        ...current,
        state: 'delivering',
        snapshot: { status: 'cancelled', text: '', elapsedMs: 10 },
      }),
      finishUnreadableInboundFiles: jest.fn(
        async (_tenantId: string, _fence: unknown, failureCode: string) => {
          current = {
            ...current,
            state: 'delivering',
            snapshot: {
              status: 'failed',
              failureCode: failureCode as NonNullable<ChannelRunRecord['snapshot']>['failureCode'],
              text: '',
              elapsedMs: 10,
            },
          };
          return current;
        },
      ),
    } as unknown as ChannelRunStorage;
    const config = channelConfigSchema.parse({ enabled: true });
    const handlers = createChannelRunHandlers({
      storage,
      guard: (handler) => (req, res, next) => {
        Promise.resolve(handler(req, res, channel, config)).catch(next);
      },
      resolvePrincipal: async () => principal,
      advance: async () => {
        throw new Error('unused');
      },
      retireForAuthorityLoss: async () => 'stopped',
      responseCredential: async () => 'sk-bound-file',
      inboundFiles: { ingest },
      now: () => 1_700_000_005_000,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs', handlers.admit);
    app.post('/runs/:runId/files', handlers.uploadInboundFile);
    app.post('/runs/:runId/files/skip', handlers.skipInboundFile);
    app.post('/runs/:runId/response/prepare', handlers.prepareResponse);
    return { app, ingest, storage };
  }

  it('admits file-only messages with Slack file URLs and rejects non-Slack download hosts', async () => {
    const { app } = setupInbound();
    const admitted = await request(app)
      .post('/runs')
      .send({
        eventId: 'ev-file-1',
        externalChannelId: 'C100',
        externalThreadKey: 'C100:1.001',
        externalMessageKey: 'C100:1.001',
        actor,
        input: '',
        files: [fileRef],
      });
    expect(admitted.status).toBe(201);

    const rejected = await request(app)
      .post('/runs')
      .send({
        eventId: 'ev-bad-url',
        externalChannelId: 'C100',
        externalThreadKey: 'C100:1.002',
        externalMessageKey: 'C100:1.002',
        actor,
        input: '',
        files: [{ ...fileRef, downloadUrl: 'https://evil.example/secret' }],
      });
    expect(rejected.status).toBe(400);
  });

  it('uploads raw binary files under a valid fence, stays idempotent on retry, and builds structured response input', async () => {
    const { app, ingest } = setupInbound();
    const fenceHeaders = {
      'Content-Type': 'application/octet-stream',
      'X-Channel-Fence-Owner': 'worker-1',
      'X-Channel-Fence-Epoch': '2',
      'X-Channel-External-File-Id': 'F01',
    };

    await request(app).post('/runs/run-file-1/files').send({ bad: true }).expect(415);
    await request(app)
      .post('/runs/run-file-1/files')
      .set({ ...fenceHeaders, 'X-Channel-Fence-Epoch': '99' })
      .send(Buffer.from('data'))
      .expect(409);

    const uploaded = await request(app)
      .post('/runs/run-file-1/files')
      .set(fenceHeaders)
      .send(Buffer.from('data'))
      .expect(200);
    expect(uploaded.body.status).toBe('ingested');
    expect(uploaded.body.file).toMatchObject({ externalFileId: 'F01', fileId: 'lc-file-1' });
    expect(ingest).toHaveBeenCalledTimes(1);

    // Retry for the same externalFileId returns the persisted outcome without re-ingesting.
    const duplicate = await request(app)
      .post('/runs/run-file-1/files')
      .set(fenceHeaders)
      .send(Buffer.from('data'))
      .expect(200);
    expect(duplicate.body.file.fileId).toBe('lc-file-1');
    expect(ingest).toHaveBeenCalledTimes(1);

    const prepared = await request(app)
      .post('/runs/run-file-1/response/prepare')
      .send({ fence: { runId: 'run-file-1', owner: 'worker-1', epoch: 2 } })
      .expect(200);
    expect(prepared.body.request.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Please inspect the attached file(s).' },
          { type: 'input_image', file_id: 'lc-file-1' },
        ],
      },
    ]);
  });

  it('settles a cancelled file-only run as cancelled even when no file was readable', async () => {
    const { app } = setupInbound({ cancellationRequested: true });
    const settled = await request(app)
      .post('/runs/run-file-1/response/prepare')
      .send({ fence: { runId: 'run-file-1', owner: 'worker-1', epoch: 2 } })
      .expect(200);
    expect(settled.body.settled).toMatchObject({
      state: 'delivering',
      snapshot: { status: 'cancelled' },
    });
  });

  it('omits inlineText from channelRunView and settles unreadable file-only runs cleanly', async () => {
    const inlineSetup = setupInbound({
      ingestResult: {
        status: 'ingested',
        file: {
          externalFileId: 'F01',
          filename: 'notes.csv',
          mediaType: 'text/csv',
          bytes: 12,
          kind: 'text',
          inlineText: '<slack_file name="notes.csv" type="text/csv">\na,b\n1,2\n</slack_file>',
        },
      },
    });
    const uploaded = await request(inlineSetup.app)
      .post('/runs/run-file-1/files')
      .set({
        'Content-Type': 'application/octet-stream',
        'X-Channel-Fence-Owner': 'worker-1',
        'X-Channel-Fence-Epoch': '2',
        'X-Channel-External-File-Id': 'F01',
      })
      .send(Buffer.from('a,b\n1,2\n'))
      .expect(200);
    expect(uploaded.body.file.inlineText).toBeUndefined();
    expect(JSON.stringify(uploaded.body.run.inboundFiles)).not.toContain('inlineText');

    const skipSetup = setupInbound();
    const fence = { runId: 'run-file-1', owner: 'worker-1', epoch: 2 };
    await request(skipSetup.app)
      .post('/runs/run-file-1/files/skip')
      .send({ fence, externalFileId: 'F01', reason: 'missing_scope' })
      .expect(200);
    const settled = await request(skipSetup.app)
      .post('/runs/run-file-1/response/prepare')
      .send({ fence })
      .expect(200);
    expect(settled.body.settled).toMatchObject({
      state: 'delivering',
      snapshot: {
        status: 'failed',
        failureCode: 'inbound_files_missing_scope',
      },
    });
  });

  it('cleans up an ingested file when the fenced record write loses to a stale fence', async () => {
    const cleanup = jest.fn(async () => undefined);
    const setupLost = setupInbound();
    setupLost.ingest.mockResolvedValue({
      status: 'ingested',
      file: {
        externalFileId: 'F01',
        filename: 'chart.png',
        mediaType: 'image/png',
        bytes: 4,
        kind: 'image',
        fileId: 'lc-lost-1',
      },
      limits: { maxFiles: 1, maxTotalBytes: 1024 },
      cleanup,
    });
    (setupLost.storage.recordInboundFile as jest.Mock).mockRejectedValueOnce(
      new ChannelRunConflict('stale_fence'),
    );
    await request(setupLost.app)
      .post('/runs/run-file-1/files')
      .set({
        'Content-Type': 'application/octet-stream',
        'X-Channel-Fence-Owner': 'worker-1',
        'X-Channel-Fence-Epoch': '2',
        'X-Channel-External-File-Id': 'F01',
      })
      .send(Buffer.from('data'))
      .expect(409);
    expect(setupLost.storage.recordInboundFile).toHaveBeenCalledWith(
      'tenant-1',
      expect.anything(),
      expect.objectContaining({
        kind: 'ingested',
        limits: { maxFiles: 1, maxTotalBytes: 1024 },
      }),
      expect.any(Number),
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('preserves an uploaded file on ambiguous write errors unless re-read rules out persistence', async () => {
    const file = {
      externalFileId: 'F01',
      filename: 'chart.png',
      mediaType: 'image/png',
      bytes: 4,
      kind: 'image' as const,
      fileId: 'lc-ambiguous-1',
    };
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Channel-Fence-Owner': 'worker-1',
      'X-Channel-Fence-Epoch': '2',
      'X-Channel-External-File-Id': 'F01',
    };

    // Committed despite lost acknowledgement: re-read finds the file referenced, so keep it.
    const cleanupCommitted = jest.fn(async () => undefined);
    const setupCommitted = setupInbound();
    setupCommitted.ingest.mockResolvedValue({
      status: 'ingested',
      file,
      cleanup: cleanupCommitted,
    });
    (setupCommitted.storage.recordInboundFile as jest.Mock).mockRejectedValueOnce(
      new Error('write concern timeout'),
    );
    const initialRun = await setupCommitted.storage.read('tenant-1', 'channel-1', 'run-file-1');
    (setupCommitted.storage.read as jest.Mock)
      .mockResolvedValueOnce(initialRun)
      .mockResolvedValueOnce({
        ...initialRun!,
        inboundFiles: { ingested: [file], skipped: [] },
      });
    await request(setupCommitted.app)
      .post('/runs/run-file-1/files')
      .set(headers)
      .send(Buffer.from('data'))
      .expect(500);
    expect(cleanupCommitted).not.toHaveBeenCalled();

    // Uncommitted ambiguous write error: re-read rules out persistence, so clean up orphan.
    const cleanupUncommitted = jest.fn(async () => undefined);
    const setupUncommitted = setupInbound();
    setupUncommitted.ingest.mockResolvedValue({
      status: 'ingested',
      file,
      cleanup: cleanupUncommitted,
    });
    (setupUncommitted.storage.recordInboundFile as jest.Mock).mockRejectedValueOnce(
      new Error('connection reset'),
    );
    await request(setupUncommitted.app)
      .post('/runs/run-file-1/files')
      .set(headers)
      .send(Buffer.from('data'))
      .expect(500);
    expect(cleanupUncommitted).toHaveBeenCalledTimes(1);
  });
});

describe('Slack provenance on advance', () => {
  it.each([
    ['completed', 'Here you go', true],
    ['cancelled', 'Partial answer', true],
    ['cancelled', '', false],
  ] as const)('a %s first reply with text %p stamps the mark: %p', async (status, text, marked) => {
    const run = failedRun({ state: 'executing', snapshot: undefined, leaseOwner: 'worker-1' });
    const marks: string[] = [];
    const storage = {
      read: jest.fn(async () => run),
      prepareExecution: jest.fn(async () => run),
      saveSnapshot: jest.fn(async (_tenant, _fence, snapshot) => ({ ...run, snapshot })),
    } as unknown as ChannelRunStorage;
    const handlers = createChannelRunHandlers({
      storage,
      guard: (handler) => (req, res, next) => {
        Promise.resolve(
          handler(req, res, channel, channelConfigSchema.parse({ enabled: true })),
        ).catch(next);
      },
      resolvePrincipal: async () => principal,
      advance: async () => ({ snapshot: { status, text, elapsedMs: 5 } }),
      retireForAuthorityLoss: jest.fn(),
      stampProvenance: async (stamped) => {
        marks.push(stamped.runId);
      },
      now: () => 5000,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs/:runId/advance', handlers.advance);
    await request(app)
      .post(`/runs/${run.runId}/advance`)
      .send({ fence: { runId: run.runId, owner: 'worker-1', epoch: 1 } })
      .expect(200);
    expect(marks).toEqual(marked ? [run.runId] : []);
  });
});

describe('task cards on advance', () => {
  const card = { id: 'handoff', name: 'Writer', status: 'complete' as const };

  it.each([
    ['while the asking person keeps the link', true, 200],
    ['never after the link is gone while names are read', false, 403],
  ] as const)('shows the answer and its cards %s', async (_name, stays, expected) => {
    const run = failedRun({ state: 'executing', snapshot: undefined, leaseOwner: 'worker-1' });
    let linked = true;
    const handlers = createChannelRunHandlers({
      storage: {
        read: async () => run,
        prepareExecution: async () => run,
        saveSnapshot: async (...args: Parameters<ChannelRunStorage['saveSnapshot']>) => ({
          ...run,
          snapshot: args[2],
        }),
      } as unknown as ChannelRunStorage,
      guard: (handler) => (req, res, next) => {
        Promise.resolve(
          handler(req, res, channel, channelConfigSchema.parse({ enabled: true })),
        ).catch(next);
      },
      resolvePrincipal: async () => (linked ? principal : null),
      advance: async () => ({
        snapshot: { status: 'completed', text: 'Private answer', elapsedMs: 5 },
        tasks: async () => {
          linked = stays;
          return [card];
        },
      }),
      retireForAuthorityLoss: async () => 'stopped',
      stampProvenance: async () => undefined,
      now: () => 5000,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs/:runId/advance', handlers.advance);

    const { body } = await request(app)
      .post(`/runs/${run.runId}/advance`)
      .send({ fence: { runId: run.runId, owner: 'worker-1', epoch: 1 } })
      .expect(expected);

    if (stays) expect(body.tasks).toEqual([card]);
    else expect(body).toEqual({ error: 'channel_authority_changed' });
  });
});
