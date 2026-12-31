import mongoose from 'mongoose';
import { EventEmitter } from 'node:events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  keyRunContext,
  createRunSettler,
  createKeyRunResume,
  createResumeSettler,
  createKeyRunRecorder,
  createLostKeyRunEnder,
} from '.';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { ChatCompletionRunEnvelope } from './envelope';
import type { GenerationJob } from '~/types/stream';
import type { KeyRunRequest } from './keyRuns';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { PreflightError } from './authority/preflight';
import { keepMCPLoad } from './authority/readiness';
import { readResumeJob } from '~/schedules/resume';
import { asTurn } from '~/agents/chat/turn.helper';
import { GenerationJobManager } from '~/stream';
import { executeAgentRun } from './remote/host';
import * as workers from './responses/worker';

jest.mock('~/stream', () => ({
  GenerationJobManager: {
    createJob: jest.fn(),
    getJobStore: jest.fn(() => ({})),
    beginProviderExecution: jest.fn(),
    completeJob: jest.fn(),
    markProviderExecutionDrained: jest.fn(),
  },
}));

const manager = GenerationJobManager as jest.Mocked<typeof GenerationJobManager>;

let mongo: MongoMemoryServer;
let models: ReturnType<typeof createModels>;
let methods: ReturnType<typeof createMethods>;
let recorder: ReturnType<typeof createKeyRunRecorder>;

const owner = new mongoose.Types.ObjectId().toString();
const config: KeyRunRequest['config'] = {
  endpoints: { agents: { remoteApi: { runRecords: { retentionDays: 7 } } } },
};

const envelope = (): ChatCompletionRunEnvelope => ({
  version: 1,
  protocol: 'chat.completions',
  requestId: 'request-1',
  receivedAt: 1,
  principal: { userId: owner },
  payload: { model: 'agent-1', messages: [{ role: 'user', content: 'hello' }] },
});

/** Runs the handler the way the run routes do: inside the key's request context. */
function within<T>(
  req: KeyRunRequest,
  handler: () => Promise<T>,
  reply?: { statusCode: number },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    keyRunContext(req, reply, () => {
      handler().then(resolve, reject);
    });
  });
}

const spend = (rawAmount: number, tokenType: 'prompt' | 'completion') => ({
  user: owner,
  conversationId: 'conversation-1',
  tokenType,
  rawAmount,
  tokenValue: rawAmount,
});

const apiRequest = (overrides: Partial<KeyRunRequest> = {}): KeyRunRequest => ({
  user: { id: owner },
  apiKeyId: 'key-1',
  config,
  ...overrides,
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  models = createModels(mongoose);
  methods = createMethods(mongoose);
  recorder = createKeyRunRecorder(methods);
});

