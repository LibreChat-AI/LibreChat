import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { ContentTypes, RetentionMode } from 'librechat-data-provider';
import { createModels, createMethods, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { ChatCompletionResponse, ChatMessage } from './types';
import type { FinishedPart } from '../aggregation';
import {
  ChatStorageError,
  createStoredChat,
  createStoredChatReader,
  createChatContinuationCheck,
} from './stored';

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
type StoredChatOptions = Parameters<typeof createStoredChat>[0];
/** Stores a whole turn at its end, as a run does whose question was not stored early. */
const saveStoredChatCompletion = (
  req: StoredChatOptions['req'],
  conversationId: string,
  messages: ChatMessage[],
  answer: ChatCompletionResponse,
  deps: StoredChatOptions['deps'],
  signal?: AbortSignal,
) =>
  createStoredChat({ req, conversationId, model: answer.model, deps }).answer({
    messages,
    response: answer,
    signal,
  });
let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
const writer = () => ({
  getConvo: db.getConvo,
  reserveChatPublication: db.reserveChatPublication,
  acknowledgeChatPublication: db.acknowledgeChatPublication,
  renewChatPublication: db.renewChatPublication,
  reconcileChatPublication: db.reconcileChatPublication,
  saveConvo: db.saveConvo,
  saveMessage: db.saveMessage as StoredChatOptions['deps']['saveMessage'],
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
    expect(createIndex.mock.calls).toEqual([
      [{ checkAfter: 1 }],
      [{ checkAfter: 1 }],
      [{ recheckAt: 1 }],
      [{ user: 1, conversationId: 1 }],
    ]);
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

describe('an answer of a run that called tools', () => {
  const subagent = {
    id: 'call_child',
    name: 'subagent',
    args: '{"description":"Look"}',
    output: 'child answer',
    runStepStatus: 'completed' as const,
    subagentIdentity: { subagentKind: 'agent' as const, subagentAgentId: 'agent_child' },
    subagent_content: [{ type: ContentTypes.TEXT as const, text: 'private steps' }],
  };
  const calculator = {
    id: 'call_sum',
    name: 'calculator',
    args: '{"input":"1+1"}',
    output: '2',
    runStepStatus: 'completed' as const,
  };
  const callPart = (tool_call: typeof calculator | typeof subagent) => ({
    type: 'tool_call' as const,
    tool_call,
  });
  const text = (value: string) => ({ type: 'text' as const, text: value });
  const written = [text('A public '), callPart(calculator), callPart(subagent), text('answer')];
  const answerWith = (message: Partial<ChatCompletionResponse['choices'][0]['message']>) => {
    const [choice] = response.choices;
    const { tool_results: _, ...rest } = choice.message;
    return { ...response, choices: [{ ...choice, message: { ...rest, ...message } }] };
  };
  const store = (answer: ChatCompletionResponse, finished: FinishedPart[] = written) =>
    scope(() =>
      createStoredChat({
        req,
        conversationId: conversation,
        model: answer.model,
        deps: writer(),
      }).answer({ messages: input, response: answer, finished }),
    );
  const read = async () => {
    const [row] = (await scope(() => db.getMessages({ user, messageId: id }))) ?? [];
    const completion = await app()
      .get('/' + id)
      .expect(200);
    const page = await app()
      .get('/' + id + '/messages?order=desc&limit=1')
      .expect(200);
    return { content: row.content, completion: completion.body, last: page.body.data[0] };
  };

  it('keeps its calls for the conversation, and reads back as it was answered', async () => {
    const answer = answerWith({});
    await store(answer);
    const { content, completion, last } = await read();
    expect(content).toEqual([{ type: 'think', think: 'public summary' }, ...written]);
    expect(completion).toEqual(answer);
    expect(last).toEqual({ id, ...answer.choices[0].message });
  });

  it('keeps the calls that the caller has to run beside those that ran here', async () => {
    const own = { id: 'call_own', name: 'lookup', arguments: '{}' };
    const { id: callId, ...fn } = own;
    const tool_calls = [{ type: 'function' as const, id: callId, function: fn }];
    const answer = answerWith({ content: null, tool_calls });
    await store(answer, [callPart(calculator)]);
    const { content, completion } = await read();
    expect(content).toEqual([
      { type: 'think', think: 'public summary' },
      callPart(calculator),
      { type: 'tool_call', tool_call: { id: callId, name: 'lookup', args: '{}' } },
    ]);
    expect(completion).toEqual(answer);
  });

  it('reads back the text that was sent, even if the run kept less of it', async () => {
    const answer = answerWith({});
    await store(answer, [text('A public'), callPart(calculator)]);
    const { content, completion } = await read();
    expect(content).toEqual([
      { type: 'think', think: 'public summary' },
      callPart(calculator),
      text('A public answer'),
    ]);
    expect(completion).toEqual(answer);
  });

  it('adds the steps to the result the caller asked for, and shows the caller none of them', async () => {
    const tool = { call_id: 'call_local', name: 'tool', arguments: '{}', output: 'known result' };
    const result = {
      call_id: subagent.id,
      name: subagent.name,
      arguments: subagent.args,
      output: subagent.output,
    };
    const answer = answerWith({ tool_results: [tool, result] });
    await store(answer);
    const { content, completion, last } = await read();
    expect(content).toHaveLength(4);
    expect(content).toContainEqual({ type: 'tool_call', tool_call: subagent });
    expect(completion).toEqual(answer);
    expect(last).toEqual({ id, ...answer.choices[0].message });
  });

  it('does not add a result that the caller was told is missing', async () => {
    const answer = answerWith({ tool_results: [], tool_results_incomplete: true });
    await store(answer);
    expect((await read()).completion).toEqual(answer);
  });
});

it('says how each tool call ended for the conversation, and not to the caller', async () => {
  const [choice] = response.choices;
  const tool = { name: 'tool', arguments: '{}' };
  const outputs = {
    plain: 'known result',
    quiet: '',
    broken: 'Error processing tool: gone',
  };
  const tool_results = Object.entries(outputs).map(([call_id, output]) => ({
    call_id,
    ...tool,
    output,
  }));
  const answer = {
    ...response,
    choices: [{ ...choice, message: { ...choice.message, tool_results } }],
  };
  await scope(() => saveStoredChatCompletion(req, conversation, input, answer, writer()));
  const [row] = (await scope(() => db.getMessages({ user, messageId: id }))) ?? [];
  const call = { name: 'tool', args: '{}' };
  expect(row.content).toEqual([
    { type: 'think', think: 'public summary' },
    { type: 'text', text: 'A public answer' },
    {
      type: 'tool_call',
      tool_call: { ...call, id: 'plain', output: outputs.plain, runStepStatus: 'completed' },
    },
    {
      type: 'tool_call',
      tool_call: { ...call, id: 'quiet', output: '', runStepStatus: 'completed' },
    },
    {
      type: 'tool_call',
      tool_call: { ...call, id: 'broken', output: outputs.broken, runStepStatus: 'failed' },
    },
  ]);
  const read = await app()
    .get('/' + id)
    .expect(200);
  expect(read.body).toEqual(answer);
});

it('returns the MCP servers the run went without as they were answered', async () => {
  const answered: ChatCompletionResponse = {
    ...response,
    mcp: [
      {
        agentId: 'agent',
        server: 'warehouse',
        status: 'mcp_reauth_required',
        recovery: 'authorize',
        skipped: true,
      },
    ],
  };
  await scope(() => saveStoredChatCompletion(req, conversation, input, answered, writer()));
  const read = await app()
    .get('/' + id)
    .expect(200);
  expect(read.body).toEqual(answered);
});

it('returns the calls the run refused as they were answered', async () => {
  const answered: ChatCompletionResponse = {
    ...response,
    refused_calls: [{ call_id: 'call_1', name: 'bash_tool', reason: 'approval_required' }],
  };
  await scope(() => saveStoredChatCompletion(req, conversation, input, answered, writer()));
  const read = await app()
    .get('/' + id)
    .expect(200);
  expect(read.body).toEqual(answered);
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

describe('stored Chat publisher proof', () => {
  const parents = () => mongoose.connection.collection('conversations');
  const terminals = () => mongoose.connection.collection('messages');
  const pending = () => mongoose.connection.collection('chatpublicationrepairs');
  const native = () => writer();
  const seed = () =>
    scope(() =>
      saveStoredChatCompletion(req, conversation, input, response, {
        ...native(),
        acknowledgeChatPublication: async () => {},
      }),
    );
  const repair = async () => {
    await pending().updateMany({}, { $set: { checkAfter: new Date(0) } });
    await runAsSystem(() => db.repairChatPublications(32));
  };

  it('moves the transient proof through a rename, binds the physical parent, and clears the ticket', async () => {
    await seed();
    const terminal = await terminals().findOne({ messageId: id });
    const parent = await parents().findOne({ conversationId: conversation });
    const receipt = terminal!.chatCompletionReceipt;
    expect(parent!.chatPublishedTickets).toEqual([receipt.publication]);
    expect(receipt.target).toBe(String(parent!._id));
    expect(receipt.sealed).toBeUndefined();
    const renamed = randomUUID();
    await parents().updateOne({ _id: parent!._id }, { $set: { conversationId: renamed } });
    await terminals().updateMany(
      { conversationId: conversation },
      { $set: { conversationId: renamed } },
    );
    for (const end of ['', '/messages'])
      await app()
        .get('/' + id + end)
        .expect(200);

    await repair();
    await repair();
    expect(await pending().countDocuments()).toBe(0);
    expect((await parents().findOne({ _id: parent!._id }))!.chatPublishedTickets).toEqual([]);
    expect((await terminals().findOne({ _id: terminal!._id }))!.chatCompletionReceipt.sealed).toBe(
      true,
    );
    for (const end of ['', '/messages']) {
      await app()
        .get('/' + id + end)
        .expect(200);
      await app(stranger)
        .get('/' + id + end)
        .expect(404);
      await app(user, 'other-tenant')
        .get('/' + id + end)
        .expect(404);
    }

    await parents().deleteOne({ _id: parent!._id });
    await parents().insertOne({
      ...parent!,
      _id: new mongoose.Types.ObjectId(),
      conversationId: renamed,
    });
    for (const end of ['', '/messages'])
      await app()
        .get('/' + id + end)
        .expect(404);
  });

  it('keeps committed input when a terminal is deleted during unfinished housekeeping', async () => {
    await seed();
    const records = terminals();
    const interrupted = jest
      .spyOn(records, 'updateOne')
      .mockRejectedValueOnce(new Error('seal unavailable'));
    try {
      await expect(repair()).rejects.toThrow('seal unavailable');
    } finally {
      interrupted.mockRestore();
    }
    expect((await pending().findOne({}))?.published).toBe(true);
    await app()
      .get('/' + id)
      .expect(200);
    await records.deleteOne({ messageId: id });
    await repair();
    const remaining = await scope(() => db.getMessages({ user, conversationId: conversation }));
    expect(remaining).toHaveLength(input.length);
    for (const end of ['', '/messages'])
      await app()
        .get('/' + id + end)
        .expect(404);
    expect(await pending().countDocuments()).toBe(0);
    expect(
      (await parents().findOne({ conversationId: conversation }))!.chatPublishedTickets,
    ).toEqual([]);
  });

  it('denies a reservation whose final placeholder write resumes after recovery', async () => {
    const native = writer();
    await scope(() =>
      db.saveConvo({ userId: user }, { conversationId: conversation }, { appendMessageIds: [] }),
    );
    const collection = terminals();
    const write = collection.insertMany.bind(collection);
    const borrowed = jest
      .spyOn(collection, 'insertMany')
      .mockImplementationOnce(async (...args) => {
        await repair();
        return write(...args);
      });
    try {
      expect(
        await scope(() => native.reserveChatPublication(user, conversation, true, 2)),
      ).toBeNull();
    } finally {
      borrowed.mockRestore();
    }
    expect(await collection.countDocuments()).toBe(0);
    expect(await pending().countDocuments()).toBe(0);
    expect(
      (await parents().findOne({ conversationId: conversation }))?.chatWriteReservations,
    ).toEqual([]);
  });

  it('retries a legacy native snapshot across three consecutive real publications', async () => {
    const ctx = { userId: user };
    await scope(() =>
      db.saveConvo(
        ctx,
        { conversationId: conversation, title: 'Original' },
        { appendMessageIds: [] },
      ),
    );
    const prior = await parents().findOne({ conversationId: conversation });
    expect(prior).not.toHaveProperty('chatMembershipRevision');
    const marker = 'Repeated native save';
    const storedIds: string[] = [];
    const collection = mongoose.models.Conversation.collection;
    const perform = collection.findOneAndUpdate.bind(collection);
    let attempts = 0;
    const spy = jest.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (...args) => {
      if (!Array.isArray(args[1]) && args[1].$set?.title === marker) {
        attempts++;
        if (attempts <= 3) {
          const next = 'chatcmpl-snapshot-' + attempts;
          await scope(() =>
            saveStoredChatCompletion(
              { ...req, resolvedConversation: { conversationId: conversation } },
              conversation,
              [],
              { ...response, id: next },
              native(),
            ),
          );
          storedIds.push(next);
        }
      }
      return perform(...args);
    });
    try {
      expect(
        await scope(() =>
          db.saveConvo(ctx, {
            conversationId: conversation,
            newConversationId: conversation,
            title: marker,
          }),
        ),
      ).toMatchObject({ title: marker });
    } finally {
      spy.mockRestore();
    }
    expect(attempts).toBe(4);
    const kept = await scope(() => db.getConvo(user, conversation));
    expect(kept?.messages).toHaveLength(3);
    for (const publicId of storedIds) {
      await app()
        .get('/' + publicId)
        .expect(200);
      await app()
        .get('/' + publicId + '/messages?order=desc&limit=1')
        .expect(200);
    }
  });

  it('keeps the initial destination snapshot separate from a newly inserted native source', async () => {
    const ctx = { userId: user };
    const destination = randomUUID();
    const first = await scope(() =>
      db.saveMessage(ctx, { conversationId: conversation, messageId: randomUUID() }),
    );
    expect(first?._id).toBeDefined();
    const collection = mongoose.models.Conversation.collection;
    const find = collection.findOne.bind(collection);
    let lateId: unknown;
    const spy = jest.spyOn(collection, 'findOne').mockImplementation(async (...args) => {
      const found = await find(...args);
      if (args[0]?.conversationId === conversation && !found && !lateId) {
        const late = await db.saveMessage(ctx, {
          conversationId: conversation,
          messageId: randomUUID(),
        });
        lateId = late?._id;
        await db.saveConvo(
          ctx,
          { conversationId: conversation, title: 'Late source' },
          { appendMessageIds: [String(lateId)] },
        );
      }
      return found;
    });
    try {
      await scope(() =>
        db.saveConvo(ctx, { conversationId: conversation, newConversationId: destination }),
      );
    } finally {
      spy.mockRestore();
    }
    const original = await scope(() => db.getConvo(user, conversation));
    const assigned = await scope(() => db.getConvo(user, destination));
    expect(original?.title).toBe('Late source');
    expect(original?.messages?.map(String)).toEqual([String(lateId)]);
    expect(assigned?.messages?.map(String)).toEqual([String(first?._id)]);
    expect(String(assigned?._id)).not.toBe(String(original?._id));
  });

  it('ignores caller-supplied server proof on ordinary saves, edits, unsets and bulk imports', async () => {
    await seed();
    const terminal = await terminals().findOne({ messageId: id });
    const original = terminal!.chatCompletionReceipt;
    const parent = await parents().findOne({ conversationId: conversation });
    const forged = new mongoose.Types.ObjectId().toHexString();
    const forgedSeal = {
      'chatCompletionReceipt.sealed': true,
      'chatCompletionReceipt.target': forged,
    };
    const proof = {
      chatPublishedTickets: [forged],
      'chatWriteReservations.0': forged,
      chatMembershipRevision: 900,
    };
    await scope(async () => {
      await db.saveConvo(
        { userId: user },
        { conversationId: conversation, ...proof },
        {
          appendMessageIds: [],
          unsetFields: { chatPublishedTickets: 1, 'chatMembershipRevision.value': 1 },
        },
      );
      await db.bulkSaveConvos([{ user, conversationId: conversation, ...proof }]);
      await db.saveMessage(
        { userId: user },
        {
          conversationId: conversation,
          messageId: id,
          ...forgedSeal,
        },
      );
      await db.updateMessage(user, {
        messageId: id,
        chatCompletionReceipt: { ...original, sealed: true },
        ...forgedSeal,
      });
      await db.bulkSaveMessages([
        {
          user,
          conversationId: conversation,
          messageId: id,
          ...forgedSeal,
        },
      ]);
    });
    expect((await terminals().findOne({ _id: terminal!._id }))!.chatCompletionReceipt).toEqual(
      original,
    );
    expect(await parents().findOne({ _id: parent!._id })).toMatchObject({
      chatPublishedTickets: [original.publication],
      chatMembershipRevision: parent!.chatMembershipRevision,
    });
    const visible = await scope(() => db.getConvo(user, conversation));
    expect(visible).not.toHaveProperty('chatPublishedTickets');
    expect(visible).not.toHaveProperty('chatMembershipRevision');
    await repair();
  });
});

describe('stored Chat publication racing an ordinary conversation save', () => {
  const siblingId = 'chatcmpl-published-sibling';
  const nativeId = 'native-concurrent-message';
  const ctx = { userId: user };
  const followUp = { ...req, resolvedConversation: { conversationId: conversation } };
  const messages: ChatMessage[] = [
    { role: 'user', content: 'First input' },
    { role: 'user', content: 'Second input' },
  ];

  beforeEach(async () => {
    await scope(() =>
      saveStoredChatCompletion(req, conversation, [], { ...response, id: siblingId }, writer()),
    );
    await scope(() => db.saveMessage(ctx, { conversationId: conversation, messageId: nativeId }));
  });

  function saveNativeConversation() {
    // The ordinary writer rebuilds its references when it has no explicit append list.
    return scope(() => db.saveConvo(ctx, { conversationId: conversation, title: 'Native write' }));
  }

  function publish(writes: StoredChatOptions['deps']) {
    return scope(() => saveStoredChatCompletion(followUp, conversation, messages, response, writes))
      .then(() => 'committed')
      .catch((error: unknown) => {
        if (!(error instanceof ChatStorageError)) throw error;
        return 'failed';
      });
  }

  async function readStatuses() {
    const status = async (path: string) => (await app().get(path)).status;
    const [completion, list, lastPage, sibling] = await Promise.all([
      status('/' + id),
      status('/' + id + '/messages'),
      status('/' + id + '/messages?order=desc&limit=1'),
      status('/' + siblingId),
    ]);
    return { completion, list, lastPage, sibling };
  }

  async function finalState() {
    const parent = await scope(() => db.getConvo(user, conversation));
    const rows = await mongoose.connection
      .collection('messages')
      .find({ tenantId: tenant })
      .toArray();
    const canonical = rows.filter(
      (row) => row.user === user && row.conversationId === conversation,
    );
    const rowIds = new Set(canonical.map((row) => String(row._id)));
    const refs = new Set(parent?.messages?.map(String));
    return {
      reads: await readStatuses(),
      native: canonical.some((row) => row.messageId === nativeId),
      title: parent?.title,
      rowCount: rows.length,
      missingRefs: [...rowIds].filter((id) => !refs.has(id)).length,
      danglingRefs: [...refs].filter((id) => !rowIds.has(id)).length,
      repairTickets: await mongoose.connection
        .collection('chatpublicationrepairs')
        .countDocuments(),
    };
  }

  const hidden = { completion: 404, list: 404, lastPage: 404, sibling: 200 };
  const visible = { completion: 200, list: 200, lastPage: 200, sibling: 200 };
  const aborted = {
    reads: hidden,
    native: true,
    title: 'Native write',
    rowCount: 2,
    missingRefs: 0,
    danglingRefs: 0,
    repairTickets: 0,
  };
  const committed = { ...aborted, reads: visible, rowCount: 5 };

  it.each(['first input', 'terminal receipt'])(
    'does not publish when a native save observes the %s before rollback',
    async (stage) => {
      const native = writer();
      let before: Awaited<ReturnType<typeof readStatuses>> | undefined;
      const observeThenFail = async () => {
        await saveNativeConversation();
        before = await readStatuses();
        throw Error('Publication interrupted');
      };
      const outcome = await publish({
        ...native,
        async saveMessage(...args) {
          const row = await native.saveMessage(...args);
          if (stage === 'first input') await observeThenFail();
          return row;
        },
        saveConvo: observeThenFail,
      });
      expect({ before, outcome, final: await finalState() }).toEqual({
        before: hidden,
        outcome: 'failed',
        final: aborted,
      });
    },
  );

  it.each(['commit', 'rollback'])(
    'preserves a Chat %s when the native reference write resumes with an earlier snapshot',
    async (outcome) => {
      const reachedWrite = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const parent = mongoose.models.Conversation.collection;
      const update = parent.findOneAndUpdate.bind(parent);
      const spy = jest.spyOn(parent, 'findOneAndUpdate').mockImplementation(async (...args) => {
        if (!Array.isArray(args[1]) && args[1].$set?.title === 'Native write') {
          reachedWrite.resolve();
          await release.promise;
        }
        return update(...args);
      });
      const native = writer();
      let nativeWrite: ReturnType<typeof saveNativeConversation> | undefined;
      let before: Awaited<ReturnType<typeof readStatuses>> | undefined;
      let result: string;
      try {
        result = await publish({
          ...native,
          async saveMessage(...args) {
            const row = await native.saveMessage(...args);
            if (!nativeWrite) {
              nativeWrite = saveNativeConversation();
              await Promise.race([
                reachedWrite.promise,
                nativeWrite.then(() => {
                  throw Error('Expected the ordinary conversation write to reach MongoDB');
                }),
              ]);
            }
            return row;
          },
          async saveConvo(...args) {
            before = await readStatuses();
            if (outcome === 'rollback') throw Error('Publication interrupted');
            return native.saveConvo(...args);
          },
        });
      } finally {
        release.resolve();
        try {
          await nativeWrite;
        } finally {
          spy.mockRestore();
        }
      }
      expect({ before, result, final: await finalState() }).toEqual({
        before: hidden,
        result: outcome === 'commit' ? 'committed' : 'failed',
        final: outcome === 'commit' ? committed : aborted,
      });
    },
  );
});

describe('a completion that names a conversation', () => {
  async function check(key: object, received: { conversationId: string } | null) {
    const findKeyAnswer = jest.fn(async () => received && { messageId: 'chatcmpl-1', ...received });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'owner' }, apiKeyId: 'key-1', ...key });
      next();
    });
    app.post('/', createChatContinuationCheck({ findKeyAnswer }), (_req, res) => {
      res.json({});
    });
    const { status } = await request(app).post('/').send({ conversation_id: 'chat-1' });
    return { status, findKeyAnswer };
  }
  const limited = { apiKeyOwnChatsOnly: true };

  it.each([
    ['an answer there', { conversationId: 'chat-1' }, 200],
    ['an answer elsewhere', { conversationId: 'chat-2' }, 404],
    ['no answer', null, 404],
  ])('is checked for a limited key with %s', async (_name, received, expected) => {
    expect((await check(limited, received)).status).toBe(expected);
  });

  it('is not looked up for any other key', async () => {
    const { status, findKeyAnswer } = await check({}, null);
    expect(status).toBe(200);
    expect(findKeyAnswer).not.toHaveBeenCalled();
  });
});

