import mongoose from 'mongoose';
import { createMethods } from '.';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Subscriptions } from './subscription';
import { createSubscriptions } from './subscription';
import { runAsSystem } from '~/config/tenantContext';
import { createModels } from '~/models';

const DB_SETUP_TIMEOUT_MS = 60_000;
const PARKED = new Date(Date.now() + 3_600_000);
const owner = new mongoose.Types.ObjectId();

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let subscriptions: Subscriptions;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  subscriptions = createSubscriptions(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

afterEach(async () => {
  await mongoose.models.AgentTriggerDelivery.deleteMany({});
});

const trigger = async (agentId = 'agent_1') =>
  subscriptions.create(String(owner), {
    connection: 'conn_1',
    agentId,
    events: ['github.pull_request_review.submitted'],
    target: 'new',
    prompt: 'Read the review.',
    actors: 'write',
    bots: false,
    enabled: true,
  });

/** A run of `source` in the queue, waiting for a free place unless said otherwise. */
const queue = async (deliveryKey: string, source: string, row: object = {}) =>
  mongoose.models.AgentTriggerDelivery.collection.insertOne({
    deliveryKey,
    user: owner,
    status: 'pending',
    availableAt: PARKED,
    envelope: {
      event: { source: { id: source } },
      target: { agentId: 'agent_1' },
      run: { metadata: { revision: 0 } },
    },
    wait: { by: PARKED, requeues: 0, parkedUntil: PARKED },
    ...row,
  });

/** Which of the waiting runs ended, and with what. */
const ended = async () => {
  const rows = await runAsSystem(async () =>
    mongoose.models.AgentTriggerDelivery.find({}).sort({ deliveryKey: 1 }).lean<
      Array<{
        deliveryKey: string;
        availableAt: Date;
        lastError?: { code: string; retryable: boolean };
      }>
    >(),
  );
  return rows.flatMap(({ deliveryKey, availableAt, lastError }) =>
    lastError?.retryable === false && availableAt <= new Date()
      ? [`${deliveryKey}:${lastError.code}`]
      : [],
  );
};

describe('runs that wait for a place', () => {
  it.each([
    [
      'edited',
      'START_CHANGED',
      (id: string) => subscriptions.update(id, String(owner), { prompt: 'Do more.' }),
    ],
    [
      'switched off',
      'START_OFF',
      (id: string) => subscriptions.update(id, String(owner), { enabled: false }),
    ],
    [
      'switched off after failures',
      'START_OFF',
      (id: string) => subscriptions.tally(id, String(owner), { key: 'run', failed: true }, 1),
    ],
    ['deleted', 'START_OFF', (id: string) => subscriptions.remove(id, String(owner))],
  ])('end when their trigger is %s, and no others', async (_what, code, change) => {
    const [mine, other] = [await trigger(), await trigger()];
    await queue('mine', mine.id);
    await queue('mine-tried', mine.id, { status: 'leased' });
    await queue('other', other.id);
    await change(mine.id);

    expect(await ended()).toEqual([`mine:${code}`]);
  });

  it.each([
    ['this edit', 1],
    ['a later one, saved before this cleanup ran', 2],
  ])('stay when they were queued for %s', async (_what, revision) => {
    const { id } = await trigger();
    const envelope = {
      event: { source: { id } },
      target: { agentId: 'agent_1' },
      run: { metadata: { revision } },
    };
    await queue('new', id, { envelope });
    await subscriptions.update(id, String(owner), { prompt: 'Do more.' });

    expect(await ended()).toEqual([]);
  });

  it('end when their API key is deleted', async () => {
    const key = await methods.createAgentApiKey({ userId: String(owner), name: 'mine' });
    await queue('mine', String(key.id));
    await queue('other', 'another-key');
    await methods.deleteAgentApiKey(String(key.id), String(owner));

    expect(await ended()).toEqual(['mine:API_KEY_GONE']);
  });

  it.each([
    ['their agent is deleted', () => methods.deleteAgent({ id: 'agent_1' })],
    ["their agent's owner is deleted", () => methods.deleteUserAgents(String(owner))],
  ])('end when %s', async (_what, remove) => {
    const provider = 'openAI';
    await methods.createAgent({ id: 'agent_1', provider, model: 'gpt', author: owner });
    await queue('mine', 'any-trigger');
    await queue('other', 'any-trigger', { envelope: { target: { agentId: 'agent_2' } } });
    await remove();

    expect(await ended()).toEqual(['mine:START_DENIED']);
  });

  it('do not hold back the change they would follow when the queue cannot be written', async () => {
    const { id } = await trigger();
    const write = jest
      .spyOn(mongoose.models.AgentTriggerDelivery, 'updateMany')
      .mockRejectedValueOnce(new Error('down'));

    await expect(subscriptions.remove(id, String(owner))).resolves.toBe(true);
    write.mockRestore();
  });
});