beforeEach(async () => {
  jest.clearAllMocks();
  let controller = new AbortController();
  manager.createJob.mockImplementation(async () => {
    controller = new AbortController();
    return {
      streamId: 'run-1',
      createdAt: 10,
      status: 'running',
      abortController: controller,
      metadata: { providerExecutionId: 'provider-1' },
    } as never;
  });
  manager.beginProviderExecution.mockResolvedValue(true);
  // As the real manager does: finishing a job aborts its controller while cleaning up.
  manager.completeJob.mockImplementation(async () => {
    controller.abort();
    return true;
  });
  manager.markProviderExecutionDrained.mockResolvedValue(true);
  await models.AgentKeyRun.deleteMany({});
  await models.Transaction.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('API key run records', () => {
  it.each([
    ['chat_completions', false],
    ['responses', false],
    ['responses', true],
  ] as const)(
    'writes one %s run record (background %s) whose spend names the key',
    async (entry, background) => {
      const req = apiRequest();
      const before = Date.now();
      await within(req, () =>
        executeAgentRun({
          envelope: envelope(),
          runId: 'resp_1',
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          record: recorder.open(req, { runId: 'resp_1', agentId: 'agent-1', entry, background }),
          execute: async (execution) => {
            // Usage is recorded after the run's output, as the controllers track it.
            execution.track(
              methods.bulkInsertTransactions([spend(-120, 'prompt'), spend(-40, 'completion')]),
            );
            return 'done';
          },
        }),
      );

      const runs = await models.AgentKeyRun.find({}).lean();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        runId: 'resp_1',
        keyId: 'key-1',
        agentId: 'agent-1',
        entry,
        background,
        state: 'succeeded',
        inputTokens: 120,
        outputTokens: 40,
      });
      expect(String(runs[0].user)).toBe(owner);
      expect(runs[0].endedAt?.getTime()).toBeGreaterThanOrEqual(before);
      const days = (runs[0].expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);

      const txs = await models.Transaction.find({}).lean();
      expect(txs.map((tx) => tx.keyId)).toEqual(['key-1', 'key-1']);
    },
  );

  it('records a failed run with its error code, and a run the client stopped as cancelled', async () => {
    const failing = apiRequest();
    await within(failing, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'failed',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        record: recorder.open(failing, {
          runId: 'failed',
          entry: 'chat_completions',
          background: false,
        }),
        execute: async () => {
          throw Object.assign(new Error('Insufficient token balance for this request.'), {
            code: 'insufficient_quota',
          });
        },
        handleExecutionError: () => 'rendered',
      }),
    );

    let close: (() => void) | undefined;
    const stopped = apiRequest();
    await within(stopped, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'stopped',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        connection: {
          isClosed: () => false,
          onClose: (listener) => {
            close = listener;
            return () => undefined;
          },
        },
        record: recorder.open(stopped, { runId: 'stopped', entry: 'responses', background: false }),
        execute: async () => {
          close?.();
          return 'partial';
        },
      }),
    );

    const runs = await models.AgentKeyRun.find({}).sort({ runId: 1 }).lean();
    expect(runs.map(({ runId, state, reason }) => ({ runId, state, reason }))).toEqual([
      { runId: 'failed', state: 'failed', reason: 'insufficient_quota' },
      { runId: 'stopped', state: 'cancelled', reason: undefined },
    ]);
  });

  it('records a run whose settlement failed as failed, though its provider succeeded', async () => {
    manager.completeJob.mockRejectedValue(new Error('terminal write failed'));
    const req = apiRequest();

    await expect(
      within(req, () =>
        executeAgentRun({
          envelope: envelope(),
          runId: 'unsettled',
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          record: recorder.open(req, {
            runId: 'unsettled',
            entry: 'chat_completions',
            background: false,
          }),
          execute: async () => 'done',
        }),
      ),
    ).rejects.toThrow();

    const [run] = await models.AgentKeyRun.find({ runId: 'unsettled' }).lean();
    expect(run).toMatchObject({ state: 'failed', reason: 'run_failed' });
  });

  it.each(['failed', 'cancelled'] as const)(
    'records a run as its stored reply ended (%s), whatever its own signal says',
    async (status) => {
      const req = apiRequest();
      const runId = `stored-${status}`;

      await within(req, () =>
        executeAgentRun({
          envelope: envelope(),
          runId,
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          record: recorder.open(req, { runId, entry: 'responses', background: true }),
          execute: async (execution) => {
            /* A lost lease stops the run here although the stored reply says it failed. */
            if (status === 'failed') execution.abort();
            return 'done';
          },
          afterSettle: async () => status,
        }),
      );

      const [run] = await models.AgentKeyRun.find({ runId }).lean();
      expect(run).toMatchObject({ state: status });
    },
  );

  it('keeps the MCP servers a run went without, or was refused for, on its record', async () => {
    const skipped = { server: 'docs', status: 'mcp_unavailable' as const, skipped: true as const };
    const lax = apiRequest();
    await within(lax, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'lax',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        record: recorder.open(lax, { runId: 'lax', entry: 'responses', background: false }),
        execute: async () => {
          keepMCPLoad(lax, [skipped]);
          return 'done';
        },
      }),
    );

    const refused = { server: 'warehouse', status: 'mcp_reauth_required' as const };
    const strict = apiRequest();
    await within(strict, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'strict',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        record: recorder.open(strict, { runId: 'strict', entry: 'responses', background: false }),
        execute: async () => {
          keepMCPLoad(strict, [refused]);
          throw new PreflightError([refused]);
        },
        handleExecutionError: () => 'rendered',
      }),
    );

    const runs = await models.AgentKeyRun.find({}).sort({ runId: 1 }).lean();
    expect(runs.map(({ runId, state, reason, mcp }) => ({ runId, state, reason, mcp }))).toEqual([
      { runId: 'lax', state: 'succeeded', reason: undefined, mcp: [skipped] },
      { runId: 'strict', state: 'failed', reason: 'mcp_reauth_required', mcp: [refused] },
    ]);
  });

  it('records a run that answered the caller with an error as failed, not succeeded', async () => {
    const req = apiRequest();
    const reply = { statusCode: 200 };
    await within(
      req,
      () =>
        executeAgentRun({
          envelope: envelope(),
          runId: 'refused',
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          record: recorder.open(req, { runId: 'refused', entry: 'responses', background: false }),
          execute: async () => {
            // A conversation the caller may not continue is answered, not thrown.
            reply.statusCode = 404;
            return 'rendered';
          },
        }),
      reply,
    );
    const [run] = await models.AgentKeyRun.find({ runId: 'refused' }).lean();
    expect(run).toMatchObject({ state: 'failed', reason: 'rejected' });
  });

  it('keeps provider text out of a failure reason', async () => {
    const req = apiRequest();
    await within(req, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'leaky',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        record: recorder.open(req, { runId: 'leaky', entry: 'responses', background: false }),
        execute: async () => {
          throw Object.assign(new Error('secret prompt text'), { code: 'Bad request: sk-123' });
        },
        handleExecutionError: () => 'rendered',
      }),
    );
    const [run] = await models.AgentKeyRun.find({ runId: 'leaky' }).lean();
    expect(run).toMatchObject({ state: 'failed', reason: 'run_failed' });
  });

  it('records nothing for a request no key started, and leaves its spend unattributed', async () => {
    const req = apiRequest({ apiKeyId: undefined });
    expect(recorder.open(req, { runId: 'jwt', entry: 'responses', background: false })).toBe(
      undefined,
    );
    await within(req, () => methods.bulkInsertTransactions([spend(-5, 'prompt')]));
    expect(await models.AgentKeyRun.countDocuments()).toBe(0);
    const [tx] = await models.Transaction.find({}).lean();
    expect(tx.keyId).toBeUndefined();
  });

  it('does not fail the run when its record cannot be written', async () => {
    const broken = createKeyRunRecorder({
      startAgentKeyRun: async () => {
        throw new Error('storage down');
      },
      endAgentKeyRun: async () => {
        throw new Error('storage down');
      },
    });
    const req = apiRequest();
    await expect(
      within(req, () =>
        executeAgentRun({
          envelope: envelope(),
          runId: 'resilient',
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          record: broken.open(req, { runId: 'resilient', entry: 'responses', background: false }),
          execute: async () => 'done',
        }),
      ),
    ).resolves.toBe('done');
  });

  it('does not record a duplicate whose provider start was rejected', async () => {
    manager.beginProviderExecution.mockResolvedValue(false);
    const req = apiRequest();
    await within(req, () =>
      executeAgentRun({
        envelope: envelope(),
        runId: 'duplicate',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        record: recorder.open(req, { runId: 'duplicate', entry: 'responses', background: false }),
        execute: async () => 'done',
        handleExecutionError: () => 'rejected',
      }),
    ).catch(() => undefined);
    expect(await models.AgentKeyRun.countDocuments()).toBe(0);
  });
});

