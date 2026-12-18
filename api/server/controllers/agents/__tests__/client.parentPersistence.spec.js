const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { EModelEndpoint } = require('librechat-data-provider');
const { AIMessage, HumanMessage } = require('@librechat/agents/langchain/messages');
const { createModels, tenantStorage } = require('@librechat/data-schemas');
const {
  getMCPRequestContext,
  cleanupMCPRequestContextForReq,
  SubagentThreadTaskStore,
  buildSubagentThreadTaskConfig,
} = require('@librechat/api');
const AgentClient = require('~/server/controllers/agents/client');
const db = require('~/models');

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

afterEach(() => jest.restoreAllMocks());

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(['delayed', 'failed', 'existing', 'other owner', 'other tenant'])(
  'gates a request-scoped child on the parent conversation: %s',
  async (mode) => {
    const userId = new mongoose.Types.ObjectId().toString();
    const tenantId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const otherOwner = mode === 'other owner';
    const otherTenant = mode === 'other tenant';
    const existing = mode === 'existing' || otherOwner || otherTenant;
    const fail = mode !== 'delayed';
    return tenantStorage.run({ userId, tenantId }, async () => {
      const resolvedConversation = existing
        ? await tenantStorage.run(
            { userId, tenantId: otherTenant ? new mongoose.Types.ObjectId().toString() : tenantId },
            () =>
              db.saveConvo(
                { userId: otherOwner ? new mongoose.Types.ObjectId().toString() : userId },
                { conversationId, endpoint: EModelEndpoint.agents },
              ),
          )
        : null;
      const upserting = deferred();
      const release = deferred();
      const { findOneAndUpdate } = mongoose.models.Conversation.collection;
      jest
        .spyOn(mongoose.models.Conversation.collection, 'findOneAndUpdate')
        .mockImplementation(async function (filter, update, options) {
          // The fixed-schedule claim also writes this row, but does not attach the message.
          if (
            filter.conversationId === conversationId &&
            filter.user === userId &&
            update.$addToSet?.messages?.$each?.length > 0
          ) {
            upserting.resolve();
            await release.promise;
            if (fail) throw new Error('Injected parent conversation write failure');
          }
          return findOneAndUpdate.call(this, filter, update, options);
        });

      const req = {
        user: { id: userId, tenantId },
        body: { conversationId },
        resolvedConversation,
      };
      const context = getMCPRequestContext(req);
      const getConvo = jest.fn(db.getConvo);
      const store = new SubagentThreadTaskStore({ ...db, getConvo });
      const { scopeId, store: adapter } = buildSubagentThreadTaskConfig(
        store,
        { userId, tenantId, parentConversationId: conversationId },
        { requestScopedConnections: context, completionWakeups: false },
      );
      const client = new AgentClient({
        endpoint: EModelEndpoint.agents,
        agent: { id: 'parent-agent', model_parameters: { model: 'test-model' } },
        req,
        resendFiles: false,
        subagentTasks: { store: adapter, scopeId },
      });
      const run = jest.fn(async () => ({
        content: 'Child result',
        messages: [new HumanMessage('Child input'), new AIMessage('Child result')],
      }));
      let persistence;
      let task;
      jest.spyOn(client, 'buildMessages').mockResolvedValue({ prompt: [] });
      jest.spyOn(client, 'sendCompletion').mockImplementation(async () => {
        await upserting.promise;
        task = adapter.start({
          scopeId,
          idempotencyKey: randomUUID(),
          parentRunId: randomUUID(),
          parentToolCallId: randomUUID(),
          subagentKind: 'agent',
          subagentType: 'child-agent',
          input: 'Child input',
          run,
        }).task;
        return { completion: 'Parent reply' };
      });
      const sent = client.sendMessage('Start parent', {
        user: userId,
        conversationId,
        getReqData: (data) => {
          persistence ??= data.userMessagePromise;
        },
        beforeResponsePersistence: () => false,
      });
      let lookupBeforeWrite;
      try {
        await Promise.race([
          upserting.promise,
          sent.then(() => {
            throw new Error('Parent turn ended before the conversation write');
          }),
        ]);
        // The detached execution gets a turn while the upsert is still held.
        await new Promise(setImmediate);
        lookupBeforeWrite = getConvo.mock.calls.length > 0;
      } finally {
        release.resolve();
        await sent;
      }
      try {
        const saved = await persistence;
        expect(saved.message).toMatchObject({ conversationId, user: userId });
        if (fail) {
          expect(saved.conversation).toEqual({ message: 'Error saving conversation' });
        } else {
          expect(saved.conversation).toMatchObject({ conversationId, user: userId, tenantId });
          await expect(db.getConvo(userId, conversationId)).resolves.toMatchObject({
            conversationId,
            user: userId,
            tenantId,
            messages: expect.arrayContaining([saved.message._id]),
          });
        }
        const expected = mode === 'delayed' || mode === 'existing' ? 'completed' : 'error';
        for (
          let attempt = 0;
          attempt < 200 && adapter.get(scopeId, task.taskId)?.status === 'running';
          attempt++
        ) {
          await new Promise((done) => setTimeout(done, 10));
        }
        expect(adapter.get(scopeId, task.taskId)?.status).toBe(expected);
        expect(run).toHaveBeenCalledTimes(expected === 'completed' ? 1 : 0);
        expect(lookupBeforeWrite).toBe(false);
        if (expected === 'error') expect(getConvo).not.toHaveBeenCalled();
        else expect(getConvo).toHaveBeenCalledWith(userId, conversationId);
        expect(Boolean(await db.getConvo(userId, task.threadId))).toBe(expected === 'completed');
      } finally {
        await cleanupMCPRequestContextForReq(req);
        store.destroyActivityStream();
      }
    });
  },
);
