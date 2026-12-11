import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createModels, createMethods, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { ChatCompletionResponse, ChatMessage } from './types';
import { ChatStorageError, createStoredChatReader, saveStoredChatCompletion } from './stored';

const user = '507f1f77bcf86cd799439011';
const stranger = '507f1f77bcf86cd799439012';
const tenant = 'chat-storage';
const scope = <T>(fn: () => Promise<T>) =>
  tenantStorage.run({ userId: user, tenantId: tenant }, fn);
const conversation = randomUUID();
const id = 'chatcmpl-local';
const response: ChatCompletionResponse = {
  id,
  model: 'agent',
  object: 'chat.completion',
  created: 1720000000,
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: 'A public answer',
        reasoning: 'public summary',
        tool_results: [
          { call_id: 'call_local', name: 'tool', arguments: '{}', output: 'known result' },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};
const input: ChatMessage[] = [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image_url', image_url: { url: 'https://files.invalid/image?token=hidden-source' } },
      {
        type: 'file',
        file: { filename: 'report.pdf', file_data: 'data:image/png;base64,private-bytes' },
      },
    ] as ChatMessage['content'],
  },
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      { type: 'function', id: 'call1', function: { name: 'lookup', arguments: '{"q":1}' } },
    ],
  },
  { role: 'tool', tool_call_id: 'call1', content: 'visible result' },
];
let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
const writer = () => ({
  getConvo: db.getConvo,
  reserveChatPublication: db.reserveChatPublication,
  acknowledgeChatPublication: db.acknowledgeChatPublication,
  renewChatPublication: db.renewChatPublication,
  reconcileChatPublication: db.reconcileChatPublication,
  saveConvo: db.saveConvo,
  saveMessage: db.saveMessage as Parameters<typeof saveStoredChatCompletion>[4]['saveMessage'],
  deleteMessages: db.deleteMessages,
});
function app(owner = user, domain = tenant) {
  const host = express();
  host.use((req, _res, next) => {
    Object.assign(req, { user: { id: owner, tenantId: domain } });
    tenantStorage.run({ userId: owner, tenantId: domain }, next);
  });
  const read = {
    getMessages: db.getMessages as Parameters<typeof createStoredChatReader>[0]['getMessages'],
    getConvo: db.getConvo,
  };
  host.get('/:id', createStoredChatReader(read));
  host.get('/:id/messages', createStoredChatReader(read, true));
  return request(host);
}
const req = { user: { id: user } };
beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.Message.deleteMany({});
    await mongoose.models.Conversation.deleteMany({});
    await mongoose.connection.collection('chatpublicationrepairs').deleteMany({});
  });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
it('shares one repair-index build across concurrent workers and retries a busy collection', async () => {
  const methods = createMethods(mongoose);
  const pending = mongoose.connection.collection('chatpublicationrepairs');
  const createIndex = jest
    .spyOn(pending, 'createIndex')
    .mockRejectedValueOnce(Object.assign(new Error('index build in progress'), { code: 40333 }));
  try {
    await Promise.all([methods.repairChatPublications(1), methods.repairChatPublications(1)]);
    expect(createIndex.mock.calls).toEqual([[{ checkAfter: 1 }], [{ checkAfter: 1 }]]);
    const index = (await pending.indexes()).find((index) => index.name === 'checkAfter_1');
    expect(index?.key).toEqual({ checkAfter: 1 });
    expect(index?.unique).toBeUndefined();
    expect(index?.expireAfterSeconds).toBeUndefined();
  } finally {
    createIndex.mockRestore();
  }
}, 30_000);

