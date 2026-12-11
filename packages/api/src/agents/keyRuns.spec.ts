import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { createKeyRunRecorder, createRunSettler, keyRunContext } from '.';
import type { ChatCompletionRunEnvelope } from './envelope';
import type { KeyRunRequest } from './keyRuns';
import { GenerationJobManager } from '~/stream';
import { executeAgentRun } from './remote/host';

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
function within<T>(req: KeyRunRequest, handler: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    keyRunContext(req, undefined, () => {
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
  manager.createJob.mockImplementation(
    async () =>
      ({
        streamId: 'run-1',
        createdAt: 10,
        status: 'running',
        abortController: new AbortController(),
        metadata: { providerExecutionId: 'provider-1' },
      }) as never,
  );
  manager.beginProviderExecution.mockResolvedValue(true);
  manager.completeJob.mockResolvedValue(true);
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

describe('API key event run records', () => {
  const settle: ReturnType<typeof createRunSettler> = (req, outcome) =>
    createRunSettler([recorder.subject])(req, outcome);
  const delivery = (source: Record<string, unknown>) => ({
    user: { id: owner },
    config,
    _isAgentTrigger: true,
    body: {
      agent_id: 'agent-1',
      clientRequestId: 'trigger_abc',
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
      runId: 'evt_1',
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
    ['error', 'Free text with spaces', { state: 'failed', reason: 'run_failed' }],
    ['interrupted', undefined, { state: 'cancelled' }],
    ['skipped_balance', undefined, { state: 'failed', reason: 'insufficient_quota' }],
    ['requires_action', undefined, { state: 'paused' }],
  ] as const)('records a %s turn', async (status, error, expected) => {
    const req = delivery({ type: 'remote_api_key', id: 'key-evt' });
    await within(req, () => settle(req, { status, ...(error ? { error } : {}) }));
    const [run] = await models.AgentKeyRun.find({}).lean();
    expect(run).toMatchObject(expected);
  });

  it('leaves an event no key posted to its own subject', async () => {
    const req = delivery({ type: 'internal' });
    await within(req, () => settle(req, { status: 'success' }));
    expect(await models.AgentKeyRun.countDocuments()).toBe(0);
  });
});
