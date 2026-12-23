import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { ResponseTaskOwner, ResponseTasks } from './responseTasks';
import type { ResponseStorage } from './response';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { createResponseTasks } from './responseTasks';
import { closeResponseScopes } from './responseScope';
import { createResponseStorage } from './response';
import { createModels } from '~/models';

let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
let tasks: ResponseTasks;
let count = 0;

const owner: ResponseTaskOwner = {
  userId: 'owner',
  tenantId: 'tenant-a',
  sourceKeyId: 'key-a',
  agentId: 'agent-a',
};

/** Stores a response, and says when it was last written. */
async function add(
  overrides: Partial<ResponseTaskOwner> = {},
  { requestKey = `a2a:${++count}`, conversationId = 'context', at = ++count } = {},
): Promise<string> {
  const whose = { ...owner, ...overrides };
  const responseId = `resp_${++count}`;
  await tenantStorage.run({ tenantId: whose.tenantId }, async () => {
    const result = await storage.reserve({
      ...whose,
      responseId,
      requestKey,
      conversationId,
      fingerprint: requestKey,
      parentMessageId: 'root',
      requestJSON: '{"input":"Hello"}',
    });
    if (!result.ok) throw new Error('The response was not stored');
  });
  await runAsSystem(async () =>
    mongoose.models.StoredResponse.updateOne(
      { responseId },
      { $set: { updatedAt: new Date(at) } },
      { timestamps: false },
    ),
  );
  return responseId;
}

const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: 'tenant-a' }, work);
const idsOf = (records: { responseId: string }[]) => records.map(({ responseId }) => responseId);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  storage = createResponseStorage(mongoose);
  tasks = createResponseTasks(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(() =>
  runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope.deleteMany({});
  }),
);

it('finds a task only for its own key, owner, tenant and agent', async () => {
  const own = await add();
  await add({ sourceKeyId: 'key-b' });
  await add({ agentId: 'agent-b' });
  await add({ userId: 'other' });
  await add({ tenantId: 'tenant-b' });
  await add({}, { requestKey: 'request-of-the-responses-api' });
  await add({}, { requestKey: 'channel:slack' });
  await scoped(async () => {
    expect(idsOf(await tasks.list(owner, {}, { limit: 10 }))).toEqual([own]);
    expect(await tasks.count(owner, {})).toBe(1);
    expect((await tasks.find(owner, { responseId: own }))?.responseId).toBe(own);
    for (const stranger of [{ sourceKeyId: 'key-c' }, { agentId: 'agent-c' }, { userId: 'nobody' }])
      expect(await tasks.find({ ...owner, ...stranger }, { responseId: own })).toBeNull();
    await expect(
      tasks.find({ ...owner, tenantId: 'tenant-b' }, { responseId: own }),
    ).rejects.toThrow('tenant');
  });
});

it('does not find a response of another kind, also when its request key is asked for', async () => {
  await add({}, { requestKey: 'channel:slack' });
  await scoped(async () => {
    expect(await tasks.find(owner, { requestKey: 'channel:slack' })).toBeNull();
  });
});

it('pages from the last written to the first, also through tasks written at one time', async () => {
  const written: string[] = [];
  for (const at of [10, 20, 20, 20, 30]) written.push(await add({}, { at }));
  await scoped(async () => {
    const all = idsOf(await tasks.list(owner, {}, { limit: 10 }));
    expect(all[0]).toBe(written[4]);
    expect(all[4]).toBe(written[0]);
    const paged: string[] = [];
    let after;
    for (;;) {
      const page = await tasks.list(owner, {}, { limit: 2, after });
      if (page.length === 0) break;
      paged.push(...idsOf(page));
      after = page[page.length - 1];
    }
    expect(paged).toEqual(all);
  });
});

it('narrows by context, state and time', async () => {
  const early = await add({}, { at: 1000 });
  const late = await add({}, { at: 2000, conversationId: 'another' });
  await scoped(async () => {
    const list = async (filter: Parameters<ResponseTasks['list']>[1]) =>
      idsOf(await tasks.list(owner, filter, { limit: 10 }));
    expect(await list({ conversationId: 'context' })).toEqual([early]);
    expect(await list({ updatedAfter: new Date(2000) })).toEqual([late]);
    expect(await list({ statuses: ['queued'] })).toEqual([late, early]);
    expect(await list({ statuses: [] })).toEqual([]);
  });
});

it('leaves out a conversation that is being deleted', async () => {
  const gone = await add({}, { conversationId: 'closing' });
  const kept = await add();
  await scoped(async () => {
    await closeResponseScopes(mongoose, owner, ['closing']);
    expect(idsOf(await tasks.list(owner, {}, { limit: 10 }))).toEqual([kept]);
    expect(await tasks.find(owner, { responseId: gone })).toBeNull();
  });
});

it('reads tasks from an index that holds nothing but them', async () => {
  await runAsSystem(async () => mongoose.models.StoredResponse.createIndexes());
  await add();
  const explained = await scoped(async () =>
    mongoose.models.StoredResponse.find({
      ...owner,
      requestKey: { $gte: 'a2a:', $lt: 'a2a;' },
    })
      .sort({ updatedAt: -1, responseId: -1 })
      .explain('queryPlanner'),
  );
  const plan = JSON.stringify(explained);
  expect(plan).toContain('updatedAt_-1_responseId_-1');
  expect(plan).toContain('"isPartial":true');
});

it('names the files of answers, each only to its owner', async () => {
  const save = (messageId: string, user: string, attachments?: unknown[]) =>
    mongoose.models.Message.create({
      user,
      messageId,
      attachments,
      conversationId: 'files',
      isCreatedByUser: false,
      tenantId: 'tenant-a',
    });
  const files = await scoped(async () => {
    await save('made', 'owner', [
      { filename: 'a.csv', filepath: '/secret' },
      { filename: 'a.csv' },
      { type: 'file_search' },
    ]);
    await save('none', 'owner');
    await save('foreign', 'somebody', [{ filename: 'b.csv' }]);
    return tasks.files(owner, ['made', 'none', 'foreign', 'missing']);
  });
  expect(files).toEqual(
    new Map([
      ['made', ['a.csv']],
      ['none', []],
    ]),
  );
});