it('stores only canonical admitted content and keeps routing metadata outside ordinary reads', async () => {
  await scope(() => saveStoredChatCompletion(req, conversation, input, response, writer()));
  expect(
    (
      await app()
        .get('/' + id)
        .expect(200)
    ).body,
  ).toEqual(response);
  // These first-class private fields may coexist with a Chat row after sibling
  // features land. Neither readback endpoint serializes arbitrary row fields.
  await mongoose.connection.collection('messages').updateOne(
    { messageId: id },
    {
      $set: {
        responseFileReplay: 'private-file-replay-carrier',
        privateText: 'private-protected-content',
        'metadata.responseReasoning': 'private-provider-ciphertext',
        'metadata.signature': 'private-provider-signature',
      },
    },
  );
  const publicRead = (
    await app()
      .get('/' + id)
      .expect(200)
  ).body;
  expect(publicRead).toEqual(response);
  const page = (
    await app()
      .get('/' + id + '/messages')
      .expect(200)
  ).body;
  expect(JSON.stringify(page)).not.toContain('private-');
  expect(page.data[0].content_parts).toEqual([
    { type: 'text', text: 'hello' },
    { type: 'text', text: '[Attachment]' },
    { type: 'text', text: '[Attachment: report.pdf]' },
  ]);
  expect(page.data[1]).toMatchObject({ content: null, tool_calls: input[1].tool_calls });
  expect(page.data[2]).toMatchObject({
    role: 'tool',
    tool_call_id: 'call1',
    content: 'visible result',
  });
  const rows = await scope(() => db.getMessages({ user, conversationId: conversation }));
  expect(JSON.stringify(rows)).not.toMatch(
    /chatCompletionReceipt|hidden-source|private-bytes|private-protected-content/,
  );
  for (const other of [app(stranger), app(user, 'different')]) {
    for (const end of ['', '/messages']) await other.get('/' + id + end).expect(404);
  }
  const attempts = await scope(() =>
    db.saveMessage(
      { userId: user },
      {
        conversationId: conversation,
        messageId: 'chatcmpl-forged',
        isCreatedByUser: false,
        isUserSubmitted: false,
        text: 'imported',
        chatCompletionReceipt: { version: 1 },
      },
    ),
  );
  expect(attempts).toBeTruthy();
  await scope(() =>
    db.bulkSaveMessages([
      {
        conversationId: conversation,
        messageId: 'chatcmpl-forged-bulk',
        user,
        isCreatedByUser: false,
        isUserSubmitted: false,
        text: 'imported',
        chatCompletionReceipt: { version: 1 },
      },
    ]),
  );
  expect(
    await mongoose.connection.collection('messages').findOne({ messageId: 'chatcmpl-forged-bulk' }),
  ).not.toHaveProperty('chatCompletionReceipt');
  await app().get('/chatcmpl-forged').expect(404);
});
it('rejects broken message chains, missing conversations and expired rows immediately', async () => {
  await scope(() => saveStoredChatCompletion(req, conversation, input, response, writer()));
  const original = (
    await app()
      .get('/' + id + '/messages')
      .expect(200)
  ).body.data;
  expect(original).toHaveLength(input.length + 1);
  await scope(async () => {
    await mongoose.models.Message.updateOne(
      { messageId: original[1].id },
      { parentMessageId: randomUUID() },
    );
  });
  await app()
    .get('/' + id + '/messages?limit=1')
    .expect(200);
  await app()
    .get('/' + id + '/messages?after=' + original[0].id)
    .expect(404);
  await scope(async () => {
    await mongoose.models.Message.updateOne({ messageId: id }, { expiredAt: new Date(0) });
  });
  for (const end of ['', '/messages'])
    await app()
      .get('/' + id + end)
      .expect(404);
  await scope(async () => {
    await mongoose.models.Message.updateOne({ messageId: id }, { $unset: { expiredAt: 1 } });
    await mongoose.models.Conversation.deleteOne({ conversationId: conversation });
  });
  for (const end of ['', '/messages'])
    await app()
      .get('/' + id + end)
      .expect(404);
});
it.each(['failed input', 'aborted', 'ambiguous terminal'] as const)(
  'removes its staged writes after %s and preserves a different completion',
  async (fault) => {
    await scope(() => saveStoredChatCompletion(req, conversation, input, response, writer()));
    const abort = new AbortController();
    const original = writer();
    let count = 0;
    const nextId = 'chatcmpl-interrupted';
    await expect(
      scope(() =>
        saveStoredChatCompletion(
          req,
          conversation,
          input,
          { ...response, id: nextId },
          {
            ...original,
            async saveMessage(context, fields, metadata) {
              const value = await original.saveMessage(context, fields, metadata);
              count++;
              if (fault === 'aborted' && count === 1) abort.abort();
              if (
                (fault === 'failed input' && count === 2) ||
                (fault === 'ambiguous terminal' && fields.messageId === nextId)
              )
                throw Error('private driver diagnostic');
              return value;
            },
          },
          abort.signal,
        ),
      ),
    ).rejects.toThrow(fault === 'aborted' ? /abort/i : ChatStorageError);
    const rows = await scope(() => db.getMessages({ user, conversationId: conversation }));
    expect(rows).toHaveLength(input.length + 1);
    await app()
      .get('/' + nextId)
      .expect(404);
    await app()
      .get('/' + id)
      .expect(200);
  },
);

