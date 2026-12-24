import mongoose from 'mongoose';
import { createMethods } from '.';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { ChannelRunRecord } from '~/models/channelRun';
import type { ChannelRunStorage } from './channelRun';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createChannelRunStorage } from './channelRun';
import { createResponseStorage } from './response';
import { createModels } from '~/models';

const QUESTION = 'what did we earn in May';
const ANSWER = 'forty-two in total';
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const tenantId = 'deletion-test';
const userId = 'asker';

let mongo: MongoMemoryReplSet;
let storage: ChannelRunStorage;
let methods: ReturnType<typeof createMethods>;
let clock: number;
const scoped = (work: () => Promise<void>) => () => tenantStorage.run({ tenantId }, work);

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  storage = createChannelRunStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  clock = 1000;
  await runAsSystem(async () => {
    for (const name of [
      'Message',
      'ChannelRun',
      'ChannelLane',
      'AgentChannel',
      'ChannelScope',
      'Conversation',
      'ResponseScope',
      'StoredResponse',
    ])
      await mongoose.models[name].deleteMany({});
    await methods.createAgentChannel({
      tenantId,
      channelId: 'channel',
      agentId: 'agent',
      createdBy: 'channel-owner',
      type: 'slack',
      status: 'active',
      credentialMode: 'shared',
      revision: 'revision',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1' },
    });
  });
});

const message = (eventId: string, actor = userId) => ({
  tenantId,
  channelId: 'channel',
  agentId: 'agent',
  principal: { userId: actor, channelRevision: 'revision' },
  admission: {
    eventId,
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1',
    externalMessageKey: `C1:${eventId}`,
    actor: { teamId: 'T1', appId: 'A1', externalUserId: actor },
    input: QUESTION,
  },
});
const fence = ({ runId, leaseOwner, leaseEpoch }: ChannelRunRecord) => ({
  runId,
  owner: leaseOwner ?? '',
  epoch: leaseEpoch,
});
const read = async ({ runId }: ChannelRunRecord): Promise<ChannelRunRecord> => {
  const run = await storage.read(tenantId, 'channel', runId);
  if (!run) throw new Error('The run is gone');
  return run;
};
async function claim(): Promise<ChannelRunRecord> {
  clock += 1;
  const run = await storage.claim(tenantId, 'channel', `worker-${clock}`, clock, 1000);
  if (!run) throw new Error('Nothing to work on');
  return run;
}
const prepare = (run: ChannelRunRecord) => storage.prepareExecution(tenantId, fence(run), clock);

/** Stores the response as the API does, in the conversation that the run continues. */
async function respond(run: ChannelRunRecord): Promise<ChannelRunRecord> {
  const { execution, principal, agentId, admission } = await read(run);
  const { parentMessageId = NO_PARENT, conversationId = '' } = execution ?? {};
  const responseId = `resp_${run.runId}`;
  const reserved = await createResponseStorage(mongoose).reserve({
    tenantId,
    userId: principal.userId,
    agentId,
    responseId,
    conversationId,
    parentMessageId,
    requestKey: `channel:${run.runId}`,
    sourceKeyId: execution?.apiKeyId,
    fingerprint: run.runId,
    requestJSON: JSON.stringify({
      model: agentId,
      input: admission.input,
      background: true,
      store: true,
      ...(parentMessageId === NO_PARENT ? {} : { previous_response_id: parentMessageId }),
    }),
  });
  if (!reserved.ok) throw new Error(reserved.code);
  await mongoose.models.Conversation.updateOne(
    { conversationId, user: principal.userId },
    { $setOnInsert: { endpoint: 'agents', tenantId } },
    { upsert: true },
  );
  return storage.bindResponse(tenantId, fence(run), responseId, clock);
}
async function plan(run: ChannelRunRecord): Promise<void> {
  const held = fence(run);
  const { execution, principal } = await read(run);
  await mongoose.models.Message.create({
    tenantId,
    user: principal.userId,
    messageId: execution?.responseId,
    conversationId: execution?.conversationId,
    text: ANSWER,
    finish_reason: 'stop',
  });
  const snapshot = { status: 'completed' as const, text: ANSWER, elapsedMs: 1 };
  await storage.saveSnapshot(
    tenantId,
    held,
    { ...snapshot, responseId: execution?.responseId },
    clock,
  );
  const part = { operationId: 'part', kind: 'message' as const, required: true, text: ANSWER };
  await storage.savePlan(
    tenantId,
    held,
    { revision: 'plan', rendererVersion: 'test', parts: [part] },
    clock,
  );
}
async function deliver(run: ChannelRunRecord): Promise<ChannelRunRecord> {
  const held = fence(run);
  await storage.beginDelivery(tenantId, held, 'part', clock);
  await storage.settleDelivery(
    tenantId,
    held,
    {
      operationId: 'part',
      attempts: 1,
      outcome: 'confirmed',
      externalMessageKey: `C1:${run.runId}`,
    },
    clock,
  );
  return storage.commitDelivery(tenantId, held, clock);
}
/** One question and its answer, from Slack and back. */
async function exchange(eventId: string, actor = userId): Promise<ChannelRunRecord> {
  await storage.admit(message(eventId, actor), clock);
  const run = await claim();
  await prepare(run);
  await respond(run);
  await plan(run);
  return deliver(run);
}
const remove = (run: ChannelRunRecord) =>
  methods.deleteConvos(run.principal.userId, { conversationId: run.execution?.conversationId });
