import express from 'express';
import request from 'supertest';
import { channelConfigSchema } from 'librechat-data-provider';
import type {
  AgentChannelRecord,
  ChannelRunRecord,
  ChannelRunStorage,
} from '@librechat/data-schemas';
import type { Response } from '~/agents/responses/types';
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
  slack: { teamId: 'T1', appId: 'A1', botUserId: 'BOT1' },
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
  function setup(stored: ChannelRunRecord | null, publicBaseUrl?: string) {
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
        Promise.resolve(handler(req, res, channel, config)).catch(next);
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
    [
      'incomplete/content_filter',
      { status: 'incomplete' as const, incomplete_details: { reason: 'content_filter' as const } },
      undefined,
    ],
  ])('classifies %s failure retryability', async (_label, response, expected) => {
    const result = await projectWith(response);
    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.retryable).toBe(expected);
  });
});