it('never recreates an admitted conversation deleted during generation', async () => {
  await expect(
    scope(() =>
      saveStoredChatCompletion(
        { ...req, resolvedConversation: { conversationId: conversation } },
        conversation,
        input,
        response,
        writer(),
      ),
    ),
  ).rejects.toThrow(ChatStorageError);
  expect(await scope(() => db.getMessages({ user, conversationId: conversation }))).toEqual([]);
  expect(await scope(() => db.getConvo(user, conversation))).toBeNull();
});

it.each([
  ['new', 'disconnect'],
  ['existing', 'disconnect'],
  ['new', 'lost acknowledgement'],
  ['existing', 'lost acknowledgement'],
])(
  'keeps the exact native references after a post-commit failure on a %s conversation: %s',
  async (kind, fault) => {
    const otherConvo = kind === 'existing' ? conversation : randomUUID();
    await scope(() => saveStoredChatCompletion(req, otherConvo, input, response, writer()));
    const abort = new AbortController();
    const next = { ...response, id: 'chatcmpl-next' };
    const native = writer();
    await scope(() =>
      saveStoredChatCompletion(
        kind === 'existing'
          ? { ...req, resolvedConversation: { conversationId: conversation } }
          : req,
        conversation,
        input,
        next,
        {
          ...native,
          async saveConvo(context, fields, options) {
            const result = await native.saveConvo(context, fields, options);
            if (fault === 'disconnect') abort.abort();
            else throw Error('lost commit acknowledgment');
            return result;
          },
        },
        abort.signal,
      ),
    );
    const rows = await scope(() => db.getMessages({ user, conversationId: conversation }));
    const convo = await scope(() => db.getConvo(user, conversation));
    const expected = (kind === 'existing' ? 2 : 1) * (input.length + 1);
    expect(rows).toHaveLength(expected);
    expect(convo?.messages?.map(String).sort()).toEqual(rows?.map((row) => String(row._id)).sort());
    await app()
      .get('/' + id)
      .expect(200);
    await app()
      .get('/' + next.id)
      .expect(200);
  },
);
it('fences an unacknowledged publication and removes every staged native row', async () => {
  await scope(() => saveStoredChatCompletion(req, conversation, input, response, writer()));
  const native = writer();
  const next = { ...response, id: 'chatcmpl-delayed' };
  let publish: (() => Promise<unknown>) | undefined;
  await expect(
    scope(() =>
      saveStoredChatCompletion(
        { ...req, resolvedConversation: { conversationId: conversation } },
        conversation,
        input,
        next,
        {
          ...native,
          async saveConvo(context, fields, options) {
            publish = () => native.saveConvo(context, fields, options);
            throw Error('unacknowledged write');
          },
        },
      ),
    ),
  ).rejects.toThrow(ChatStorageError);
  await app()
    .get('/' + next.id)
    .expect(404);
  await app()
    .get('/' + next.id + '/messages')
    .expect(404);
  expect(await scope(() => publish!())).toBeNull();
  await app()
    .get('/' + next.id)
    .expect(404);
  const rows = await scope(() => db.getMessages({ user, conversationId: conversation }));
  const convo = await scope(() => db.getConvo(user, conversation));
  expect(convo?.messages?.map(String).sort()).toEqual(rows?.map((row) => String(row._id)).sort());
});