const texts = async (run: ChannelRunRecord) => {
  const stored = JSON.stringify(await read(run));
  return [QUESTION, ANSWER].filter((text) => stored.includes(text));
};

it(
  'removes the question and the answer of a deleted chat, and of no other',
  scoped(async () => {
    const deleted = await exchange('one');
    const followUp = await exchange('two');
    const kept = await exchange('other', 'somebody-else');
    expect(followUp.execution?.conversationId).toBe(deleted.execution?.conversationId);
    expect(await texts(deleted)).toEqual([QUESTION, ANSWER]);

    await remove(deleted);

    expect(await texts(deleted)).toEqual([]);
    expect(await texts(followUp)).toEqual([]);
    expect(await texts(kept)).toEqual([QUESTION, ANSWER]);
    expect(await read(deleted)).toMatchObject({ state: 'delivered' });
  }),
);

it.each([['while the answer is written'], ['after the answer was sent']])(
  'removes the thread and the files that came with a question, %s',
  scoped(async () => {
    const asked = message('one');
    const file = {
      externalFileId: 'F1',
      filename: 'salaries.csv',
      mediaType: 'text/csv',
      bytes: 9,
    };
    const files = [{ ...file, downloadUrl: 'https://files.slack.com/salaries.csv' }];
    await storage.admit({ ...asked, admission: { ...asked.admission, files } }, clock);
    const run = await claim();
    await storage.recordInboundFile(
      tenantId,
      fence(run),
      { kind: 'ingested', file: { ...file, kind: 'text', inlineText: 'ann,100' } },
      clock,
    );
    const { execution } = await storage.prepareExecution(tenantId, fence(run), clock, {
      threadContext: 'Ann: the numbers are attached',
      viewedChannelId: 'C2',
      timezone: 'Asia/Tokyo',
    });
    await mongoose.models.Conversation.create({
      tenantId,
      user: userId,
      endpoint: 'agents',
      conversationId: execution?.conversationId,
    });
    const left = async () => {
      const stored = JSON.stringify(await read(run));
      return ['salaries', 'ann,100', 'Ann:', '"C2"', 'Asia/Tokyo'].filter((text) =>
        stored.includes(text),
      );
    };
    expect(await left()).toHaveLength(5);
    const stored = { text: ANSWER };
    if (expect.getState().currentTestName?.includes('was sent')) {
      await mongoose.models.ChannelRun.updateOne(
        { runId: run.runId },
        { $set: { state: 'delivered', snapshot: stored } },
      );
    } else {
      await mongoose.models.ChannelRun.updateOne(
        { runId: run.runId },
        { $set: { 'execution.responseId': 'resp_one', snapshot: stored } },
      );
    }

    await remove(await read(run));

    expect(await left()).toEqual([]);
    expect(await texts(run)).toEqual([]);
  }),
);

it(
  'starts a new conversation for the next message after the chat was deleted',
  scoped(async () => {
    const first = await exchange('one');
    await remove(first);

    const next = await exchange('two');

    expect(next.state).toBe('delivered');
    expect(next.execution?.parentMessageId).toBe(NO_PARENT);
    expect(next.execution?.conversationId).not.toBe(first.execution?.conversationId);
    const third = await exchange('three');
    expect(third.execution).toMatchObject({
      conversationId: next.execution?.conversationId,
      parentMessageId: next.execution?.responseId,
    });
  }),
);