describe('a question stored ahead of its answer', () => {
  const pending = () => mongoose.connection.collection('chatpublicationrepairs');
  const known = { ...req, resolvedConversation: { conversationId: conversation } };
  const earlier = { ...response, id: 'chatcmpl-earlier' };
  const native = () => writer();
  const start = (existing: boolean, deps: StoredChatOptions['deps'] = native()) =>
    createStoredChat({
      req: existing ? known : req,
      conversationId: conversation,
      model: 'agent',
      deps,
    });
  /** The rows of this turn, and whether the conversation lists exactly the rows it has. */
  const read = async () => {
    const rows = (await scope(() => db.getMessages({ user, conversationId: conversation }))) ?? [];
    const convo = await scope(() => db.getConvo(user, conversation));
    expect((convo?.messages ?? []).map(String).sort()).toEqual(
      rows.map((row) => String(row._id)).sort(),
    );
    const own = rows.filter((row) => !before.has(String(row._id)));
    return { convo, own };
  };
  let before = new Set<string>();
  const prepare = async (existing: boolean) => {
    before = new Set();
    if (!existing) return;
    await scope(() => saveStoredChatCompletion(req, conversation, input, earlier, native()));
    const { own } = await read();
    before = new Set(own.map((row) => String(row._id)));
  };
  const answered = async () => {
    const list = await app()
      .get('/' + id + '/messages')
      .expect(200);
    expect(list.body.data.map((row: ChatMessage) => row.role)).toEqual([
      ...input.map((message) => message.role),
      'assistant',
    ]);
    expect((await read()).own).toHaveLength(input.length + 1);
    expect(await pending().countDocuments()).toBe(0);
  };
  const answer = (chat: ReturnType<typeof start>) =>
    scope(() => chat.answer({ messages: input, response }));

  describe.each([
    ['a new conversation', false],
    ['an existing conversation', true],
  ])('in %s', (_label, existing) => {
    beforeEach(() => prepare(existing));

    it('shows it at once and does not write it again with the answer', async () => {
      const deps = native();
      const reserveChatPublication = jest.fn(deps.reserveChatPublication);
      const chat = start(existing, { ...deps, reserveChatPublication });
      await scope(() => chat.ask(input));
      const early = await read();
      expect(early.own).toHaveLength(input.length);
      expect(early.convo?.agent_id).toBe('agent');
      expect(await pending().countDocuments()).toBe(0);
      await app()
        .get('/' + id)
        .expect(404);
      await answer(chat);
      await answered();
      const late = (await read()).own.filter((row) => row.messageId !== id);
      expect(late).toEqual(early.own);
      expect(reserveChatPublication).toHaveBeenLastCalledWith(user, conversation, true, 0, {
        target: String(early.convo?._id),
      });
    });

    it('leaves nothing of a question it cannot store, and stores it with the answer', async () => {
      const deps = native();
      const saveMessage = jest.fn(deps.saveMessage);
      const chat = start(existing, { ...deps, saveMessage });
      saveMessage.mockImplementationOnce(async (...args) => {
        await deps.saveMessage(...args);
        throw new Error('no database');
      });
      await expect(scope(() => chat.ask(input))).rejects.toThrow(ChatStorageError);
      expect((await read()).own).toHaveLength(0);
      await answer(chat);
      await answered();
    });

    it.each([
      ['stored', true],
      ['not stored', false],
    ])('finds out later that a question was %s', async (_outcome, commits) => {
      const deps = native();
      const reconcileChatPublication = jest.fn(deps.reconcileChatPublication);
      reconcileChatPublication.mockRejectedValueOnce(new Error('no database'));
      const saveConvo = jest.fn(deps.saveConvo);
      saveConvo.mockImplementationOnce(async (...args) => {
        if (commits) await deps.saveConvo(...args);
        throw new Error('no database');
      });
      const chat = start(existing, { ...deps, saveConvo, reconcileChatPublication });
      await expect(scope(() => chat.ask(input))).rejects.toThrow(ChatStorageError);
      await answer(chat);
      await answered();
    });

    it('knows of a question whose ticket the recovery worker finished', async () => {
      const deps = native();
      const chat = start(existing, {
        ...deps,
        async saveConvo(...args) {
          await deps.saveConvo(...args);
          await pending().updateMany({}, { $set: { checkAfter: new Date(0) } });
          await runAsSystem(() => db.repairChatPublications(32));
          throw new Error('lost acknowledgement');
        },
      });
      await scope(() => chat.ask(input));
      expect((await read()).own).toHaveLength(input.length);
    });

    it('refuses the answer while it cannot know, and keeps no part of it', async () => {
      const deps = native();
      const unknown = async () => {
        throw new Error('no database');
      };
      const chat = start(existing, {
        ...deps,
        saveConvo: unknown,
        reconcileChatPublication: unknown,
      });
      await expect(scope(() => chat.ask(input))).rejects.toThrow(ChatStorageError);
      await expect(answer(chat)).rejects.toThrow(ChatStorageError);
      await pending().updateMany({}, { $set: { checkAfter: new Date(0) } });
      await runAsSystem(() => db.repairChatPublications(32));
      expect((await read()).own).toHaveLength(0);
    });

    it('does not bring back a conversation deleted before the answer', async () => {
      const chat = start(existing);
      await scope(() => chat.ask(input));
      await scope(() => db.deleteConvos(user, { conversationId: conversation }));
      await expect(answer(chat)).rejects.toThrow(ChatStorageError);
      expect((await read()).convo).toBeNull();
      expect((await read()).own).toHaveLength(0);
      expect(await pending().countDocuments()).toBe(0);
    });
  });

  it('gives the question the retention that it gets with its answer', async () => {
    before = new Set();
    const temporary = {
      ...req,
      body: { isTemporary: true },
      config: {
        interfaceConfig: {
          retentionMode: RetentionMode.TEMPORARY,
          temporaryChatRetention: 24,
        } as NonNullable<NonNullable<StoredChatOptions['req']>['config']>['interfaceConfig'],
      },
    };
    const chat = createStoredChat({
      req: temporary,
      conversationId: conversation,
      model: 'agent',
      deps: native(),
    });
    await scope(() => chat.ask(input));
    const early = await read();
    expect(early.convo?.isTemporary).toBe(true);
    for (const row of [...early.own, early.convo]) expect(row?.expiredAt).toBeInstanceOf(Date);
    await answer(chat);
    const { own, convo } = await read();
    expect(convo?.expiredAt).toBeInstanceOf(Date);
    expect(own.every((row) => row.isTemporary && row.expiredAt instanceof Date)).toBe(true);
  });
});