describe('runs of a server that is gone', () => {
  it('names no server on the record of a channel run', async () => {
    const recorder = createKeyRunRecorder({ ...methods, processId: async () => 'server' });
    const worker = jest
      .spyOn(workers, 'getBackgroundResponseWorkerRecord')
      .mockReturnValue({ requestKey: 'channel:0123456789abcdef' } as StoredResponseRecord);
    const req = apiRequest();
    await within(req, async () => {
      await recorder
        .open(req, { runId: 'resp_in_channel', entry: 'responses', background: true })
        ?.start();
    });
    worker.mockRestore();

    const run = await models.AgentKeyRun.findOne({ runId: 'resp_in_channel' }).lean();
    expect(run?.state).toBe('running');
    expect(run?.processId).toBeUndefined();
  });

  it('ends their records as their responses say, and leaves those of a living server', async () => {
    const start = async (runId: string, processId: string) => {
      const recorder = createKeyRunRecorder({ ...methods, processId: async () => processId });
      const req = apiRequest();
      await within(req, async () => {
        await recorder.open(req, { runId, entry: 'responses', background: true })?.start();
      });
    };
    await start('resp_stream', 'gone');
    await start('resp_saved', 'gone');
    await start('resp_open', 'gone');
    await start('resp_channel', 'gone');
    await start('resp_paused', 'gone');
    await start('resp_approved', 'gone');
    await start('resp_other', 'alive');
    type Status = 'completed' | 'in_progress' | 'requires_action' | 'failed';
    type Stored = { status: Status; resume?: StoredResponseRecord['resume'] };
    const responses: Record<string, Stored> = {
      resp_saved: { status: 'completed' },
      resp_open: { status: 'in_progress' },
      // Whoever ends a channel's response, it records no process.
      resp_channel: { status: 'in_progress' },
      // Its server died after the pause was saved and before this record said so.
      resp_paused: { status: 'requires_action' },
      // Its pause was answered, so another server is taking the run up.
      resp_approved: {
        status: 'requires_action',
        resume: { state: 'reserved' } as Stored['resume'],
      },
    };
    let back = true;
    const end = createLostKeyRunEnder({
      isProcessGone: async () => !back,
      listProcessKeyRuns: methods.listProcessKeyRuns,
      closeProcessKeyRun: methods.closeProcessKeyRun,
      readResponse: async (_owner, id) => responses[id] ?? null,
      onError: (error) => {
        throw error;
      },
    });
    const states = async () =>
      Object.fromEntries(
        (await models.AgentKeyRun.find({}).lean()).map((run) => [
          run.runId,
          [run.state, run.reason, run.processId],
        ]),
      );

    // A server that came back while its runs were read keeps them.
    expect(await end('gone')).toBe(true);
    expect((await states()).resp_stream).toEqual(['running', undefined, 'gone']);
    back = false;

    // The response that is still open ends first, so its run stays.
    expect(await end('gone')).toBe(true);
    expect(await states()).toEqual({
      resp_stream: ['failed', 'run_process_lost', undefined],
      resp_saved: ['succeeded', undefined, undefined],
      resp_open: ['running', undefined, 'gone'],
      resp_channel: ['running', undefined, 'gone'],
      resp_paused: ['paused', undefined, undefined],
      resp_approved: ['running', undefined, 'gone'],
      resp_other: ['running', undefined, 'alive'],
    });
    responses.resp_open = { status: 'completed' };
    responses.resp_channel = { status: 'failed' };
    responses.resp_approved = { status: 'completed' };
    expect(await end('gone')).toBe(false);
    expect(await states()).toMatchObject({
      resp_open: ['succeeded', undefined, undefined],
      resp_channel: ['failed', 'run_process_lost', undefined],
    });

    // A server that accepted the answer to a pause takes the record up again, and ends the same.
    await methods.claimPausedKeyRun(owner, 'resp_paused', 'gone');
    responses.resp_paused = { status: 'failed' };
    expect(await end('gone')).toBe(false);
    expect((await states()).resp_paused).toStrictEqual(['failed', 'run_process_lost', undefined]);
  });
});

