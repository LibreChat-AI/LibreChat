import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { FileSources, PermissionBits, channelConfigSchema } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createChannelRunStorage,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type {
  ChannelRunFence,
  ChannelRunPreview,
  ChannelDeliveryPlan,
  ChannelRunSummary,
} from 'librechat-data-provider';
import type {
  ChannelRunStorage,
  ChannelRunEnrollment,
  ChannelRunRecord,
  IUser,
} from '@librechat/data-schemas';
import {
  buildPendingBackgroundResponse,
  createBackgroundResponseService,
} from '~/agents/responses/background';
import {
  createBackgroundResponseQueue,
  createBackgroundResponseEnvelope,
} from '~/agents/responses/queue';
import { createChannelResponseProjection, createChannelResponseRetirement } from './responses';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createResponseRetirement } from '~/agents/responses/retirement';
import { createBackgroundResponsesHost } from '~/agents/responses/host';
import { createAgentTriggerService } from '~/agents/triggers/service';
import { createKeylessText } from '~/protection/private/keys.helper';
import { createAgentRunEnvelope } from '~/agents/envelope';
import { createChannelRunHandlers } from './runs';

let mongo: MongoMemoryReplSet;
let storage: ChannelRunStorage;
const tenantId = 'channel-run-test';
const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const fence = (run: ChannelRunRecord): ChannelRunFence => ({
  runId: run.runId,
  owner: run.leaseOwner!,
  epoch: run.leaseEpoch,
});
const enrollment = (eventId = 'Ev1', userId = 'owner'): ChannelRunEnrollment => ({
  tenantId,
  channelId: 'channel',
  agentId: 'agent',
  principal: { userId, channelRevision: 'v1' },
  admission: {
    eventId,
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1.001',
    externalMessageKey: `C1:${eventId}`,
    actor: { teamId: 'T1', appId: 'A1', externalUserId: userId },
    input: 'hello',
  },
});
const plan: ChannelDeliveryPlan = {
  revision: 'r1',
  rendererVersion: 'v1',
  parts: [
    { operationId: 'part-1', kind: 'message', required: true, text: 'first' },
    { operationId: 'part-2', kind: 'message', required: true, text: 'second' },
  ],
};

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  await Promise.all([mongoose.models.ChannelRun.init(), mongoose.models.ChannelLane.init()]);
  storage = createChannelRunStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.ChannelRun.deleteMany({});
    await mongoose.models.ChannelLane.deleteMany({});
    await mongoose.models.AgentChannel.deleteMany({});
    await mongoose.models.ChannelScope.deleteMany({});
    await mongoose.models.ResponseScope.deleteMany({});
    await mongoose.models.StoredResponse.deleteMany({});
    await createMethods(mongoose).createAgentChannel({
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      createdBy: 'channel-owner',
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      revision: 'v1',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
    });
  });
});

async function bindTestResponse(run: ChannelRunRecord, responseId = 'response-1', at = 102) {
  const current = (await storage.read(run.tenantId, run.channelId, run.runId))!;
  const execution = current.execution!;
  await mongoose.models.StoredResponse.create({
    tenantId: run.tenantId === '_' ? undefined : run.tenantId,
    sourceKeyId: execution.apiKeyId,
    userId: run.principal.userId,
    responseId,
    requestKey: `channel:${run.runId}`,
    fingerprint: 'request',
    agentId: run.agentId,
    requestJSON: JSON.stringify({
      model: run.agentId,
      input: run.admission.input,
      background: true,
      store: true,
      ...(execution.parentMessageId === '00000000-0000-0000-0000-000000000000'
        ? {}
        : { previous_response_id: execution.parentMessageId }),
    }),
    conversationId: execution.conversationId,
    parentMessageId: execution.parentMessageId,
    status: 'queued',
    revision: 0,
  });
  return storage.bindResponse(run.tenantId, fence(run), responseId, at);
}

async function ready() {
  await storage.admit(enrollment(), 100);
  const claimed = await storage.claim(tenantId, 'channel', 'worker-a', 100, 1000);
  expect(claimed).not.toBeNull();
  const prepared = await storage.prepareExecution(tenantId, fence(claimed!), 101);
  const run = await bindTestResponse(prepared);
  await storage.saveSnapshot(
    tenantId,
    fence(run),
    { responseId: 'response-1', status: 'completed', text: 'first second', elapsedMs: 10 },
    102,
  );
  return storage.savePlan(tenantId, fence(run), plan, 103);
}

it('deduplicates admission, rejects changed payload and allocates ordered sequence', () =>
  scope(async () => {
    const one = await storage.admit(enrollment(), 100);
    const replay = await storage.admit(enrollment(), 101);
    expect(replay.duplicate).toBe(true);
    expect(replay.run.runId).toBe(one.run.runId);
    const altered = enrollment();
    altered.admission.input = 'different';
    await expect(storage.admit(altered, 102)).rejects.toMatchObject({ code: 'event_conflict' });
    const two = await storage.admit(enrollment('Ev2'), 102);
    expect(two.run.sequence).toBe(one.run.sequence + 1);
  }));

async function savedResponse(
  run: ChannelRunRecord,
  overrides: {
    tenantId?: string;
    userId?: string;
    agentId?: string;
    requestKey?: string;
    input?: string;
    previous_response_id?: string;
    responseId?: string;
    sourceKeyId?: string;
  } = {},
) {
  const responseStorage = createResponseStorage(mongoose);
  const result = await responseStorage.reserve({
    tenantId: overrides.tenantId ?? tenantId,
    userId: overrides.userId ?? run.principal.userId,
    agentId: overrides.agentId ?? run.agentId,
    responseId: overrides.responseId ?? 'resp_bound',
    requestKey: overrides.requestKey ?? `channel:${run.runId}`,
    sourceKeyId: overrides.sourceKeyId,
    fingerprint: `fingerprint-${overrides.responseId ?? 'bound'}`,
    requestJSON: JSON.stringify({
      model: overrides.agentId ?? run.agentId,
      input: overrides.input ?? run.admission.input,
      background: true,
      store: true,
      previous_response_id: overrides.previous_response_id,
    }),
    conversationId: 'response-owned-conversation',
    parentMessageId: '00000000-0000-0000-0000-000000000000',
  });
  if (!result.ok) throw new Error('Response reservation failed');
  return result.record;
}

