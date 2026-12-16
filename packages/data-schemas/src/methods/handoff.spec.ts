import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { HandoffIntent, HandoffStore } from './handoff';
import { tenantStorage } from '~/config/tenantContext';
import { createHandoffStore } from './handoff';

const scope = { userId: 'owner', tenantId: 'tenant' };
const intent = () => ({
  selection: {
    conversationId: 'source',
    anchor: 'tip',
    lineage: ['root', 'tip'],
    transcript: 'a'.repeat(64),
  },
  targetAgent: 'target',
  inputDigest: 'digest',
  expiresAt: new Date(Date.now() + 60_000),
});
const fact = {
  status: 'copied' as const,
  conversationId: 'copy',
  anchor: { sourceMessageId: 'tip', messageId: 'mapped' },
};
const turn = {
  agentId: 'target',
  conversationId: 'copy',
  parentMessageId: 'mapped',
  clientRequestId: 'turn',
  userMessageId: 'user-message',
  responseMessageId: 'response-message',
  generationId: 'stream',
  generationCreatedAt: 123,
};

let mongo: MongoMemoryServer;
let clients: MongoClient[];
let store: HandoffStore;
let peer: HandoffStore;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  clients = await Promise.all([0, 1].map(() => new MongoClient(mongo.getUri()).connect()));
  [store, peer] = await Promise.all(clients.map((client) => createHandoffStore(client.db())));
}, 30_000);

afterAll(async () => {
  await Promise.all(clients?.map((client) => client.close()) ?? []);
  await mongo?.stop();
});

async function copy(id: string) {
  const claim = await store.claim(scope, id);
  if (claim == null) throw new Error('Missing copy claim');
  expect(await store.record(scope, id, claim, fact)).toBe(true);
}

it('binds only a live owner intent with a fork fact and the exact resolved turn', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const { id } = await store.issue(scope, draft);
    await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
    await copy(id);
    await expect(store.bind(scope, id, 'other input', turn)).resolves.toBe(false);
    for (const candidate of [
      { ...turn, agentId: 'substitute' },
      { ...turn, conversationId: 'source' },
      { ...turn, parentMessageId: 'tip' },
      { ...turn, clientRequestId: '' },
      { ...turn, userMessageId: '' },
      { ...turn, responseMessageId: '' },
      { ...turn, generationId: '' },
      { ...turn, generationCreatedAt: -1 },
    ]) {
      await expect(store.bind(scope, id, draft.inputDigest, candidate)).resolves.toBe(false);
    }
    for (const other of [
      { ...scope, userId: 'other' },
      { ...scope, tenantId: 'other' },
    ]) {
      await tenantStorage.run(other, async () => {
        await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
        await expect(store.bind(other, id, draft.inputDigest, turn)).resolves.toBe(false);
      });
    }
    const clock = jest.spyOn(Date, 'now').mockReturnValue(draft.expiresAt.getTime());
    try {
      await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
    } finally {
      clock.mockRestore();
    }
  }));

it('grants exactly one concurrent caller, and never grants again after settlement', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const { id } = await store.issue(scope, draft);
    await copy(id);
    const outcome = await Promise.all([
      store.bind(scope, id, draft.inputDigest, turn),
      peer.bind(scope, id, draft.inputDigest, turn),
    ]);
    expect(outcome.filter(Boolean)).toHaveLength(1);
    await expect(peer.read(scope, id)).resolves.toMatchObject({
      fact,
      admission: { turn, status: 'bound' },
    });
    await expect(peer.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
    await expect(store.settle(scope, id, turn)).resolves.toBe(true);
    await expect(peer.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
    await expect(peer.read(scope, id)).resolves.toMatchObject({
      fact,
      admission: { turn, status: 'settled' },
    });
  }));