describe('API key event run records', () => {
  const settle: ReturnType<typeof createRunSettler> = (req, outcome) =>
    createRunSettler([recorder.subject])(req, outcome);
  const delivery = (source: Record<string, unknown>, key = 'trigger_abc', agent = 'agent-1') => ({
    user: { id: owner },
    config,
    ...asTurn({ triggered: true }),
    body: {
      agent_id: agent,
      clientRequestId: key,
      agentTrigger: {
        version: 1,
        deliveryId: 'caller-key',
        event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000, source },
      },
    },
  });

  it('writes one record for an event a key posted, with the spend of its turn', async () => {
    const req = delivery({ type: 'remote_api_key', id: 'key-evt' });
    await within(req, async () => {
      await methods.bulkInsertTransactions([spend(-9, 'prompt'), spend(-3, 'completion')]);
      await expect(settle(req, { status: 'success' })).resolves.toBe(true);
    });

    const runs = await models.AgentKeyRun.find({}).lean();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId: 'trigger_abc',
      keyId: 'key-evt',
      agentId: 'agent-1',
      entry: 'events',
      state: 'succeeded',
      inputTokens: 9,
      outputTokens: 3,
    });
    const txs = await models.Transaction.find({}).lean();
    expect(txs.map((tx) => tx.keyId)).toEqual(['key-evt', 'key-evt']);
  });

  it.each([
    ['error', 'boom', { state: 'failed', reason: 'boom' }],
    [
      'error',
      new BackgroundSignInRequiredError('missing').message,
      { state: 'failed', reason: 'background_sign_in_required' },
    ],
    ['error', 'Free text with spaces', { state: 'failed', reason: 'run_failed' }],
    ['interrupted', undefined, { state: 'cancelled' }],
    ['skipped_balance', undefined, { state: 'failed', reason: 'insufficient_quota' }],
    [
      'error',
      new PreflightError([{ server: 'warehouse', status: 'mcp_unavailable' }]).message,
      { state: 'failed', reason: 'mcp_unavailable' },
    ],
    ['requires_action', undefined, { state: 'paused' }],
  ] as const)('records a %s turn', async (status, error, expected) => {
    const req = delivery({ type: 'remote_api_key', id: 'key-evt' });
    await within(req, () => settle(req, { status, ...(error ? { error } : {}) }));
    const [run] = await models.AgentKeyRun.find({}).lean();
    expect(run).toMatchObject(expected);
  });

  it("reports the MCP servers a turn went without to the event's run, and none when all loaded", async () => {
    const deliveries = { record: jest.fn(async () => undefined), resume: jest.fn() };
    const reporting = createKeyRunRecorder({ ...methods, deliveries });
    const reported: ReturnType<typeof createRunSettler> = (req, outcome) =>
      createRunSettler([reporting.subject])(req, outcome);
    const skipped = { server: 'docs', status: 'mcp_unavailable' as const, skipped: true as const };

    const lax = delivery({ type: 'remote_api_key', id: 'key-evt' }, 'trigger_lax');
    keepMCPLoad(lax, [skipped]);
    await within(lax, () => reported(lax, { status: 'success' }));
    const full = delivery({ type: 'remote_api_key', id: 'key-evt' }, 'trigger_full');
    await within(full, () => reported(full, { status: 'success' }));

    expect(deliveries.record).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryKey: 'trigger_lax', status: 'succeeded', mcp: [skipped] }),
    );
    expect(deliveries.record).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryKey: 'trigger_full', status: 'succeeded', mcp: [] }),
    );
  });

  it('keeps a record for each delivery of one event, to two agents', async () => {
    const first = delivery({ type: 'remote_api_key', id: 'key-evt' }, 'trigger_a', 'agent-a');
    const second = delivery({ type: 'remote_api_key', id: 'key-evt' }, 'trigger_b', 'agent-b');
    await within(first, () => settle(first, { status: 'success' }));
    await within(second, () => settle(second, { status: 'error', error: 'boom' }));

    const runs = await models.AgentKeyRun.find({}).sort({ runId: 1 }).lean();
    expect(runs.map(({ runId, agentId, state }) => ({ runId, agentId, state }))).toEqual([
      { runId: 'trigger_a', agentId: 'agent-a', state: 'succeeded' },
      { runId: 'trigger_b', agentId: 'agent-b', state: 'failed' },
    ]);
  });

  it('settles a paused event run when its owner approves, with the resumed spend under the key', async () => {
    const first = delivery({ type: 'remote_api_key', id: 'key-evt' });
    await within(first, async () => {
      await methods.bulkInsertTransactions([spend(-9, 'prompt')]);
      await settle(first, { status: 'requires_action' });
    });

    const job: GenerationJob = {
      streamId: 'conversation-1',
      emitter: new EventEmitter(),
      status: 'requires_action',
      createdAt: 20,
      abortController: new AbortController(),
      metadata: {
        userId: owner,
        agent_id: 'agent-1',
        trigger: {
          subject: { kind: 'key', id: 'key-evt' },
          delivery: {
            key: 'trigger_abc',
            event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000 },
          },
        },
      },
      readyPromise: Promise.resolve(),
      resolveReady: () => undefined,
    };
    const jobs = { getJob: jest.fn(async () => job) };
    // The owner's approval arrives on their own session, which names no key.
    const resume = { user: { id: owner }, config, body: { conversationId: 'conversation-1' } };
    const settleResumed = createResumeSettler([recorder.subject]);
    await new Promise<void>((resolve, reject) => {
      void createKeyRunResume(jobs)(resume, undefined, () => {
        (async () => {
          // The resume host reads the job the middleware already read.
          expect(await readResumeJob(resume, 'conversation-1', jobs)).toBe(job);
          await methods.bulkInsertTransactions([spend(-4, 'prompt'), spend(-2, 'completion')]);
          await settleResumed(resume, job, { status: 'success' });
        })().then(resolve, reject);
      });
    });

    expect(jobs.getJob).toHaveBeenCalledTimes(1);
    const runs = await models.AgentKeyRun.find({}).lean();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId: 'trigger_abc',
      keyId: 'key-evt',
      state: 'succeeded',
      inputTokens: 13,
      outputTokens: 2,
    });
    const txs = await models.Transaction.find({}).lean();
    expect(txs.map((tx) => tx.keyId)).toEqual(['key-evt', 'key-evt', 'key-evt']);
  });

  it.each([
    ['pauses again', 'requires_action', { state: 'paused' }],
    ['fails', 'error', { state: 'failed', reason: 'run_failed' }],
    ['is stopped', 'aborted', { state: 'cancelled' }],
  ])(
    'records a resumed event run that %s, read from its generation, with that turn’s spend',
    async (_case, left, expected) => {
      const first = delivery({ type: 'remote_api_key', id: 'key-evt' });
      await within(first, async () => {
        await methods.bulkInsertTransactions([spend(-9, 'prompt')]);
        await settle(first, { status: 'requires_action' });
      });
      const job = {
        streamId: 'conversation-1',
        emitter: new EventEmitter(),
        status: 'requires_action',
        createdAt: 20,
        abortController: new AbortController(),
        metadata: {
          userId: owner,
          agent_id: 'agent-1',
          trigger: {
            subject: { kind: 'key', id: 'key-evt' },
            delivery: {
              key: 'trigger_abc',
              event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000 },
            },
          },
        },
        readyPromise: Promise.resolve(),
        resolveReady: () => undefined,
      } satisfies GenerationJob;
      // The resumed turn reports no outcome; its generation, as the store now holds it, does.
      const stored = { status: left, createdAt: 20 };
      const resumed = createKeyRunRecorder({
        ...methods,
        jobs: { getJobStore: () => ({ getJob: async () => stored }) },
      });
      const jobs = { getJob: jest.fn(async () => job) };
      const resume = { user: { id: owner }, config, body: { conversationId: 'conversation-1' } };
      await new Promise<void>((resolve, reject) => {
        void createKeyRunResume(jobs)(resume, undefined, () => {
          (async () => {
            await methods.bulkInsertTransactions([spend(-4, 'prompt')]);
            await createResumeSettler([resumed.subject])(resume, job, {
              conversationId: 'conversation-1',
            });
          })().then(resolve, reject);
        });
      });

      const [run] = await models.AgentKeyRun.find({ runId: 'trigger_abc' }).lean();
      expect(run).toMatchObject({ ...expected, inputTokens: 13 });
    },
  );

  it('leaves a resume of a run no key started without a key', async () => {
    const jobs = {
      getJob: jest.fn(async () => undefined),
    };
    const resume = { user: { id: owner }, body: { conversationId: 'conversation-1' } };
    await new Promise<void>((resolve, reject) => {
      void createKeyRunResume(jobs)(resume, undefined, () => {
        methods.bulkInsertTransactions([spend(-1, 'prompt')]).then(resolve, reject);
      });
    });
    const [tx] = await models.Transaction.find({}).lean();
    expect(tx.keyId).toBeUndefined();
  });

  it('leaves an event no key posted to its own subject', async () => {
    const req = delivery({ type: 'internal' });
    await within(req, () => settle(req, { status: 'success' }));
    expect(await models.AgentKeyRun.countDocuments()).toBe(0);
  });
});