describe('Responses execution binding', () => {
  beforeEach(async () => {
    await runAsSystem(async () => {
      await mongoose.models.StoredResponse.deleteMany({});
    });
  });
  async function prepared() {
    await storage.admit(enrollment(), 100);
    const claimed = (await storage.claim(tenantId, 'channel', 'worker', 100, 1000))!;
    return storage.prepareExecution(tenantId, fence(claimed), 101);
  }
  async function issued(cancel = true) {
    const preparedRun = await prepared();
    const run = await storage.attachResponseCredential(
      tenantId,
      fence(preparedRun),
      { apiKeyId: 'issued', encryptedApiKey: 'ciphertext' },
      102,
    );
    if (cancel) await storage.requestCancel(run, run.runId);
    return run;
  }
  it('holds a cancelled issued grant until the exact late response exists, without writing that response', () =>
    scope(async () => {
      const run = await issued();
      expect(await storage.recoverResponse(tenantId, fence(run), 103)).toBeNull();
      const held = await storage.read(tenantId, 'channel', run.runId);
      expect(held).toMatchObject({ state: 'executing', cancellationRequested: true });
      expect(held?.execution?.responseId).toBeUndefined();
      expect(held?.snapshot).toBeUndefined();
      const response = await savedResponse(run, { sourceKeyId: 'issued' });
      const recovered = await storage.recoverResponse(tenantId, fence(run), 104);
      expect(recovered?.execution).toMatchObject({ responseId: response.responseId });
      expect(await createResponseStorage(mongoose).read(response, response.responseId)).toEqual(
        response,
      );
      expect(await mongoose.models.StoredResponse.countDocuments({})).toBe(1);
    }));
  it('replays concurrent recovery and a lost binding acknowledgement without another creation', () =>
    scope(async () => {
      const run = await issued();
      const response = await savedResponse(run, { sourceKeyId: 'issued' });
      const recovered = await Promise.all(
        Array.from({ length: 3 }, () => storage.recoverResponse(tenantId, fence(run), 103)),
      );
      expect(recovered.map((value) => value?.execution?.responseId)).toEqual(
        Array(3).fill(response.responseId),
      );
      expect((await storage.recoverResponse(tenantId, fence(run), 104))?.execution).toEqual(
        recovered[0]?.execution,
      );
      expect(await mongoose.models.StoredResponse.countDocuments({})).toBe(1);
    }));
  it('recovers an already committed bind when its acknowledgement was lost', () =>
    scope(async () => {
      const run = await issued();
      const response = await savedResponse(run, { sourceKeyId: 'issued' });
      const bind = async () => {
        await storage.bindResponse(tenantId, fence(run), response.responseId, 103);
        throw new Error('Bind acknowledgement lost');
      };
      await expect(bind()).rejects.toThrow('Bind acknowledgement lost');
      expect(
        (await storage.recoverResponse(tenantId, fence(run), 104))?.execution?.responseId,
      ).toBe(response.responseId);
      expect(await mongoose.models.StoredResponse.countDocuments({})).toBe(1);
    }));
  it('does not discover the same request identity stored in another tenant', () =>
    scope(async () => {
      const run = await issued();
      await tenantStorage.run({ tenantId: 'foreign-tenant' }, () =>
        savedResponse(run, { tenantId: 'foreign-tenant', sourceKeyId: 'issued' }),
      );
      expect(await storage.recoverResponse(tenantId, fence(run), 103)).toBeNull();
    }));
  it.each([
    { userId: 'other-owner' },
    { agentId: 'other-agent' },
    { requestKey: 'other-request' },
    { sourceKeyId: 'other-key' },
  ])('does not recover a foreign response: %j', (overrides) =>
    scope(async () => {
      const run = await issued();
      const response = await savedResponse(run, { sourceKeyId: 'issued', ...overrides });
      expect(await storage.recoverResponse(tenantId, fence(run), 103)).toBeNull();
      expect(await createResponseStorage(mongoose).read(response, response.responseId)).toEqual(
        response,
      );
    }),
  );
  it.each([{ input: 'different' }, { previous_response_id: 'resp_foreign' }])(
    'rejects canonical identity with a mismatched admitted request: %j',
    (overrides) =>
      scope(async () => {
        const run = await issued();
        await savedResponse(run, { sourceKeyId: 'issued', ...overrides });
        await expect(storage.recoverResponse(tenantId, fence(run), 103)).rejects.toMatchObject({
          code: 'invalid_transition',
        });
        expect(
          (await storage.read(tenantId, 'channel', run.runId))?.execution?.responseId,
        ).toBeUndefined();
      }),
  );
  it('requires matching tenant and the current sender epoch inside recovery', () =>
    scope(async () => {
      const run = await issued(false);
      await savedResponse(run, { sourceKeyId: 'issued' });
      await expect(storage.recoverResponse('other-tenant', fence(run), 103)).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      await expect(
        storage.recoverResponse(tenantId, { ...fence(run), epoch: 0 }, 103),
      ).rejects.toMatchObject({ code: 'stale_fence' });
      await expect(storage.recoverResponse(tenantId, fence(run), 1100)).rejects.toMatchObject({
        code: 'stale_fence',
      });
    }));
  it('propagates storage failure rather than treating it as absent creation', () =>
    scope(async () => {
      const run = await issued();
      const failure = jest
        .spyOn(mongoose.models.StoredResponse, 'findOne')
        .mockImplementationOnce(() => {
          throw new Error('Storage unavailable');
        });
      await expect(storage.recoverResponse(tenantId, fence(run), 103)).rejects.toThrow(
        'Storage unavailable',
      );
      failure.mockRestore();
      expect(await storage.recoverResponse(tenantId, fence(run), 104)).toBeNull();
    }));
  it('recovers revoked queued creation after a lost queue ACK and retires only the canonical response', () =>
    scope(async () => {
      await storage.admit(enrollment('queue-stop', '000000000000000000000001'), 100);
      const claimed = (await storage.claim(tenantId, 'channel', 'worker', 100, 1000))!;
      await storage.prepareExecution(tenantId, fence(claimed), 101);
      const run = await storage.attachResponseCredential(
        tenantId,
        fence(claimed),
        { apiKeyId: 'issued', encryptedApiKey: 'ciphertext' },
        102,
      );
      const responses = createResponseStorage(mongoose);
      const reserved = await savedResponse(run, { sourceKeyId: 'issued' });
      const methods = createMethods(mongoose);
      const service = createAgentTriggerService({
        methods: {
          ...methods,
          getAgentTriggerDeliveryBatch: (delivery) =>
            methods.getAgentTriggerDeliveryBatch({
              id: delivery.id,
              batchMemberIds: delivery.batchMemberIds?.map(
                (id) => new mongoose.Types.ObjectId(String(id)),
              ),
            }),
        },
      });
      const execute = jest.fn(async () => ({ status: 'started' as const }));
      const queue = createBackgroundResponseQueue({
        refuse: async () => {},
        findUser: async () => ({ role: 'USER' }) as IUser,
        storage: responses,
        enqueue: async (...args) => {
          await service.enqueue(...args);
          throw new Error('Queue acknowledgement lost');
        },
        authorize: async () => ({ acknowledgementTimeoutMs: 1000 }),
        execute,
      });
      const attached = await responses.attachDelivery(
        reserved,
        reserved.responseId,
        queue.deliveryKey(reserved),
      );
      if (!attached.ok) throw new Error('Attach failed');
      try {
        await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3088 } });
        await expect(queue.enqueue(attached.record)).rejects.toThrow('Queue acknowledgement lost');
        expect(await service.getDelivery(attached.record.deliveryKey!)).toMatchObject({
          status: 'capability_pending',
        });
        const cleanup = await storage.claimAuthorityLost(run, 'cleanup', 1101, 1000);
        expect(cleanup).not.toBeNull();
        const jobs = {
          getJob: jest.fn(async () => undefined),
          abortJob: jest.fn(),
          endWatch: jest.fn(),
          finishProviderTerminalPersistence: jest.fn(async () => false),
        };
        const retire = createChannelResponseRetirement({
          storage: responses,
          recovery: storage,
          retireResponse: createResponseRetirement({ storage: responses, jobs, now: () => 1103 }),
          now: () => 1102,
        });
        const publication = jest
          .spyOn(responses, 'publish')
          .mockRejectedValueOnce(new Error('Publication unavailable'));
        await expect(retire(cleanup!)).rejects.toThrow('Publication unavailable');
        expect(await responses.read(reserved, reserved.responseId)).toMatchObject({
          status: 'queued',
        });
        await expect(retire(cleanup!)).resolves.toBe('stopped');
        await expect(retire(cleanup!)).resolves.toBe('stopped');
        publication.mockRestore();
        expect(await responses.read(reserved, reserved.responseId)).toMatchObject({
          status: 'cancelled',
        });
        const dispatcher = queue.sourceDispatchers.get('responses')!;
        await expect(
          dispatcher.dispatch(createBackgroundResponseEnvelope(attached.record)),
        ).resolves.toMatchObject({ status: 'settled' });
        expect(execute).not.toHaveBeenCalled();
        expect(jobs.abortJob).not.toHaveBeenCalled();
        expect((await storage.read(tenantId, 'channel', run.runId))?.snapshot).toBeUndefined();
      } finally {
        await service.stop();
      }
    }));
  it('retains a recovered admitted response when the provider drain proof is missing', () =>
    scope(async () => {
      const run = await issued();
      const responses = createResponseStorage(mongoose);
      const response = await savedResponse(run, { sourceKeyId: 'issued' });
      const publication = await responses.publish(
        response,
        response.responseId,
        response.revision,
        {
          generationCreatedAt: 103,
          status: 'in_progress',
          responseJSON: JSON.stringify({
            ...buildPendingBackgroundResponse(response),
            status: 'in_progress',
          }),
        },
      );
      expect(publication.ok).toBe(true);
      const cleanup = await storage.claimAuthorityLost(run, 'cleanup', 1101, 1000);
      const jobs = {
        getJob: jest.fn(async () => undefined),
        abortJob: jest.fn(),
        endWatch: jest.fn(),
        finishProviderTerminalPersistence: jest.fn(async () => false),
      };
      const retire = createChannelResponseRetirement({
        storage: responses,
        recovery: storage,
        retireResponse: createResponseRetirement({ storage: responses, jobs, now: () => 1103 }),
        now: () => 1102,
      });
      await expect(retire(cleanup!)).resolves.toBe('pending');
      expect(jobs.abortJob).not.toHaveBeenCalled();
      expect(await responses.read(response, response.responseId)).toMatchObject({
        status: 'in_progress',
      });
      const held = await storage.read(tenantId, 'channel', run.runId);
      expect(held?.execution).toMatchObject({
        responseId: response.responseId,
        generationCreatedAt: 103,
      });
      expect(held?.state).toBe('executing');
      expect(held?.snapshot).toBeUndefined();
    }));
  it('confirms unstarted cancellation only while no credential or provider admission can exist', () =>
    scope(async () => {
      const run = await prepared();
      await storage.requestCancel(run, run.runId);
      const cancelled = await storage.finishUnstartedResponse(tenantId, fence(run), 102);
      expect(cancelled.state).toBe('delivering');
      expect(cancelled.snapshot).toMatchObject({ status: 'cancelled' });
      expect(cancelled.execution?.apiKeyId).toBeUndefined();
      await expect(
        storage.attachResponseCredential(
          tenantId,
          fence(run),
          { apiKeyId: 'late-key', encryptedApiKey: 'ciphertext' },
          103,
        ),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
    }));
  it.each([
    ['its key still exists', false, false],
    ['a Response was stored before its key was deleted', true, true],
    ['its key is deleted and no Response is stored', true, false],
  ])('ends a cancelled run that was given a key only without a way to run: %s', (_, gone, stored) =>
    scope(async () => {
      const run = await prepared();
      const key = await mongoose.models.AgentApiKey.create({
        userId: new mongoose.Types.ObjectId(),
        name: 'run',
        keyHash: run.runId,
        keyPrefix: 'sk-bound-',
      });
      const apiKeyId = String(key._id);
      await storage.attachResponseCredential(
        tenantId,
        fence(run),
        { apiKeyId, encryptedApiKey: 'ciphertext' },
        102,
      );
      await storage.requestCancel(run, run.runId);
      if (stored) {
        const response = await savedResponse(run);
        await mongoose.models.StoredResponse.updateOne(
          { responseId: response.responseId },
          { $set: { sourceKeyId: apiKeyId } },
        );
      }
      if (gone) await mongoose.models.AgentApiKey.deleteOne({ _id: key._id });
      const finish = storage.finishUnstartedResponse(tenantId, fence(run), 103);
      if (!gone || stored) {
        await expect(finish).rejects.toMatchObject({ code: 'invalid_transition' });
        expect((await storage.read(tenantId, 'channel', run.runId))?.execution?.apiKeyId).toBe(
          apiKeyId,
        );
        return;
      }
      const ended = await finish;
      expect(ended).toMatchObject({ state: 'delivering', snapshot: { status: 'cancelled' } });
      expect(ended.execution?.apiKeyId).toBeUndefined();
      expect(ended.execution?.encryptedApiKey).toBeUndefined();
    }),
  );
  it.each([
    { place: 'a direct message from a person with a time zone', room: 'D1', zone: 'Europe/Berlin' },
    { place: 'a channel thread, which keeps memory out of the run', room: 'C1', zone: undefined },
  ])('binds the response to a message with a file in $place', async ({ room, zone }) => {
    const base = enrollment();
    await storage.admit(
      {
        ...base,
        admission: {
          ...base.admission,
          externalChannelId: room,
          externalThreadKey: `${room}:1.001`,
          externalMessageKey: `${room}:1.001`,
          files: [
            {
              externalFileId: 'F1',
              filename: 'cat.png',
              mediaType: 'image/png',
              bytes: 3,
              downloadUrl: 'https://files.slack.com/files-pri/T1-F1/cat.png',
            },
          ],
        },
      },
      100,
    );
    const claimed = (await storage.claim(tenantId, 'channel', 'worker-a', 100, 1000))!;
    await storage.recordInboundFile(
      tenantId,
      fence(claimed),
      {
        kind: 'ingested',
        file: {
          externalFileId: 'F1',
          filename: 'cat.png',
          mediaType: 'image/png',
          bytes: 3,
          kind: 'image',
          fileId: 'file-1',
        },
      },
      101,
    );
    const channel = (await runAsSystem(() =>
      createMethods(mongoose).getActiveAgentChannel('channel'),
    ))!;
    const config = channelConfigSchema.parse({ enabled: true });
    const handlers = createChannelRunHandlers({
      storage,
      guard: (handler) => (req, res, next) => {
        scope(async () => handler(req, res, channel, config)).catch(next);
      },
      resolvePrincipal: async () => ({ userId: 'owner', channelRevision: 'v1' }),
      responseCredential: async () => 'sk-bound-test',
      readSlackProfile: async () => (zone ? { timezone: zone } : {}),
      advance: jest.fn(),
      retireForAuthorityLoss: jest.fn(),
      now: () => 102,
    });
    const app = express();
    app.use(express.json());
    app.post('/runs/:runId/prepare', handlers.prepareResponse);
    app.post('/runs/:runId/bind', handlers.bindResponse);
    const responses = createBackgroundResponseService({
      storage: createResponseStorage(mongoose),
      getOwnerText: createKeylessText,
      authorize: async () => true,
      resolveContinuation: async () => ({
        conversationId: 'conversation',
        parentMessageId: 'root',
      }),
      enqueue: async () => {},
      observe: async () => null,
      recoverTerminal: async () => {
        throw new Error('The response has not ended');
      },
      cancel: async () => {},
    });

    const prepared = await request(app)
      .post(`/runs/${claimed.runId}/prepare`)
      .send({ fence: fence(claimed) })
      .expect(200);
    /* What the gateway sends: the granted request, never streamed. */
    const created = await scope(() =>
      responses.create(
        createAgentRunEnvelope({
          protocol: 'responses',
          requestId: 'request',
          receivedAt: 102,
          principal: { id: 'owner', tenantId },
          payload: { ...prepared.body.request, stream: false },
        }),
        prepared.body.requestKey,
      ),
    );
    if (!created.ok) throw new Error(created.code);

    const bound = await request(app)
      .post(`/runs/${claimed.runId}/bind`)
      .send({ fence: fence(claimed), responseId: created.response.id });
    expect(bound.body).toMatchObject({ runId: claimed.runId, state: 'executing' });
  });

  it('binds the actual owner-scoped response idempotently', () =>
    scope(async () => {
      const run = await prepared();
      const response = await savedResponse(run);
      const bound = await storage.bindResponse(tenantId, fence(run), response.responseId, 102);
      expect(bound.execution).toMatchObject({
        protocol: 'responses',
        responseId: response.responseId,
        conversationId: response.conversationId,
        parentMessageId: response.parentMessageId,
      });
      const replayed = await storage.bindResponse(tenantId, fence(run), response.responseId, 103);
      expect(replayed.execution).toEqual(bound.execution);
      expect(bound.execution?.deliveryKey).toBeUndefined();
      expect(bound.execution?.enqueueAttemptedAt).toBeUndefined();
    }));
  it.each([
    { userId: 'other-owner' },
    { agentId: 'other-agent' },
    { requestKey: 'other-event' },
    { input: 'different input' },
    { previous_response_id: 'resp_other_history' },
  ])('rejects a response from another execution boundary: %j', (overrides) =>
    scope(async () => {
      const run = await prepared();
      const response = await savedResponse(run, overrides);
      await expect(
        storage.bindResponse(tenantId, fence(run), response.responseId, 102),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
      expect(
        (await storage.read(tenantId, 'channel', run.runId))?.execution?.protocol,
      ).toBeUndefined();
    }),
  );
  it('cannot switch an already-dispatched legacy run to Responses', () =>
    scope(async () => {
      const run = await prepared();
      const response = await savedResponse(run);
      // Seed historical state directly; production only dispatches through Responses.
      await mongoose.models.ChannelRun.updateOne(
        { tenantId, runId: run.runId },
        {
          $set: { 'execution.deliveryKey': 'legacy-trigger', 'execution.enqueueAttemptedAt': 102 },
        },
      );
      await expect(
        storage.bindResponse(tenantId, fence(run), response.responseId, 103),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
    }));
  it('requires the current sender fence', () =>
    scope(async () => {
      const run = await prepared();
      const response = await savedResponse(run);
      await expect(
        storage.bindResponse(
          tenantId,
          { ...fence(run), epoch: run.leaseEpoch + 1 },
          response.responseId,
          102,
        ),
      ).rejects.toMatchObject({ code: 'stale_fence' });
    }));
});

describe('Slack Stop after API restart', () => {
  const userId = '000000000000000000000001';
  const owner = { tenantId, userId };
  async function fixture(orphan = true, status: 'queued' | 'in_progress' = 'in_progress') {
    const created = Math.max(Date.now(), Math.ceil(performance.timeOrigin));
    await storage.admit(enrollment('orphan', userId), created);
    const claimed = (await storage.claim(tenantId, 'channel', 'worker', created, 1000))!;
    const prepared = await storage.prepareExecution(tenantId, fence(claimed), created + 1);
    const issued = await storage.attachResponseCredential(
      tenantId,
      fence(prepared),
      { apiKeyId: 'issued', encryptedApiKey: 'ciphertext' },
      created + 2,
    );
    const run = await bindTestResponse(issued, 'resp_orphan', created + 3);
    const next = (await storage.admit(enrollment('next', userId), created + 4)).run;
    expect(next.laneId).toBe(run.laneId);
    expect(await storage.claim(tenantId, 'channel', 'other-worker', created + 5, 1000)).toBeNull();
    const responses = createResponseStorage(mongoose);
    const response = (await responses.read(owner, 'resp_orphan'))!;
    const generationCreatedAt = orphan ? Math.floor(performance.timeOrigin) - 1000 : created;
    if (status === 'queued') {
      await responses.requestCancellation(owner, response.responseId, created + 5);
    }
    const publication = await responses.publish(owner, response.responseId, response.revision, {
      status,
      generationCreatedAt,
      responseJSON: JSON.stringify({ ...buildPendingBackgroundResponse(response), status }),
    });
    if (!publication.ok) throw new Error('Response enrollment failed');
    const jobs = new GenerationJobManagerClass();
    let singleProcess = true;
    let authorized = true;
    // The durable journal survived; the restarted API has a fresh job store.
    const host = createBackgroundResponsesHost({
      balance: {
        holdDecision: async () => ({ ok: true, release: async () => undefined }),
        releaseDecision: async () => undefined,
      },
      storage: responses,
      jobs,
      publicBaseURL: 'https://librechat.example',
      getDeploymentConfig: async (options) => {
        expect(options).toEqual({ baseOnly: true, failClosed: true });
        return {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          endpoints: { agents: { channels: channelConfigSchema.parse({ singleProcess }) } },
        };
      },
      findUser: async () => new mongoose.models.User({ _id: userId, tenantId, role: 'USER' }),
      getKey: async () => (authorized ? {} : null),
      getRole: async () =>
        new mongoose.models.Role({ name: 'USER', permissions: { REMOTE_AGENTS: { USE: true } } }),
      getConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          agents: {
            remoteApi: {
              background: {
                enabled: true,
                acknowledgementTimeoutMs: 1000,
                stoppedOutputTimeoutMs: 2000,
              },
            },
          },
        },
      }),
      isPrincipalActive: async () => true,
      getAgentPermissions: async () => PermissionBits.VIEW,
      enqueue: async () => {
        throw new Error('Stop must not enqueue');
      },
      isQueueReady: () => false,
      getMessage: async () => {
        throw new Error('Stop must not read history');
      },
      getConvoRetention: async () => {
        throw new Error('Stop must not read history');
      },
      signingSecret: () => {
        throw new Error('Stop must not dispatch');
      },
      onError: (error) => {
        throw error;
      },
    });
    const project = createChannelResponseProjection({
      storage: responses,
      readResponse: host.readResponse,
      cancelResponse: host.cancelResponse,
    });
    const before = await project(run);
    expect(before.snapshot.status).toBe('running');
    expect(before.snapshot.recovery).toBe(
      status === 'in_progress' ? 'execution_state_unavailable' : undefined,
    );
    const running = await storage.saveSnapshot(
      tenantId,
      fence(run),
      before.snapshot,
      created + 6,
      generationCreatedAt,
    );
    const stop = async () => {
      const observed = await storage.observeThreadStop(running, created + 7, created + 8);
      expect(observed?.run.runId).toBe(run.runId);
      expect(
        await storage.requestCancel(running, run.runId, {
          epoch: fence(run).epoch,
          before: observed!.before,
        }),
      ).toBe(true);
      return (await storage.read(tenantId, 'channel', run.runId))!;
    };
    return {
      jobs,
      host,
      project,
      responses,
      response: publication.record,
      run: running,
      next,
      created,
      stop,
      disableSingleProcess: () => {
        singleProcess = false;
      },
      revoke: () => {
        authorized = false;
      },
    };
  }

  it.each(['in_progress', 'queued'] as const)('releases a stopped %s orphan', (status) =>
    scope(async () => {
      const f = await fixture(true, status);
      const { run, next, created, response, responses } = f;
      const stopped = await f.stop();
      const result = await f.project(stopped);
      expect(result).toMatchObject({
        generationCreatedAt: response.generationCreatedAt,
        snapshot: { status: 'cancelled', responseId: response.responseId, text: '' },
      });
      expect(await responses.read(owner, response.responseId)).toMatchObject({
        status: 'cancelled',
        generationCreatedAt: response.generationCreatedAt,
      });
      expect((await f.project(stopped)).snapshot.status).toBe('cancelled');
      await storage.saveSnapshot(
        tenantId,
        fence(run),
        result.snapshot,
        created + 9,
        result.generationCreatedAt,
      );
      await storage.savePlan(
        tenantId,
        fence(run),
        {
          revision: 'cancel',
          rendererVersion: 'v1',
          parts: [{ operationId: 'notice', kind: 'message', required: true, text: 'Cancelled.' }],
        },
        created + 10,
      );
      await storage.beginDelivery(tenantId, fence(run), 'notice', created + 11);
      await storage.settleDelivery(
        tenantId,
        fence(run),
        {
          operationId: 'notice',
          outcome: 'confirmed',
          attempts: 1,
          externalMessageKey: 'C1:cancelled',
        },
        created + 12,
      );
      expect((await storage.commitDelivery(tenantId, fence(run), created + 13)).state).toBe(
        'cancelled',
      );
      const claimed = await storage.claim(tenantId, 'channel', 'next-worker', created + 14, 1000);
      expect(claimed).toMatchObject({
        runId: next.runId,
        laneId: run.laneId,
        leaseOwner: 'next-worker',
      });
      expect(await storage.prepareExecution(tenantId, fence(claimed!), created + 15)).toMatchObject(
        {
          runId: next.runId,
          state: 'executing',
          execution: { requestId: next.runId },
        },
      );
    }),
  );

  it.each(['prepared', 'pending'] as const)(
    'preserves %s completion evidence even when restart settlement is enabled',
    (phase) =>
      scope(async () => {
        const f = await fixture();
        const record = await f.responses.read(owner, f.response.responseId);
        const write =
          phase === 'prepared' ? f.responses.prepareTerminal : f.responses.stageTerminal;
        const responseJSON = JSON.stringify({
          ...buildPendingBackgroundResponse(record!),
          status: 'completed',
        });
        expect(
          await write(
            owner,
            record!.responseId,
            { execution: record! },
            {
              generationCreatedAt: record!.generationCreatedAt!,
              providerExecutionId: 'retained-provider',
              status: 'completed',
              responseJSON,
            },
          ),
        ).toMatchObject({ ok: true });
        const result = await f.project(await f.stop());
        expect(result.snapshot.status).toBe(phase === 'pending' ? 'completed' : 'running');
        expect(await f.responses.read(owner, record!.responseId)).toMatchObject(
          phase === 'pending'
            ? { status: 'completed', responseJSON }
            : { status: 'in_progress', preparedTerminal: { responseJSON } },
        );
      }),
  );

  it('holds a durable review checkpoint even when restart settlement is enabled', () =>
    scope(async () => {
      const f = await fixture();
      const record = (await f.responses.read(owner, f.response.responseId))!;
      const review = {
        actionId: 'action',
        providerExecutionId: 'retained-provider',
        expiresAt: f.created + 60_000,
        partialResponseJSON: record.responseJSON!,
        checkpointConfigJSON: '{}',
      };
      expect(
        await f.responses.publishReview(
          owner,
          record.responseId,
          { execution: record },
          record.generationCreatedAt!,
          review,
          record.responseJSON!,
        ),
      ).toMatchObject({ ok: true });
      expect((await f.project(await f.stop())).snapshot.status).toBe('running');
      expect(await f.responses.read(owner, record.responseId)).toMatchObject({
        status: 'requires_action',
        review,
      });
    }));

  it.each(['unasserted', 'Redis', 'current process', 'authority lost'] as const)(
    'holds a missing job without restart proof or authority: %s',
    (scenario) =>
      scope(async () => {
        const f = await fixture(scenario !== 'current process');
        if (scenario === 'unasserted') f.disableSingleProcess();
        if (scenario === 'Redis') jest.spyOn(f.jobs, 'isRedis', 'get').mockReturnValue(true);
        const run = await f.stop();
        if (scenario === 'authority lost') {
          f.revoke();
          await expect(f.project(run)).rejects.toMatchObject({
            code: 'execution_identity_changed',
          });
          expect(await f.responses.read(owner, f.response.responseId)).not.toHaveProperty(
            'cancellationRequestedAt',
          );
          expect(await f.host.retireResponse(owner, f.response.responseId)).toBe('pending');
        } else {
          expect((await f.project(run)).snapshot.status).toBe('running');
        }
        expect(await f.responses.read(owner, f.response.responseId)).toMatchObject({
          status: 'in_progress',
        });
        expect(
          await storage.claim(tenantId, 'channel', 'other-worker', f.created + 9, 1000),
        ).toBeNull();
      }),
  );
});