it(
  'starts a new conversation when only the last answer was deleted',
  scoped(async () => {
    const first = await exchange('one');
    await methods.deleteMessages({ user: userId, messageId: first.execution?.responseId });

    expect((await exchange('two')).execution?.parentMessageId).toBe(NO_PARENT);
  }),
);

it(
  'lets go of a chat that is deleted before the next run could ask',
  scoped(async () => {
    const first = await exchange('one');
    await storage.admit(message('two'), clock);
    const waiting = await claim();
    expect((await prepare(waiting)).execution).toMatchObject({
      parentMessageId: first.execution?.responseId,
    });

    await remove(first);

    const fresh = await prepare(waiting);
    expect(fresh.execution?.parentMessageId).toBe(NO_PARENT);
    expect(fresh.admission.input).toBe(QUESTION);
    await respond(waiting);
    await plan(waiting);
    expect((await deliver(waiting)).state).toBe('delivered');
  }),
);

it(
  'keeps the parent of a run whose response is already stored',
  scoped(async () => {
    const first = await exchange('one');
    await storage.admit(message('two'), clock);
    const run = await claim();
    const { execution } = await prepare(run);
    await respond(run);
    await mongoose.models.ChannelRun.updateOne(
      { runId: run.runId },
      { $unset: { 'execution.responseId': 1 } },
    );
    await methods.deleteMessages({ user: userId, messageId: first.execution?.responseId });

    expect((await prepare(run)).execution?.parentMessageId).toBe(execution?.parentMessageId);
  }),
);

it(
  'stops a run whose chat is deleted while it works, and frees the thread',
  scoped(async () => {
    await storage.admit(message('one'), clock);
    const run = await claim();
    await prepare(run);
    await storage.attachResponseCredential(
      tenantId,
      fence(run),
      { apiKeyId: 'key', encryptedApiKey: 'secret' },
      clock,
    );
    const working = await respond(await read(run));
    await storage.saveSnapshot(
      tenantId,
      fence(run),
      { status: 'running', text: ANSWER, elapsedMs: 1 },
      clock,
    );
    await storage.admit(message('two'), clock);

    await remove(working);

    expect(await texts(run)).toEqual([]);
    await expect(storage.renew(tenantId, fence(run), clock, 1000)).resolves.toBe(false);
    const again = await claim();
    expect(again.runId).toBe(run.runId);
    await prepare(again);
    // What the server answers a worker that asks for the response of a run that never started.
    const settled = await storage.finishUnstartedResponse(tenantId, fence(again), clock);
    expect(settled).toMatchObject({ state: 'delivering', snapshot: { status: 'cancelled' } });
    const part = {
      operationId: 'part',
      kind: 'message' as const,
      required: true,
      text: 'Cancelled',
    };
    await storage.savePlan(
      tenantId,
      fence(again),
      { revision: 'plan', rendererVersion: 'test', parts: [part] },
      clock,
    );
    expect((await deliver(again)).state).toBe('cancelled');

    const next = await claim();
    expect(next.admission.eventId).toBe('two');
    expect((await prepare(next)).execution?.parentMessageId).toBe(NO_PARENT);
  }),
);

it(
  'finishes an answer that is being sent, and then keeps nothing of it',
  scoped(async () => {
    await storage.admit(message('one'), clock);
    const run = await claim();
    await prepare(run);
    const bound = await respond(run);
    await plan(run);

    await remove(bound);

    const ended = await deliver(run);
    expect(ended.state).toBe('delivered');
    expect(JSON.stringify(ended)).not.toContain(ANSWER);
    expect(await texts(run)).toEqual([]);
  }),
);

it(
  'keeps nothing of a run that loses its authority after the chat was deleted',
  scoped(async () => {
    await storage.admit(message('one'), clock);
    const run = await claim();
    await prepare(run);
    const bound = await respond(run);
    await plan(run);
    await remove(bound);

    await storage.markAuthorityLost(tenantId, fence(run), clock);
    await storage.finishAuthorityLost(tenantId, fence(run), clock);

    expect((await read(run)).state).toBe('cancelled');
    expect(await texts(run)).toEqual([]);
  }),
);

it(
  'still recognizes a message that comes a second time, and answers it only once',
  scoped(async () => {
    const first = await exchange('one');
    await remove(first);

    expect(await storage.admit(message('one'), clock)).toMatchObject({
      duplicate: true,
      run: { runId: first.runId },
    });
    const changed = message('one');
    changed.admission.input = 'something else';
    await expect(storage.admit(changed, clock)).rejects.toMatchObject({ code: 'event_conflict' });
    expect(await texts(first)).toEqual([]);
  }),
);
