import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AgentKeyRunIdentity } from './agentKeyRun';
import { createAgentKeyRunMethods } from './agentKeyRun';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createAgentKeyRunMethods>;
let models: ReturnType<typeof createModels>;

const user = new mongoose.Types.ObjectId().toString();
const later = () => new Date(Date.now() + 86_400_000);
const identity = (runId: string, overrides: Partial<AgentKeyRunIdentity> = {}) => ({
  runId,
  keyId: 'key-1',
  user,
  agentId: 'agent_1',
  entry: 'responses' as const,
  background: false,
  startedAt: new Date('2026-12-11T10:00:00Z'),
  ...overrides,
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  models = createModels(mongoose);
  methods = createAgentKeyRunMethods(mongoose);
  await models.AgentKeyRun.syncIndexes();
  await models.Transaction.syncIndexes();
});

afterEach(async () => {
  await models.AgentKeyRun.deleteMany({});
  await models.Transaction.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('agent key run records', () => {
  it('records a run from start to success with its token totals and nothing else', async () => {
    await methods.startAgentKeyRun(identity('resp_1'), later());
    const end = new Date('2026-12-11T10:00:05Z');
    await methods.endAgentKeyRun(
      identity('resp_1'),
      { state: 'succeeded', endedAt: end, inputTokens: 120, outputTokens: 40 },
      later(),
    );

    const runs = await models.AgentKeyRun.find({}).lean();
    expect(runs).toHaveLength(1);
    const { _id, expiresAt, ...run } = runs[0];
    expect(_id).toBeDefined();
    expect(expiresAt).toBeInstanceOf(Date);
    expect({ ...run, user: String(run.user) }).toEqual({
      runId: 'resp_1',
      keyId: 'key-1',
      user,
      agentId: 'agent_1',
      entry: 'responses',
      background: false,
      state: 'succeeded',
      startedAt: new Date('2026-12-11T10:00:00Z'),
      endedAt: end,
      inputTokens: 120,
      outputTokens: 40,
    });
  });

  it('records a failure with its reason code and a cancellation', async () => {
    await methods.startAgentKeyRun(identity('failed'), later());
    await methods.endAgentKeyRun(
      identity('failed'),
      { state: 'failed', reason: 'insufficient_quota', endedAt: new Date() },
      later(),
    );
    await methods.startAgentKeyRun(identity('stopped'), later());
    await methods.endAgentKeyRun(
      identity('stopped'),
      { state: 'cancelled', endedAt: new Date() },
      later(),
    );

    const runs = await models.AgentKeyRun.find({}).sort({ runId: 1 }).lean();
    expect(runs.map(({ runId, state, reason }) => ({ runId, state, reason }))).toEqual([
      { runId: 'failed', state: 'failed', reason: 'insufficient_quota' },
      { runId: 'stopped', state: 'cancelled', reason: undefined },
    ]);
  });

  it('keeps one record across a pause and its resume, adding each turn’s tokens', async () => {
    await methods.startAgentKeyRun(identity('resp_paused', { background: true }), later());
    await methods.endAgentKeyRun(
      identity('resp_paused', { background: true }),
      { state: 'paused', endedAt: new Date(), inputTokens: 10, outputTokens: 5 },
      later(),
    );
    const resumed = identity('resp_paused', {
      background: true,
      startedAt: new Date('2026-12-11T11:00:00Z'),
    });
    await methods.startAgentKeyRun(resumed, later());
    const paused = await models.AgentKeyRun.findOne({ runId: 'resp_paused' }).lean();
    expect(paused?.state).toBe('running');
    expect(paused?.endedAt).toBeUndefined();
    await methods.endAgentKeyRun(
      resumed,
      { state: 'succeeded', endedAt: new Date(), inputTokens: 7, outputTokens: 3 },
      later(),
    );

    const runs = await models.AgentKeyRun.find({ runId: 'resp_paused' }).lean();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      state: 'succeeded',
      inputTokens: 17,
      outputTokens: 8,
      startedAt: new Date('2026-12-11T10:00:00Z'),
    });
  });

  it('leaves a final record as it ended when a late write arrives', async () => {
    await methods.startAgentKeyRun(identity('done'), later());
    await methods.endAgentKeyRun(
      identity('done'),
      { state: 'cancelled', endedAt: new Date() },
      later(),
    );
    await methods.startAgentKeyRun(identity('done'), later());
    await methods.endAgentKeyRun(
      identity('done'),
      { state: 'succeeded', endedAt: new Date(), inputTokens: 99 },
      later(),
    );

    const runs = await models.AgentKeyRun.find({ runId: 'done' }).lean();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ state: 'cancelled', inputTokens: 0 });
  });

  it('lets a retried attempt of a failed run record its success', async () => {
    await methods.startAgentKeyRun(identity('retried', { background: true }), later());
    await methods.endAgentKeyRun(
      identity('retried', { background: true }),
      { state: 'failed', reason: 'provider_error', endedAt: new Date(), inputTokens: 4 },
      later(),
    );
    await methods.startAgentKeyRun(identity('retried', { background: true }), later());
    await methods.endAgentKeyRun(
      identity('retried', { background: true }),
      { state: 'succeeded', endedAt: new Date(), inputTokens: 6, outputTokens: 2 },
      later(),
    );
    const [run] = await models.AgentKeyRun.find({ runId: 'retried' }).lean();
    expect(run).toMatchObject({ state: 'succeeded', inputTokens: 10, outputTokens: 2 });
    expect(run.reason).toBeUndefined();
  });

  it('drops an earlier failure reason when a retried event delivery, with no start, succeeds', async () => {
    const event = identity('evt_retry', { entry: 'events' });
    await methods.endAgentKeyRun(
      event,
      { state: 'failed', reason: 'run_failed', endedAt: new Date() },
      later(),
    );
    await methods.endAgentKeyRun(event, { state: 'succeeded', endedAt: new Date() }, later());

    const [run] = await models.AgentKeyRun.find({ runId: 'evt_retry' }).lean();
    expect(run.state).toBe('succeeded');
    expect(run.reason).toBeUndefined();
  });

  it('keeps the MCP servers a run went without, and drops them from a retry that needed none', async () => {
    const mcp = [{ server: 'docs', status: 'mcp_unavailable' as const, skipped: true as const }];
    await methods.startAgentKeyRun(identity('mcp'), later());
    await methods.endAgentKeyRun(
      identity('mcp'),
      { state: 'failed', reason: 'run_failed', endedAt: new Date(), mcp },
      later(),
    );
    let [run] = await models.AgentKeyRun.find({ runId: 'mcp' }).lean();
    expect(run.mcp).toEqual(mcp);

    await methods.startAgentKeyRun(identity('mcp'), later());
    await methods.endAgentKeyRun(
      identity('mcp'),
      { state: 'succeeded', endedAt: new Date() },
      later(),
    );
    [run] = await models.AgentKeyRun.find({ runId: 'mcp' }).lean();
    expect(run.state).toBe('succeeded');
    expect(run).not.toHaveProperty('mcp');
    expect(run.reason).toBeUndefined();
  });

  it('creates the record at the end when no start was written', async () => {
    await methods.endAgentKeyRun(
      identity('evt_1', { entry: 'events' }),
      { state: 'succeeded', endedAt: new Date(), inputTokens: 3, outputTokens: 2 },
      later(),
    );
    const runs = await methods.listAgentKeyRuns({ keyId: 'key-1' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ entry: 'events', state: 'succeeded', inputTokens: 3 });
  });

  it('lists a key’s runs newest first and only that owner’s', async () => {
    const other = new mongoose.Types.ObjectId().toString();
    await methods.startAgentKeyRun(identity('a', { startedAt: new Date('2026-12-01') }), later());
    await methods.startAgentKeyRun(identity('b', { startedAt: new Date('2026-12-02') }), later());
    await methods.startAgentKeyRun(identity('c', { user: other }), later());

    const mine = await methods.listAgentKeyRuns({ keyId: 'key-1', user });
    expect(mine.map((run) => run.runId)).toEqual(['b', 'a']);
  });

  it('indexes runs by key, by owner and by expiry', async () => {
    const indexes = await models.AgentKeyRun.collection.indexes();
    const keys = indexes.map((index) => index.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        { tenantId: 1, keyId: 1, startedAt: -1 },
        { tenantId: 1, user: 1, startedAt: -1 },
        { tenantId: 1, user: 1, runId: 1 },
        { expiresAt: 1 },
      ]),
    );
    expect(indexes.find((index) => index.key.expiresAt === 1)?.expireAfterSeconds).toBe(0);
  });
});