it('fences generation snapshots and releases only the cancelled lane without advancing its cursor', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const other = await storage.admit(enrollment('other-actor', 'other'), 101);
    const next = await storage.admit(enrollment('next'), 102);
    const claimed = (await storage.claim(tenantId, 'channel', 'worker', 103, 1000))!;
    const run = await storage.prepareExecution(tenantId, fence(claimed), 104);
    await storage.saveSnapshot(
      tenantId,
      fence(run),
      { status: 'running', text: '', elapsedMs: 1 },
      105,
      106,
    );
    await expect(
      storage.saveSnapshot(
        tenantId,
        fence(run),
        { status: 'running', text: '', elapsedMs: 1 },
        108,
        109,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await storage.saveSnapshot(
      tenantId,
      fence(run),
      { status: 'cancelled', text: 'Cancelled.', elapsedMs: 1 },
      108,
      106,
    );
    await storage.savePlan(
      tenantId,
      fence(run),
      {
        revision: 'stop',
        rendererVersion: 'v1',
        parts: [{ operationId: 'notice', kind: 'message', required: true, text: 'Cancelled.' }],
      },
      109,
    );
    await storage.beginDelivery(tenantId, fence(run), 'notice', 110);
    await storage.settleDelivery(
      tenantId,
      fence(run),
      {
        operationId: 'notice',
        outcome: 'confirmed',
        attempts: 1,
        externalMessageKey: 'C1:notice',
      },
      111,
    );
    expect((await storage.commitDelivery(tenantId, fence(run), 112)).state).toBe('cancelled');
    const lane = await mongoose.models.ChannelLane.findOne({ tenantId, laneId: run.laneId }).lean();
    expect(lane).not.toHaveProperty('activeRunId');
    expect(lane).not.toHaveProperty('responseId');
    expect(lane).not.toHaveProperty('conversationId');
    const following = (await storage.claim(tenantId, 'channel', 'next-worker', 113, 1000))!;
    expect([other.run.runId, next.run.runId]).toContain(following.runId);
    const another = (await storage.claim(tenantId, 'channel', 'another-worker', 114, 1000))!;
    expect([following.runId, another.runId]).toContain(next.run.runId);
    expect([following.runId, another.runId]).toContain(other.run.runId);
  }));

