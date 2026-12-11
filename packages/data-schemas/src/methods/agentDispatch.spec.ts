import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createAgentDispatchReceipts } from './agentDispatch';

describe('agent dispatch receipts', () => {
  let mongo: MongoMemoryServer;
  let client: MongoClient;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    client = await MongoClient.connect(mongo.getUri());
  });
  afterAll(async () => {
    await client?.close();
    await mongo?.stop();
  });

  it('serializes competing owners and persists the exact start and terminal generation', async () => {
    const db = client.db('agent_dispatch');
    const owners = [createAgentDispatchReceipts(db), createAgentDispatchReceipts(db)];
    const key = { runId: 'run', binding: 'bound', expiresAt: new Date(Date.now() + 60000) };
    const inserted = await Promise.all(owners.map((owner) => owner.insert(key, 'admitted')));
    expect(inserted.sort()).toEqual([false, true]);
    const attempt = { runId: key.runId, createdAt: 1, providerExecutionId: 'winner' };
    const [a, b] = owners;
    expect(
      await a.advance(key, 'admitted', { phase: 'terminal', attempt, outcome: 'complete' }),
    ).toBe(false);
    expect(
      await a.advance(key, 'admitted', {
        phase: 'started',
        attempt: { ...attempt, runId: 'wrong' },
      }),
    ).toBe(false);
    expect(await a.advance(key, 'admitted', { phase: 'started', attempt })).toBe(true);
    expect(await b.advance(key, 'admitted', { phase: 'rejected' })).toBe(false);
    const terminal = { phase: 'terminal', attempt, outcome: 'complete' } as const;
    expect(await b.advance(key, { ...attempt, providerExecutionId: 'other' }, terminal)).toBe(
      false,
    );
    expect(await b.advance(key, { ...attempt, createdAt: 2 }, terminal)).toBe(false);
    expect(await b.advance(key, attempt, terminal)).toBe(true);
    expect(await a.read(key)).toEqual(terminal);
    const other = { ...key, binding: 'other' };
    expect(await b.read(other)).toBeUndefined();
    expect(await b.insert(other, 'rejected')).toBe(false);
    await a.ready();
    expect(await db.collection('agentDispatchReceipts').indexes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
  });
});