describe('spend records name the key of the run that spent them', () => {
  const tx = () => ({
    user: new mongoose.Types.ObjectId(),
    tokenType: 'prompt' as const,
    rawAmount: -10,
    tokenValue: -10,
  });

  it('stamps the key from the request context on bulk inserts and saves', async () => {
    await tenantStorage.run({ keyId: 'key-ctx' }, async () => {
      await models.Transaction.insertMany([tx(), tx()]);
      await models.Transaction.create(tx());
    });
    await models.Transaction.create(tx());

    const docs = await models.Transaction.find({}).lean();
    expect(docs.map((doc) => doc.keyId).sort()).toEqual([
      'key-ctx',
      'key-ctx',
      'key-ctx',
      undefined,
    ]);
  });

  it('adds the run’s prompt and completion spend to its token tally', async () => {
    const keySpend = { inputTokens: 0, outputTokens: 0 };
    await tenantStorage.run({ keyId: 'key-ctx', keySpend }, async () => {
      await models.Transaction.insertMany([
        { ...tx(), rawAmount: -100 },
        { ...tx(), tokenType: 'completion', rawAmount: -30 },
        { ...tx(), tokenType: 'credits', rawAmount: -5 },
        { ...tx(), rawAmount: -50, keyId: 'other-key' },
      ]);
      await models.Transaction.create({ ...tx(), tokenType: 'completion', rawAmount: -7 });
    });
    expect(keySpend).toEqual({ inputTokens: 100, outputTokens: 37 });
  });

  it('keeps a key the writer set itself', async () => {
    await tenantStorage.run({ keyId: 'key-ctx' }, () =>
      models.Transaction.insertMany([{ ...tx(), keyId: 'key-own' }]),
    );
    const [doc] = await models.Transaction.find({}).lean();
    expect(doc.keyId).toBe('key-own');
  });

  it('indexes spend by key so it can be summed', async () => {
    const indexes = await models.Transaction.collection.indexes();
    const byKey = indexes.find((index) => index.key.keyId === 1);
    expect(byKey?.key).toEqual({ tenantId: 1, keyId: 1, createdAt: -1 });
    expect(byKey?.partialFilterExpression).toEqual({ keyId: { $exists: true } });
  });
});