it('serializes simultaneous duplicate ingress without duplicate executions', () =>
  scope(async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => storage.admit(enrollment(), 100)),
    );
    expect(new Set(results.map(({ run }) => run.runId)).size).toBe(1);
    expect(results.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
  }));

it('holds one actor lane while allowing another principal and fences expired workers', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    await storage.admit(enrollment('Ev2'), 101);
    await storage.admit(enrollment('Ev3', 'other'), 102);
    const first = (await storage.claim(tenantId, 'channel', 'one', 103, 10))!;
    const second = (await storage.claim(tenantId, 'channel', 'two', 104, 10))!;
    expect(second.principal.userId).toBe('other');
    expect(await storage.claim(tenantId, 'channel', 'three', 105, 10)).toBeNull();
    const replacement = (await storage.claim(tenantId, 'channel', 'three', 114, 10))!;
    expect(replacement.runId).toBe(first.runId);
    expect(replacement.leaseEpoch).toBe(first.leaseEpoch + 1);
    expect(await storage.renew(tenantId, fence(first), 114, 10)).toBe(false);
    await expect(storage.prepareExecution(tenantId, fence(first), 114)).rejects.toMatchObject({
      code: 'stale_fence',
    });
  }));

it('preserves the exact execution identity across process-owner replacement', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const first = (await storage.claim(tenantId, 'channel', 'one', 100, 10))!;
    const executing = await storage.prepareExecution(tenantId, fence(first), 101);
    const replacement = (await storage.claim(tenantId, 'channel', 'two', 111, 20))!;
    const resumed = await storage.prepareExecution(tenantId, fence(replacement), 112);
    expect(resumed.execution).toEqual(executing.execution);
  }));