it('does not grant a retry when a committed binding acknowledgment is lost', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const { id } = await store.issue(scope, draft);
    await copy(id);
    const candidate = {
      ...turn,
      approvals: ['inherited'],
      credentials: 'inherited',
      job: 'inherited',
    };
    const bind = async () => {
      await store.bind(scope, id, draft.inputDigest, candidate);
      throw new Error('reply lost');
    };
    await expect(bind()).rejects.toThrow('reply lost');
    await expect(peer.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
    const entry = await peer.read(scope, id);
    expect(entry?.admission).toEqual({ turn, status: 'bound' });
  }));

it('settles only the original bound generation and does not treat a fork fact as admission', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const { id } = await store.issue(scope, draft);
    await copy(id);
    await expect(peer.settle(scope, id, turn)).resolves.toBe(false);
    await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(true);
    for (const [key, value] of Object.entries(turn)) {
      const replacement = typeof value === 'number' ? value + 1 : value + '-other';
      await expect(peer.settle(scope, id, { ...turn, [key]: replacement })).resolves.toBe(false);
    }
    const other = { ...scope, tenantId: 'other' };
    await tenantStorage.run(other, async () => {
      await expect(peer.settle(other, id, turn)).resolves.toBe(false);
      await expect(peer.settle(scope, id, turn)).resolves.toBe(false);
    });
    const results = await Promise.all([
      store.settle(scope, id, turn),
      peer.settle(scope, id, turn),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  }));

const WEEK = 7 * 24 * 60 * 60_000;
const at = async <T>(time: number, run: () => Promise<T>): Promise<T> => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(time);
  try {
    return await run();
  } finally {
    clock.mockRestore();
  }
};
const collection = () =>
  clients[0].db().collection<{ _id: string; intent: HandoffIntent }>('session_handoffs');

it('keeps the receipt of a copy for a week after it stops being confirmable', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const late = draft.expiresAt.getTime() + 60_000;
    const started = await store.issue(scope, draft);
    const copied = await store.issue(scope, draft);
    const proposed = await store.issue(scope, draft);
    const before = Date.now();
    await copy(started.id);
    await copy(copied.id);
    await expect(store.bind(scope, started.id, draft.inputDigest, turn)).resolves.toBe(true);

    await at(late, async () => {
      await expect(peer.read(scope, started.id)).resolves.toEqual({
        intent: draft,
        fact,
        admission: { turn, status: 'bound' },
      });
      await expect(peer.settle(scope, started.id, turn)).resolves.toBe(true);
      await expect(peer.read(scope, started.id)).resolves.toMatchObject({
        admission: { status: 'settled' },
      });
      await expect(peer.bind(scope, copied.id, draft.inputDigest, turn)).resolves.toBe(false);
      await expect(peer.read(scope, proposed.id)).resolves.toBeNull();
      await expect(peer.claim(scope, proposed.id)).resolves.toBeNull();
    });

    const removal = async (id: string) =>
      (await collection().findOne({ _id: id }))?.intent.expiresAt.getTime();
    expect(await removal(started.id)).toBeGreaterThanOrEqual(before + WEEK);
    expect(await removal(started.id)).toBeLessThanOrEqual(Date.now() + WEEK);
    expect(await removal(proposed.id)).toBe(draft.expiresAt.getTime());
  }));

it('confirms a proposal stored without a deadline only until it expires', () =>
  tenantStorage.run(scope, async () => {
    const draft = intent();
    const ids = [await store.issue(scope, draft), await store.issue(scope, draft)];
    const [{ id }, unclaimed] = ids;
    await collection().updateMany(
      { _id: { $in: ids.map((row) => row.id) } },
      { $unset: { deadline: '' } },
    );
    await copy(id);

    await expect(store.read(scope, id)).resolves.toEqual({ intent: draft, fact });
    await at(draft.expiresAt.getTime(), async () => {
      await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(false);
      await expect(store.read(scope, id)).resolves.toEqual({ intent: draft, fact });
      await expect(store.claim(scope, unclaimed.id)).resolves.toBeNull();
      await expect(store.read(scope, unclaimed.id)).resolves.toBeNull();
    });
    await expect(store.bind(scope, id, draft.inputDigest, turn)).resolves.toBe(true);
  }));