it.each([16, 128, 256])('writes one canonical row per stored input at size %i', async (size) => {
  const native = writer();
  const writes = {
    ...native,
    saveMessage: jest.fn(native.saveMessage),
    saveConvo: jest.fn(native.saveConvo),
  };
  const messages = Array.from({ length: size }, () => ({ role: 'user' as const, content: 'x' }));
  await scope(() => saveStoredChatCompletion(req, conversation, messages, response, writes));
  expect(writes.saveMessage).toHaveBeenCalledTimes(size + 1);
  expect(writes.saveConvo).toHaveBeenCalledTimes(1);
  const convo = await scope(() => db.getConvo(user, conversation));
  expect(convo?.messages).toHaveLength(size + 1);
});

it.each([false, true])(
  'recovers a permanently uncommitted turn with no normal retention (existing parent %s)',
  async (existing) => {
    const other = existing ? conversation : randomUUID();
    await scope(() => saveStoredChatCompletion(req, other, input, response, writer()));
    const next = { ...response, id: 'chatcmpl-unacknowledged' };
    const native = writer();
    await expect(
      scope(() =>
        saveStoredChatCompletion(
          existing ? { ...req, resolvedConversation: { conversationId: conversation } } : req,
          conversation,
          input,
          next,
          {
            ...native,
            saveConvo: async () => {
              throw Error('unavailable during publication');
            },
            reconcileChatPublication: async () => {
              throw Error('original process cannot reach its database');
            },
          },
        ),
      ),
    ).rejects.toThrow(ChatStorageError);
    // Before recovery, materialized rows are native content owned by this user.
    // The Chat API still requires a committed parent reference.
    expect(
      (await scope(() => db.getMessages({ user, conversationId: conversation })))?.some(
        (row) => row.messageId === next.id,
      ),
    ).toBe(true);
    const pending = mongoose.connection.collection('chatpublicationrepairs');
    expect(await pending.countDocuments()).toBe(1);
    await app()
      .get('/' + next.id)
      .expect(404);
    await pending.updateMany({}, { $set: { checkAfter: new Date(0) } });
    await Promise.all([
      runAsSystem(() => db.repairChatPublications(32)),
      runAsSystem(() => db.repairChatPublications(32)),
    ]);
    expect(await pending.countDocuments()).toBe(0);
    const messages = await scope(() => db.getMessages({ user, conversationId: conversation }));
    expect(messages?.length).toBe(existing ? input.length + 1 : 0);
    expect(
      await mongoose.connection
        .collection('conversations')
        .countDocuments({ chatWriteReservations: { $exists: true, $ne: [] } }),
    ).toBe(0);
    const parent = await scope(() => db.getConvo(user, conversation));
    if (existing)
      expect(parent?.messages?.map(String).sort()).toEqual(
        messages?.map((m) => String(m._id)).sort(),
      );
    else expect(parent).toBeNull();
    await app()
      .get('/' + id)
      .expect(200);
  },
);