async function waitingResponse() {
  await storage.admit(enrollment(), 100);
  const claimed = (await storage.claim(tenantId, 'channel', 'worker', 100, 60_000))!;
  const prepared = await storage.prepareExecution(tenantId, fence(claimed), 101);
  await mongoose.models.ChannelRun.updateOne(
    { tenantId, runId: prepared.runId },
    {
      $set: {
        execution: { ...prepared.execution, protocol: 'responses', responseId: 'response-1' },
      },
    },
  );
  return (await storage.read(tenantId, 'channel', prepared.runId))!;
}

it('yields only the polling lease, invalidates its fence, and reclaims one exact Response after cooldown', () =>
  scope(async () => {
    const run = await waitingResponse();
    await storage.admit(enrollment('next'), 102);
    await storage.admit(enrollment('other', 'other'), 103);
    expect(
      (await storage.claim(tenantId, 'channel', 'other-worker', 104, 60_000))?.principal.userId,
    ).toBe('other');
    await storage.requestCancel(run, run.runId);
    expect(await storage.yieldLease(tenantId, 'channel', fence(run), 105)).toBe(true);
    const yielded = (await storage.read(tenantId, 'channel', run.runId))!;
    expect(yielded.leaseOwner).toBeUndefined();
    expect(yielded).toMatchObject({
      leaseEpoch: run.leaseEpoch,
      leaseExpiresAt: 1105,
      claimCheckedAt: run.claimCheckedAt,
      execution: run.execution,
      cancellationRequested: true,
    });
    const lane = await mongoose.models.ChannelLane.findOne({ tenantId, laneId: run.laneId }).lean();
    expect(lane).toMatchObject({ activeRunId: run.runId });
    expect(await storage.renew(tenantId, fence(run), 106, 60_000)).toBe(false);
    await expect(storage.prepareExecution(tenantId, fence(run), 106)).rejects.toMatchObject({
      code: 'stale_fence',
    });
    expect(await storage.claim(tenantId, 'channel', 'too-soon', 1104, 60_000)).toBeNull();
    const claims = await Promise.all(
      ['replica-a', 'replica-b'].map((owner) =>
        storage.claim(tenantId, 'channel', owner, 1105, 60_000),
      ),
    );
    const winners = claims.filter((claim) => claim !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({
      runId: run.runId,
      leaseEpoch: run.leaseEpoch + 1,
      execution: run.execution,
      cancellationRequested: true,
    });
    expect(await storage.yieldLease(tenantId, 'channel', fence(run), 1106)).toBe(false);
  }));

it.each(['tenant', 'channel', 'owner', 'epoch', 'expired'])(
  'rejects a %s-mismatched polling lease yield',
  (kind) =>
    scope(async () => {
      const run = await waitingResponse();
      const selected = {
        ...fence(run),
        ...(kind === 'owner' ? { owner: 'foreign' } : {}),
        ...(kind === 'epoch' ? { epoch: run.leaseEpoch + 1 } : {}),
      };
      expect(
        await storage.yieldLease(
          kind === 'tenant' ? 'foreign' : tenantId,
          kind === 'channel' ? 'foreign' : 'channel',
          selected,
          kind === 'expired' ? 60_100 : 102,
        ),
      ).toBe(false);
      expect((await storage.read(tenantId, 'channel', run.runId))?.leaseOwner).toBe('worker');
    }),
);

it.each([
  'plan',
  'inflight-progress',
  'unknown-progress',
  'inflight-receipt',
  'unknown-receipt',
  'unbound',
  'legacy',
] as const)('does not yield unsafe %s work', (kind) =>
  scope(async () => {
    const run = await waitingResponse();
    const patch = {
      plan: { plan },
      'inflight-progress': { progress: { outcome: 'inflight' } },
      'unknown-progress': { progress: { outcome: 'unknown' } },
      'inflight-receipt': {
        receipts: [{ operationId: 'part-1', outcome: 'inflight', attempts: 1 }],
      },
      'unknown-receipt': { receipts: [{ operationId: 'part-1', outcome: 'unknown', attempts: 1 }] },
      unbound: { execution: run.execution },
      legacy: { execution: { ...run.execution, protocol: 'legacy' } },
    }[kind];
    await mongoose.models.ChannelRun.updateOne({ tenantId, runId: run.runId }, { $set: patch });
    if (kind === 'unbound')
      await mongoose.models.ChannelRun.updateOne(
        { tenantId, runId: run.runId },
        { $unset: { 'execution.responseId': 1 } },
      );
    expect(await storage.yieldLease(tenantId, 'channel', fence(run), 102)).toBe(false);
  }),
);

it('cannot renew or yield again after a concurrent successful yield', () =>
  scope(async () => {
    const run = await waitingResponse();
    const results = await Promise.all([
      storage.yieldLease(tenantId, 'channel', fence(run), 102),
      storage.yieldLease(tenantId, 'channel', fence(run), 102),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await storage.renew(tenantId, fence(run), 103, 60_000)).toBe(false);
  }));

it('retains ambiguous remote writes and never reopens them for an automatic repost', () =>
  scope(async () => {
    const run = await ready();
    await storage.beginDelivery(tenantId, fence(run), 'part-1', 104);
    const replacement = (await storage.claim(tenantId, 'channel', 'replacement', 1101, 1000))!;
    expect(replacement.receipts[0].outcome).toBe('unknown');
    await expect(
      storage.beginDelivery(tenantId, fence(replacement), 'part-1', 1102),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await expect(storage.commitDelivery(tenantId, fence(replacement), 1102)).rejects.toMatchObject({
      code: 'delivery_incomplete',
    });
  }));

it('commits all confirmed reply mappings and cursor atomically, then releases FIFO', () =>
  scope(async () => {
    const run = await ready();
    await mongoose.models.Message.create({
      messageId: 'response-1',
      conversationId: run.execution?.conversationId,
      user: run.principal.userId,
      text: 'first second',
    });
    await storage.admit(enrollment('Ev2'), 104);
    await expect(storage.beginDelivery(tenantId, fence(run), 'part-2', 104)).rejects.toMatchObject({
      code: 'delivery_incomplete',
    });
    await expect(storage.commitDelivery(tenantId, fence(run), 104)).rejects.toMatchObject({
      code: 'delivery_incomplete',
    });
    for (const [index, part] of plan.parts.entries()) {
      await storage.beginDelivery(tenantId, fence(run), part.operationId, 105 + index);
      await storage.settleDelivery(
        tenantId,
        fence(run),
        {
          operationId: part.operationId,
          attempts: 1,
          outcome: 'confirmed',
          externalMessageKey: `C1:reply-${index}`,
        },
        107 + index,
      );
    }
    const committed = await storage.commitDelivery(tenantId, fence(run), 110);
    expect(committed.state).toBe('delivered');
    expect((await storage.commitDelivery(tenantId, fence(run), 111)).runId).toBe(run.runId);
    expect((await storage.findDeliveredReply(run, 'C1:reply-1'))?.runId).toBe(run.runId);
    const next = (await storage.claim(tenantId, 'channel', 'next', 112, 1000))!;
    const execution = await storage.prepareExecution(tenantId, fence(next), 113);
    expect(execution.execution?.parentMessageId).toBe('response-1');
    expect(execution.execution?.conversationId).toBe(run.execution?.conversationId);
  }));

it('honors persisted retry time and immutable plans', () =>
  scope(async () => {
    const run = await ready();
    await expect(
      storage.savePlan(tenantId, fence(run), { ...plan, rendererVersion: 'changed' }, 104),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await storage.beginDelivery(tenantId, fence(run), 'part-1', 105);
    await storage.settleDelivery(
      tenantId,
      fence(run),
      { operationId: 'part-1', attempts: 1, outcome: 'retryable', retryAt: 200 },
      106,
    );
    await expect(storage.beginDelivery(tenantId, fence(run), 'part-1', 199)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    expect(
      (await storage.beginDelivery(tenantId, fence(run), 'part-1', 200)).receipts[0].attempts,
    ).toBe(2);
  }));

it('enforces tenant and initiating actor boundaries for reads and cancellation', () =>
  scope(async () => {
    const { run } = await storage.admit(enrollment(), 100);
    expect(
      await storage.requestCancel(
        {
          ...run,
          admission: {
            ...run.admission,
            actor: { ...run.admission.actor, externalUserId: 'intruder' },
          },
        },
        run.runId,
      ),
    ).toBe(false);
    expect(await storage.requestCancel(run, run.runId)).toBe(true);
    await tenantStorage.run({ tenantId: 'different' }, async () => {
      expect(await storage.read(tenantId, 'channel', run.runId)).toBeNull();
      expect(await storage.claim(tenantId, 'channel', 'intruder', 100, 100)).toBeNull();
    });
  }));

it('native Stop lookup excludes a newer claim, even when its message was already queued', () =>
  scope(async () => {
    const input = enrollment();
    const { run } = await storage.admit(input, 100);
    await storage.claim(tenantId, 'channel', 'worker', 200, 100);
    const lookup = (at: number, actor = 'owner') =>
      storage.readActiveThread(
        {
          ...input,
          admission: {
            ...input.admission,
            actor: { ...input.admission.actor, externalUserId: actor },
          },
        },
        at,
      );
    expect(await lookup(199)).toBeNull();
    expect((await lookup(200))?.runId).toBe(run.runId);
    expect(await lookup(200, 'foreign')).toBeNull();
    // Reclaimed work rejects the old Stop instead of guessing its intent.
    await storage.claim(tenantId, 'channel', 'replacement', 301, 100);
    expect(await lookup(200)).toBeNull();
    expect((await lookup(301))?.runId).toBe(run.runId);
  }));

it('persists progress handles and monotonic update intent, freezing ambiguous writes after replacement', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const run = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
    const progress = { revision: 1, rendererVersion: 'v1', text: 'Request received' };
    await storage.planProgress(tenantId, fence(run), progress, 101);
    await storage.beginProgress(tenantId, fence(run), 1, 102);
    await expect(
      storage.planProgress(tenantId, fence(run), { ...progress, revision: 2 }, 103),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await storage.settleProgress(
      tenantId,
      fence(run),
      { revision: 1, outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:status' },
      104,
    );
    const update = await storage.planProgress(
      tenantId,
      fence(run),
      { ...progress, revision: 2, text: 'Working' },
      105,
    );
    expect(update.progress?.externalMessageKey).toBe('C1:status');
    await storage.beginProgress(tenantId, fence(run), 2, 106);
    const recovered = (await storage.claim(tenantId, 'channel', 'two', 201, 100))!;
    expect(recovered.progress).toMatchObject({
      revision: 2,
      outcome: 'unknown',
      externalMessageKey: 'C1:status',
    });
    await expect(storage.beginProgress(tenantId, fence(recovered), 2, 202)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    await expect(
      storage.settleProgress(
        tenantId,
        fence(run),
        { revision: 2, outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:status' },
        202,
      ),
    ).rejects.toMatchObject({ code: 'stale_fence' });
  }));

describe('streamed preview record', () => {
  async function executing() {
    await storage.admit(enrollment(), 100);
    const claimed = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
    return storage.prepareExecution(tenantId, fence(claimed), 101);
  }

  it('records one start before Slack is asked, and a repeated begin returns the same record', () =>
    scope(async () => {
      const run = await executing();
      const begun = await storage.beginPreview(tenantId, fence(run), 102);
      expect(begun.preview).toEqual({
        rendererVersion: 'slack-preview-v1',
        outcome: 'inflight',
        attempts: 1,
      });
      expect((await storage.beginPreview(tenantId, fence(run), 103)).preview).toEqual(
        begun.preview,
      );
      const settled = await storage.settlePreview(
        tenantId,
        fence(run),
        { outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:preview' },
        104,
      );
      expect(settled.preview).toMatchObject({
        outcome: 'confirmed',
        externalMessageKey: 'C1:preview',
      });
      expect((await storage.beginPreview(tenantId, fence(run), 105)).preview).toEqual(
        settled.preview,
      );
      // A repeated settlement of the same outcome changes nothing; another outcome is refused.
      await storage.settlePreview(
        tenantId,
        fence(run),
        { outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:preview' },
        106,
      );
      await expect(
        storage.settlePreview(tenantId, fence(run), { outcome: 'unknown', attempts: 1 }, 107),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
    }));

  it('starts again only after a deferred start, at its time and at most three times', () =>
    scope(async () => {
      const run = await executing();
      for (let attempt = 1; attempt <= 3; attempt++) {
        const at = 100 + attempt * 10;
        expect((await storage.beginPreview(tenantId, fence(run), at)).preview).toMatchObject({
          outcome: 'inflight',
          attempts: attempt,
        });
        await storage.settlePreview(
          tenantId,
          fence(run),
          {
            outcome: 'retryable',
            attempts: attempt,
            retryAt: at + 5,
            errorCode: 'transport_retryable',
          },
          at + 1,
        );
        expect((await storage.beginPreview(tenantId, fence(run), at + 2)).preview).toMatchObject({
          outcome: 'retryable',
          attempts: attempt,
        });
      }
      expect((await storage.beginPreview(tenantId, fence(run), 150)).preview).toMatchObject({
        outcome: 'retryable',
        attempts: 3,
      });
    }));

  it('refuses a settlement that does not match its start', () =>
    scope(async () => {
      const run = await executing();
      await expect(
        storage.settlePreview(tenantId, fence(run), { outcome: 'unknown', attempts: 1 }, 102),
      ).rejects.toMatchObject({ code: 'invalid_transition' });
      await storage.beginPreview(tenantId, fence(run), 102);
      const receipts: Omit<ChannelRunPreview, 'rendererVersion'>[] = [
        { outcome: 'confirmed', attempts: 1 },
        { outcome: 'unknown', attempts: 2 },
        { outcome: 'retryable', attempts: 1 },
        { outcome: 'permanent_failure', attempts: 1, externalMessageKey: 'C1:preview' },
      ];
      for (const receipt of receipts)
        await expect(
          storage.settlePreview(tenantId, fence(run), receipt, 103),
        ).rejects.toMatchObject({ code: 'invalid_transition' });
    }));

  it('never starts for a run that is not writing its answer', () =>
    scope(async () => {
      await storage.admit(enrollment(), 100);
      const queued = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
      await expect(storage.beginPreview(tenantId, fence(queued), 101)).rejects.toMatchObject({
        code: 'invalid_transition',
      });
      const run = await storage.prepareExecution(tenantId, fence(queued), 102);
      await storage.requestCancel(run, run.runId);
      await expect(storage.beginPreview(tenantId, fence(run), 103)).rejects.toMatchObject({
        code: 'invalid_transition',
      });
    }));

  it('treats a start nobody settled as unknown after a new holder or lost authority', () =>
    scope(async () => {
      const run = await executing();
      await storage.beginPreview(tenantId, fence(run), 102);
      const recovered = (await storage.claim(tenantId, 'channel', 'two', 201, 100))!;
      expect(recovered.preview).toMatchObject({ outcome: 'unknown', attempts: 1 });
      expect((await storage.beginPreview(tenantId, fence(recovered), 202)).preview).toMatchObject({
        outcome: 'unknown',
      });

      await storage.admit(enrollment('second', 'other'), 300);
      const other = (await storage.claim(tenantId, 'channel', 'three', 300, 100))!;
      const started = await storage.prepareExecution(tenantId, fence(other), 301);
      await storage.beginPreview(tenantId, fence(started), 302);
      const lost = await storage.markAuthorityLost(tenantId, fence(started), 303);
      expect(lost.preview).toMatchObject({ outcome: 'unknown' });
    }));
});

it('allows known-handle terminal cleanup before final plan and never creates a new terminal surface', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const run = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
    await storage.prepareExecution(tenantId, fence(run), 101);
    await bindTestResponse(run, 'response');
    await storage.planProgress(
      tenantId,
      fence(run),
      { revision: 1, rendererVersion: 'v1', text: 'Working' },
      102,
    );
    await storage.beginProgress(tenantId, fence(run), 1, 103);
    await storage.settleProgress(
      tenantId,
      fence(run),
      { revision: 1, outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:status' },
      104,
    );
    await storage.saveSnapshot(
      tenantId,
      fence(run),
      { status: 'completed', text: 'Answer', responseId: 'response', elapsedMs: 10 },
      105,
    );
    await storage.planProgress(
      tenantId,
      fence(run),
      { revision: 2, rendererVersion: 'v1', text: 'Completed' },
      106,
    );
    await storage.beginProgress(tenantId, fence(run), 2, 107);
    await storage.settleProgress(
      tenantId,
      fence(run),
      { revision: 2, outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:status' },
      108,
    );
    await storage.savePlan(tenantId, fence(run), plan, 109);
    await expect(
      storage.planProgress(
        tenantId,
        fence(run),
        { revision: 3, rendererVersion: 'v1', text: 'Late' },
        110,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  }));

it('retains the original response credential and refuses replacement after cancellation', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const run = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
    await storage.prepareExecution(tenantId, fence(run), 101);
    const original = { apiKeyId: 'original', encryptedApiKey: 'ciphertext' };
    await storage.attachResponseCredential(tenantId, fence(run), original, 102);
    await expect(
      storage.attachResponseCredential(
        tenantId,
        fence(run),
        { apiKeyId: 'replacement', encryptedApiKey: 'other' },
        103,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    expect((await storage.read(tenantId, 'channel', run.runId))?.execution).toMatchObject(original);
    await storage.requestCancel(run, run.runId);
    await expect(
      storage.attachResponseCredential(tenantId, fence(run), original, 104),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  }));

it('freezes a planned terminal summary inside the fence transaction even for stale concurrent projections', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const run = (await storage.claim(tenantId, 'channel', 'worker', 100, 100))!;
    await storage.prepareExecution(tenantId, fence(run), 101);
    await bindTestResponse(run, 'response');
    const summary: ChannelRunSummary = {
      version: 1,
      scope: 'actor_lane',
      throughSequence: 1,
      includesCurrent: true,
      priorRuns: 0,
      expectedRuns: 1,
      observedRuns: 1,
      costUSD: { coverage: 'unavailable', coveredRuns: 0 },
      tokens: { coverage: 'unavailable', coveredRuns: 0 },
      elapsedMs: { coverage: 'complete', coveredRuns: 1, value: 12 },
    };
    const snapshot = {
      responseId: 'response',
      status: 'completed' as const,
      text: 'Answer',
      elapsedMs: 12,
      summary,
    };
    await storage.saveSnapshot(tenantId, fence(run), snapshot, 102);
    await storage.savePlan(
      tenantId,
      fence(run),
      {
        revision: 'summary-plan',
        rendererVersion: 'v1',
        parts: [{ operationId: 'answer', kind: 'message', required: true, text: 'Answer' }],
      },
      102,
    );
    await expect(
      storage.saveSnapshot(
        tenantId,
        fence(run),
        {
          ...snapshot,
          summary: { ...summary, elapsedMs: { coverage: 'unavailable', coveredRuns: 0 } },
        },
        103,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    const result = await storage.saveSnapshot(
      tenantId,
      fence(run),
      { ...snapshot, summary: undefined },
      103,
    );
    expect(result.snapshot?.summary).toEqual(summary);
    const replacement = (await storage.claim(tenantId, 'channel', 'next-worker', 201, 100))!;
    await expect(storage.saveSnapshot(tenantId, fence(run), snapshot, 202)).rejects.toMatchObject({
      code: 'stale_fence',
    });
    expect(replacement.snapshot?.summary).toEqual(summary);
  }));

it('retains exact upload allocation and stage across a crash without reopening remote creation', () =>
  scope(async () => {
    await storage.admit(enrollment(), 100);
    const run = (await storage.claim(tenantId, 'channel', 'one', 100, 100))!;
    await storage.prepareExecution(tenantId, fence(run), 101);
    await bindTestResponse(run, 'response');
    await storage.saveSnapshot(
      tenantId,
      fence(run),
      {
        status: 'completed',
        responseId: 'response',
        text: 'File',
        elapsedMs: 1,
        artifacts: [
          {
            artifactId: 'opaque',
            filename: 'report.txt',
            mediaType: 'text/plain',
            bytes: 4,
            sha256: 'hash',
          },
        ],
      },
      102,
    );
    await storage.savePlan(
      tenantId,
      fence(run),
      {
        revision: 'file-plan',
        rendererVersion: 'v1',
        parts: [
          {
            operationId: 'file',
            kind: 'artifact',
            artifactId: 'opaque',
            required: true,
            text: 'Report',
          },
        ],
      },
      103,
    );
    await storage.beginDelivery(tenantId, fence(run), 'file', 104);
    await expect(
      storage.checkpointUpload(
        tenantId,
        fence(run),
        'file',
        1,
        { fileId: 'F1', stage: 'uploaded' },
        105,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await storage.checkpointUpload(
      tenantId,
      fence(run),
      'file',
      1,
      { fileId: 'F1', stage: 'allocated' },
      106,
    );
    await expect(
      storage.checkpointUpload(
        tenantId,
        fence(run),
        'file',
        1,
        { fileId: 'F2', stage: 'uploaded' },
        107,
      ),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await storage.checkpointUpload(
      tenantId,
      fence(run),
      'file',
      1,
      { fileId: 'F1', stage: 'uploaded' },
      108,
    );
    const replacement = (await storage.claim(tenantId, 'channel', 'two', 201, 100))!;
    expect(replacement.receipts[0]).toMatchObject({
      outcome: 'unknown',
      upload: { fileId: 'F1', stage: 'uploaded' },
    });
    await expect(
      storage.beginDelivery(tenantId, fence(replacement), 'file', 202),
    ).rejects.toMatchObject({ code: 'invalid_transition' });
    await expect(
      storage.checkpointUpload(
        tenantId,
        fence(run),
        'file',
        1,
        { fileId: 'F1', stage: 'uploaded' },
        202,
      ),
    ).rejects.toMatchObject({ code: 'stale_fence' });
  }));

it('does not give actor B actor A history or cancellation even when the configured shared principal is identical', () =>
  scope(async () => {
    const runA = await ready();
    const eventB = enrollment('EvB');
    eventB.admission.actor.externalUserId = 'actor-B';
    const { run: runB } = await storage.admit(eventB, 104);
    expect(runB.principal.userId).toBe(runA.principal.userId);
    expect(runB.laneId).not.toBe(runA.laneId);
    expect(await storage.requestCancel(eventB, runA.runId)).toBe(false);
    const claimedB = (await storage.claim(tenantId, 'channel', 'worker-B', 105, 1000))!;
    expect(claimedB.runId).toBe(runB.runId);
    const preparedB = await storage.prepareExecution(tenantId, fence(claimedB), 106);
    expect(preparedB.execution?.conversationId).not.toBe(runA.execution?.conversationId);
    expect(preparedB.execution?.parentMessageId).toBe('00000000-0000-0000-0000-000000000000');
  }));

it('bounds each fair scan and persists progress across restarts past a full backlog', () =>
  scope(async () => {
    await storage.admit(enrollment('head'), 100);
    await storage.claim(tenantId, 'channel', 'holding-worker', 100, 10_000);
    for (let i = 0; i < 105; i++) await storage.admit(enrollment(`queued-${i}`), 101 + i);
    const next = await storage.admit(enrollment('actor-b', 'actor-b'), 300);
    const reads = jest.spyOn(mongoose.models.ChannelLane, 'findOne');
    const predecessors = jest.spyOn(mongoose.models.ChannelRun, 'exists');
    const writes = jest.spyOn(mongoose.models.ChannelRun, 'updateOne');
    for (let attempt = 0; attempt < 4; attempt++) {
      reads.mockClear();
      predecessors.mockClear();
      writes.mockClear();
      storage = createChannelRunStorage(mongoose);
      expect(await storage.claim(tenantId, 'channel', 'worker-b', 301 + attempt, 1000)).toBeNull();
      expect(reads.mock.calls.length).toBeLessThanOrEqual(25);
      expect(predecessors.mock.calls.length).toBeLessThanOrEqual(25);
      expect(writes.mock.calls.length).toBe(25);
    }
    storage = createChannelRunStorage(mongoose);
    expect((await storage.claim(tenantId, 'channel', 'worker-b', 305, 1000))?.runId).toBe(
      next.run.runId,
    );
    const explanation = await mongoose.models.ChannelRun.find({
      tenantId,
      channelId: 'channel',
      state: { $in: ['queued', 'executing', 'requires_action', 'delivering', 'blocked'] },
      leaseExpiresAt: { $lte: 305 },
    })
      .sort({ claimCheckedAt: 1, receivedAt: 1, sequence: 1 })
      .limit(25)
      .hint('channel_run_fair_claim')
      .explain('queryPlanner');
    expect(JSON.stringify(explanation)).toContain('channel_run_fair_claim');
    expect(JSON.stringify(explanation)).not.toMatch(/"stage":"SORT"/);
  }));

it('cleanup ownership supersedes an active worker once and fences stale observations without losing current receipts', () =>
  scope(async () => {
    const run = await ready();
    const inflight = await storage.beginDelivery(tenantId, fence(run), 'part-1', 104);
    const cleanup = (await storage.claimAuthorityLost(run, 'cleanup-a', 105, 1000))!;
    expect(cleanup.leaseEpoch).toBe(run.leaseEpoch + 1);
    expect(cleanup.receipts[0]).toMatchObject({ ...inflight.receipts[0], outcome: 'unknown' });
    expect(await storage.claimAuthorityLost(run, 'stale-cleanup', 106, 1000)).toBeNull();
    expect(await storage.claimAuthorityLost(cleanup, 'cleanup-b', 106, 1000)).toBeNull();
    await expect(storage.beginDelivery(tenantId, fence(run), 'part-2', 106)).rejects.toMatchObject({
      code: 'stale_fence',
    });
    await expect(storage.finishAuthorityLost(tenantId, fence(run), 106)).rejects.toMatchObject({
      code: 'stale_fence',
    });
    const replacement = (await storage.claimAuthorityLost(cleanup, 'cleanup-b', 1106, 1000))!;
    expect(replacement.leaseEpoch).toBe(cleanup.leaseEpoch + 1);
    expect(await storage.read(tenantId, 'channel', run.runId)).toMatchObject({
      receipts: cleanup.receipts,
      claimCheckedAt: run.claimCheckedAt,
    });
    await storage.finishAuthorityLost(tenantId, fence(replacement), 1107);
  }));

it('authority cleanup releases FIFO without advancing history or erasing ambiguous delivery evidence', () =>
  scope(async () => {
    const run = await ready();
    await storage.beginDelivery(tenantId, fence(run), 'part-1', 104);
    await expect(storage.finishAuthorityLost(tenantId, fence(run), 105)).rejects.toMatchObject({
      code: 'invalid_transition',
    });
    const lost = await storage.markAuthorityLost(tenantId, fence(run), 105);
    expect(lost.receipts[0].outcome).toBe('unknown');
    expect(lost.errorCode).toBe('channel_authority_changed');
    await storage.finishAuthorityLost(tenantId, fence(run), 106);
    expect(await storage.read(tenantId, 'channel', run.runId)).toMatchObject({
      state: 'cancelled',
      receipts: lost.receipts,
    });
    expect(await storage.findDeliveredReply(run, 'C1:reply')).toBeNull();
    const next = await storage.admit(enrollment('next'), 107);
    const claimed = (await storage.claim(tenantId, 'channel', 'next-worker', 108, 1000))!;
    expect(claimed.runId).toBe(next.run.runId);
    const prepared = await storage.prepareExecution(tenantId, fence(claimed), 109);
    expect(prepared.execution?.parentMessageId).toBe('00000000-0000-0000-0000-000000000000');
    await expect(storage.markAuthorityLost(tenantId, fence(run), 110)).rejects.toMatchObject({
      code: 'stale_fence',
    });
  }));