it('fences a physical input write that arrives after recovery even when its writer exits', async () => {
  const inputId = randomUUID();
  const held = await scope(() => db.reserveChatPublication(user, conversation, false, 1));
  expect(held).not.toBeNull();
  const lateWrite = () =>
    scope(() =>
      db.saveMessage(
        { userId: user },
        {
          conversationId: conversation,
          messageId: inputId,
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          isCreatedByUser: true,
          isUserSubmitted: true,
          sender: 'User',
          text: 'unpublished late row',
          content: [{ type: 'text', text: 'unpublished late row' }],
        },
        {
          context: 'Chat storage regression',
          insertOnly: true,
          chatPublicationRow: held!.messageRefs[0],
        },
      ),
    );
  await mongoose.connection
    .collection<{ _id: string; checkAfter: Date }>('chatpublicationrepairs')
    .updateOne({ _id: held!.token }, { $set: { checkAfter: new Date(0) } });
  await runAsSystem(() => db.repairChatPublications(32));
  expect(await lateWrite()).toBeNull();
  expect(await scope(() => db.getMessages({ user, conversationId: conversation }))).toHaveLength(0);
  expect(
    await mongoose.connection.collection('messages').countDocuments({
      _id: { $in: held!.messageRefs.map((ref) => new mongoose.Types.ObjectId(ref)) },
    }),
  ).toBe(0);
});

it('renews an active slow publisher before either recovery worker can claim it', async () => {
  const native = writer();
  let enter!: () => void;
  let resume!: () => void;
  let renewed!: () => void;
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const heartbeat = new Promise<void>((resolve) => {
    renewed = resolve;
  });
  const timers = jest.spyOn(global, 'setInterval');
  const write = scope(() =>
    saveStoredChatCompletion(req, conversation, input, response, {
      ...native,
      async saveConvo(ctx, fields, options) {
        enter();
        await released;
        return native.saveConvo(ctx, fields, options);
      },
      async renewChatPublication(token) {
        const saved = await native.renewChatPublication(token);
        renewed();
        return saved;
      },
    }),
  );
  try {
    await started;
    const pending = mongoose.connection.collection('chatpublicationrepairs');
    await pending.updateMany({}, { $set: { checkAfter: new Date(0) } });
    const scheduled = timers.mock.calls.find(([_, ms]) => ms === 60000);
    expect(scheduled).toBeDefined();
    const tick = scheduled![0] as () => void;
    // A real minute elapses with the driver call still pending; advance only this owner's heartbeat.
    const nextHeartbeat = new Promise<void>((resolve) => {
      renewed = resolve;
    });
    tick();
    await heartbeat;
    await nextHeartbeat;
    await Promise.all([
      runAsSystem(() => db.repairChatPublications(32)),
      runAsSystem(() => db.repairChatPublications(32)),
    ]);
    expect(await pending.countDocuments()).toBe(1);
  } finally {
    resume();
    timers.mockRestore();
    await write;
  }
  await app()
    .get('/' + id)
    .expect(200);
});

it('repairs a lost housekeeping acknowledgement without touching a published or concurrent turn', async () => {
  const native = writer();
  await scope(() =>
    saveStoredChatCompletion(req, conversation, input, response, {
      ...native,
      acknowledgeChatPublication: async () => {},
    }),
  );
  const next = { ...response, id: 'chatcmpl-concurrent' };
  await scope(() =>
    saveStoredChatCompletion(
      { ...req, resolvedConversation: { conversationId: conversation } },
      conversation,
      input,
      next,
      native,
    ),
  );
  const pending = mongoose.connection.collection('chatpublicationrepairs');
  expect(await pending.countDocuments()).toBe(1);
  await pending.updateMany({}, { $set: { checkAfter: new Date(0) } });
  await Promise.all([
    runAsSystem(() => db.repairChatPublications(1)),
    runAsSystem(() => db.repairChatPublications(1)),
  ]);
  for (const storedId of [id, next.id])
    await app()
      .get('/' + storedId)
      .expect(200);
  const rows = await scope(() => db.getMessages({ user, conversationId: conversation }));
  const parent = await scope(() => db.getConvo(user, conversation));
  expect(parent?.messages?.map(String).sort()).toEqual(rows?.map((row) => String(row._id)).sort());
  expect(rows).toHaveLength(8);
  expect(await pending.countDocuments()).toBe(0);
});
