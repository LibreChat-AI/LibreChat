import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { getProductTrackingConfig } from 'librechat-data-provider';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { ConversationMethods, MessageMethods } from '@librechat/data-schemas';
import type { AttachedCodeEnvironmentPolicySettings } from '~/agents/hitl/byom';
import type { TurnConversationRequest } from './save';
import {
  runAfterSeed,
  saveTurnConversation,
  seedTurnConversation,
  getConversationWriteContext,
  recoverTurnMessageReference,
} from './save';
import {
  getCodeApprovalPreservedFields,
  resolvePersistedCodeApprovalMode,
} from '~/agents/hitl/byom';
import { asTurn } from '~/agents/chat/turn.helper';

type Store = Pick<
  ConversationMethods,
  'getConvo' | 'searchConversation' | 'saveConvo' | 'appendConvoMessageReference'
> &
  Pick<MessageMethods, 'saveMessage'>;

let mongoServer: MongoMemoryServer;
let store: Store;

const endpointOptions = { model: 'claude-sonnet', agent_id: 'agent_persisted' };

function createRequest(userId: string): TurnConversationRequest {
  return {
    user: { id: userId },
    body: {},
    conversationCreatedAt: '2026-09-19T12:00:00.000Z',
  };
}

function seedFields(req: TurnConversationRequest, conversationId: string) {
  return {
    req,
    conversationId,
    endpoint: 'agents',
    endpointType: undefined,
    endpointOptions,
    agentId: 'agent_persisted',
    context: 'save.spec seed',
  };
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  const methods = createMethods(mongoose);
  store = {
    getConvo: methods.getConvo,
    searchConversation: methods.searchConversation,
    saveConvo: methods.saveConvo,
    appendConvoMessageReference: methods.appendConvoMessageReference,
    saveMessage: methods.saveMessage,
  };
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.models.Conversation.deleteMany({});
  await mongoose.models.Message.deleteMany({});
  jest.restoreAllMocks();
});

it.each([undefined, 'previous'])(
  'keeps the resumed revision %s after retention reloads the conversation',
  (revision) => {
    const ctx = getConversationWriteContext({
      observedHistory: { revision },
      resolvedConversation: { messageHistoryRevision: 'current' },
    });
    expect(ctx.messageHistoryRevision).toBe(revision);
  },
);

it('carries the project this turn opened, so filing the new chat needs no second check', () => {
  const user = { id: 'user-1' };
  expect(
    getConversationWriteContext({ user, chatProjectContext: { projectId: 'project-1' } }),
  ).toMatchObject({ openedProjectId: 'project-1' });
  expect(getConversationWriteContext({ user, chatProjectContext: null })).not.toHaveProperty(
    'openedProjectId',
  );
});

it('keeps the approved title and provenance on direct error inserts and admission reads', async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const conversationId = randomUUID();
  const req = {
    ...createRequest(userId),
    ...asTurn({ triggered: true }, createRequest(userId)),
    body: {
      newConversationId: conversationId,
      agentTrigger: {
        event: {
          type: 'agent.session.start',
          source: { type: 'internal', id: 'agent-session-start' },
        },
        metadata: { title: 'Approved error chat' },
      },
    },
  };
  const ctx = getConversationWriteContext(req);
  const other = randomUUID();
  await store.saveConvo(ctx, { conversationId: other, endpoint: 'agents' });
  expect(await store.getConvo(userId, other)).not.toHaveProperty('sessionStarted');
  await store.saveConvo(ctx, { conversationId, endpoint: 'agents' });
  expect(await store.getConvo(userId, conversationId)).toMatchObject({
    title: 'Approved error chat',
    sessionStarted: true,
  });
  await store.saveConvo(
    { userId },
    { conversationId, title: 'Renamed' },
    { titleSource: 'manual' },
  );
  await store.saveConvo(ctx, { conversationId, endpoint: 'agents' });
  const row = await store.searchConversation(conversationId, '-messages +sessionStarted');
  expect(row).toMatchObject({ title: 'Renamed', titleSetByUser: true, sessionStarted: true });
  expect(row).not.toHaveProperty('messages');
  const unsigned = getConversationWriteContext({ ...req, ...asTurn({ triggered: false }, req) });
  expect(unsigned).not.toHaveProperty('initialSession');
});

describe('seedTurnConversation', () => {
  it('creates the row a deferred first message has not written yet', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = createRequest(userId);
    const messageFind = jest.spyOn(mongoose.models.Message, 'find');

    await seedTurnConversation(store, seedFields(req, conversationId));

    const row = await store.getConvo(userId, conversationId);
    expect(row).toMatchObject({
      conversationId,
      endpoint: 'agents',
      model: 'claude-sonnet',
      agent_id: 'agent_persisted',
      messages: [],
    });
    expect(row?.createdAt?.toISOString()).toBe('2026-09-19T12:00:00.000Z');
    /** The seed knows the row holds no messages, so it never reads the message list. */
    expect(messageFind).not.toHaveBeenCalled();
    expect(req.resolvedConversation).toMatchObject({ conversationId });
  });

  it('lets the deferred message save reuse the seeded row and append its message', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = createRequest(userId);
    await seedTurnConversation(store, seedFields(req, conversationId));
    const getConvo = jest.spyOn(store, 'getConvo');

    const ctx = getConversationWriteContext(req);
    const saved = await store.saveMessage(ctx, {
      messageId: randomUUID(),
      conversationId,
      text: 'Summarize the attached sheet',
      isCreatedByUser: true,
      user: userId,
    });
    const { initialized } = await saveTurnConversation(store, {
      ...seedFields(req, conversationId),
      context: 'save.spec message',
      ctx,
      savedMessageId: saved?._id,
    });

    expect(initialized).toBe(true);
    expect(getConvo).not.toHaveBeenCalled();
    const row = await store.getConvo(userId, conversationId);
    expect(row?.messages?.map(String)).toEqual([String(saved?._id)]);
    expect(row).toMatchObject({ model: 'claude-sonnet', agent_id: 'agent_persisted' });
  });

  it('leaves an existing conversation to the message save', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    await store.saveConvo(
      { userId },
      { conversationId, endpoint: 'openAI', model: 'gpt-4o', title: 'Existing chat' },
    );
    const before = await store.getConvo(userId, conversationId);
    const saveConvo = jest.spyOn(store, 'saveConvo');

    await seedTurnConversation(store, seedFields(createRequest(userId), conversationId));

    expect(saveConvo).not.toHaveBeenCalled();
    const after = await store.getConvo(userId, conversationId);
    expect(after).toMatchObject({ endpoint: 'openAI', model: 'gpt-4o', title: 'Existing chat' });
    expect(after?.updatedAt).toEqual(before?.updatedAt);
  });

  it('never creates a subagent thread row, which only its parent run may create', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = {
      ...createRequest(userId),
      ...asTurn({ eventBinding: { parentConversationId: randomUUID() } }, createRequest(userId)),
    };

    await seedTurnConversation(store, seedFields(req, conversationId));

    await expect(store.getConvo(userId, conversationId)).resolves.toBeNull();
  });

  it('stamps a temporary chat with its retention', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = { ...createRequest(userId), body: { isTemporary: true } };

    await seedTurnConversation(store, seedFields(req, conversationId));

    const row = await store.getConvo(userId, conversationId);
    expect(row?.isTemporary).toBe(true);
    expect(row?.expiredAt).toBeInstanceOf(Date);
  });

  it('settles instead of rejecting when the lookup fails, so the message still saves', async () => {
    const failingStore = {
      ...store,
      getConvo: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };

    await expect(
      seedTurnConversation(
        failingStore,
        seedFields(createRequest(new mongoose.Types.ObjectId().toString()), randomUUID()),
      ),
    ).resolves.toBeUndefined();
  });

  it('does nothing for a request without a user', async () => {
    const saveConvo = jest.spyOn(store, 'saveConvo');

    await seedTurnConversation(store, seedFields({ body: {} }, randomUUID()));

    expect(saveConvo).not.toHaveBeenCalled();
  });
});

describe('code approval mode across workspace choices', () => {
  const permissive: AttachedCodeEnvironmentPolicySettings = {
    configSchema: {
      permissions: {
        fileWrite: { allowed: ['allow', 'ask'], default: 'ask' },
        commandExecution: { allowed: ['allow', 'ask'], default: 'ask' },
      },
    },
  };
  const restricted: AttachedCodeEnvironmentPolicySettings = {
    configSchema: { permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } } },
  };

  /** One turn's save as `AgentClient` and `BaseClient` perform it: the row admission loaded is
   *  the existing one, and a key the options omit is `$unset` from it unless the write keeps it.
   *  `loadedId` names the row admission loaded when the turn is saved under another id. */
  const saveTurn = async (
    userId: string,
    conversationId: string,
    requested: unknown,
    targets: Array<[string, AttachedCodeEnvironmentPolicySettings]>,
    loadedId = conversationId,
  ) => {
    const req = createRequest(userId);
    req.resolvedConversation = await store.getConvo(userId, loadedId);
    const policies = targets.map(([, policy]) => policy);
    const codeApprovalMode = resolvePersistedCodeApprovalMode({ requested, policies });
    await saveTurnConversation(store, {
      ...seedFields(req, conversationId),
      endpointOptions: {
        ...endpointOptions,
        ...(codeApprovalMode != null && { codeApprovalMode }),
      },
      preservedFields: getCodeApprovalPreservedFields(policies),
      context: 'save.spec approval mode',
      ctx: getConversationWriteContext(req),
    });
    return (await store.getConvo(userId, conversationId))?.codeApprovalMode;
  };

  it('keeps the pick through a turn without a workspace and revalidates it on return', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const attached: Array<[string, AttachedCodeEnvironmentPolicySettings]> = [
      ['terra', permissive],
    ];

    expect(await saveTurn(userId, conversationId, 'fullAccess', attached)).toBe('fullAccess');
    /** A current client sends the gated `ask`; an older one still sends the remembered pick. */
    expect(await saveTurn(userId, conversationId, 'ask', [])).toBe('fullAccess');
    expect(await saveTurn(userId, conversationId, 'fullAccess', [])).toBe('fullAccess');
    await expect(saveTurn(userId, conversationId, 'unrestricted', [])).rejects.toThrow(
      'not permitted',
    );

    expect(await saveTurn(userId, conversationId, 'fullAccess', attached)).toBe('fullAccess');
    await expect(
      saveTurn(userId, conversationId, 'fullAccess', [['terra', restricted]]),
    ).rejects.toThrow('not permitted');
    expect(await saveTurn(userId, conversationId, 'ask', attached)).toBe('ask');
    expect(await saveTurn(userId, conversationId, undefined, attached)).toBeUndefined();
  });

  it('leaves a new chat without a mode until a turn with a workspace validates one', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();

    /** The gated `ask` a current client sends must not replace the remembered pick the composer
     *  offers a chat that stores no mode of its own. */
    expect(await saveTurn(userId, conversationId, 'ask', [])).toBeUndefined();
    expect(await saveTurn(userId, conversationId, 'fullAccess', [])).toBeUndefined();
    expect(await saveTurn(userId, randomUUID(), undefined, [])).toBeUndefined();
    expect(await saveTurn(userId, conversationId, 'acceptEdits', [['terra', permissive]])).toBe(
      'acceptEdits',
    );
    expect(await saveTurn(userId, conversationId, 'ask', [])).toBe('acceptEdits');
  });

  it('keeps the mode of a conversation the turn is saved under instead of the loaded one', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const source = randomUUID();
    const target = randomUUID();
    const attached: Array<[string, AttachedCodeEnvironmentPolicySettings]> = [
      ['terra', permissive],
    ];

    expect(await saveTurn(userId, source, 'fullAccess', attached)).toBe('fullAccess');
    expect(await saveTurn(userId, target, 'acceptEdits', attached)).toBe('acceptEdits');
    expect(await saveTurn(userId, target, 'ask', [], source)).toBe('acceptEdits');
    expect((await store.getConvo(userId, source))?.codeApprovalMode).toBe('fullAccess');
  });
});

describe('saveTurnConversation reply stamp', () => {
  const saveReply = async (reply: { content?: unknown; text?: string }) => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = createRequest(userId);
    const ctx = getConversationWriteContext(req);
    const messageId = randomUUID();
    await saveTurnConversation(store, {
      ...seedFields(req, conversationId),
      context: 'save.spec reply',
      ctx,
      reply: { messageId, ...reply },
    });
    return { row: await store.getConvo(userId, conversationId), messageId };
  };

  it('stamps a reply a reader can open', async () => {
    const { row, messageId } = await saveReply({ content: [{ type: 'text', text: 'Done.' }] });

    expect(row?.lastResponseAt).toBeInstanceOf(Date);
    expect(row?.lastResponseMessageId).toBe(messageId);
  });

  /* Acknowledgement requires the stamped reply to be on screen, so a row that renders nothing
     would leave a dot that opening the conversation could never clear. */
  it('does not stamp a reply that persisted nothing to read', async () => {
    const { row } = await saveReply({ content: [], text: '  ' });

    expect(row?.lastResponseAt).toBeUndefined();
    expect(row?.lastResponseMessageId).toBeUndefined();
  });
});

describe('recoverTurnMessageReference', () => {
  /** The whole failure path, in order: the user-message write fails and is swallowed, the
   *  response's write creates the row referencing only itself, the terminal retries the user
   *  row with a bare `saveMessage` that never touches the conversation, and the recovery
   *  carries the reference the turn would otherwise have lost for good. */
  const runFailedUserWriteTurn = async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const req = createRequest(userId);
    const ctx = getConversationWriteContext(req);

    const responseRow = await store.saveMessage(ctx, {
      messageId: randomUUID(),
      conversationId,
      text: 'Answer',
      isCreatedByUser: false,
    });
    await saveTurnConversation(store, {
      ...seedFields(req, conversationId),
      ctx,
      savedMessageId: responseRow?._id,
    });

    /** The retry: the row is restored, the conversation is not told. */
    const recoveredUserRow = await store.saveMessage(ctx, {
      messageId: randomUUID(),
      conversationId,
      text: 'First message',
      isCreatedByUser: true,
    });

    return { userId, conversationId, ctx, responseRow, recoveredUserRow };
  };

  it('appends a recovered reference the conversation never received', async () => {
    const turn = await runFailedUserWriteTurn();
    const before = await store.getConvo(turn.userId, turn.conversationId);
    expect(before?.messages?.map(String)).toEqual([String(turn.responseRow?._id)]);

    const wrote = await recoverTurnMessageReference(store, {
      userId: turn.userId,
      conversationId: turn.conversationId,
      messageId: String(turn.recoveredUserRow?._id),
      alreadyRecorded: false,
      managesConversation: true,
      context: 'save.spec recovery',
    });

    expect(wrote).toBe(true);
    const row = await store.getConvo(turn.userId, turn.conversationId);
    expect(row?.messages?.map(String)).toEqual(
      [turn.responseRow?._id, turn.recoveredUserRow?._id].map(String),
    );
  });

  it('is idempotent, so a repeated recovery cannot duplicate the reference', async () => {
    const turn = await runFailedUserWriteTurn();
    const recovery = {
      userId: turn.userId,
      conversationId: turn.conversationId,
      messageId: String(turn.recoveredUserRow?._id),
      alreadyRecorded: false,
      managesConversation: true,
      context: 'save.spec recovery',
    };

    await recoverTurnMessageReference(store, recovery);
    await recoverTurnMessageReference(store, recovery);

    const row = await store.getConvo(turn.userId, turn.conversationId);
    expect(row?.messages?.map(String)).toEqual(
      [turn.responseRow?._id, turn.recoveredUserRow?._id].map(String),
    );
  });

  /** A repair is bookkeeping beside an already-durable row, so it reorders nothing. */
  it('does not count as activity, leaving the sidebar order alone', async () => {
    const turn = await runFailedUserWriteTurn();
    const before = await store.getConvo(turn.userId, turn.conversationId);

    await recoverTurnMessageReference(store, {
      userId: turn.userId,
      conversationId: turn.conversationId,
      messageId: String(turn.recoveredUserRow?._id),
      alreadyRecorded: false,
      managesConversation: true,
      context: 'save.spec recovery',
    });

    const after = await store.getConvo(turn.userId, turn.conversationId);
    expect(after?.updatedAt?.getTime()).toBe(before?.updatedAt?.getTime());
  });

  it.each([
    ['the reference is already recorded', { alreadyRecorded: true, managesConversation: true }],
    ['the turn does not own the row', { alreadyRecorded: false, managesConversation: false }],
  ])('writes nothing when %s', async (_label, overrides) => {
    const turn = await runFailedUserWriteTurn();
    const append = jest.spyOn(store, 'appendConvoMessageReference');

    const wrote = await recoverTurnMessageReference(store, {
      userId: turn.userId,
      conversationId: turn.conversationId,
      messageId: String(turn.recoveredUserRow?._id),
      context: 'save.spec recovery',
      ...overrides,
    });

    expect(wrote).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no recovered row to reference', undefined],
    ['the recovered id is empty', ''],
  ])('writes nothing when %s', async (_label, messageId) => {
    const turn = await runFailedUserWriteTurn();
    const append = jest.spyOn(store, 'appendConvoMessageReference');

    const wrote = await recoverTurnMessageReference(store, {
      userId: turn.userId,
      conversationId: turn.conversationId,
      messageId,
      alreadyRecorded: false,
      managesConversation: true,
      context: 'save.spec recovery',
    });

    expect(wrote).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it('never creates a row of its own', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();

    const wrote = await recoverTurnMessageReference(store, {
      userId,
      conversationId,
      messageId: new mongoose.Types.ObjectId().toString(),
      alreadyRecorded: false,
      managesConversation: true,
      context: 'save.spec recovery',
    });

    expect(wrote).toBe(true);
    expect(await store.getConvo(userId, conversationId)).toBeNull();
  });

  /** The repair must never take a turn down with it: the message it points at is already
   *  durable, and the reference is the only thing at stake. */
  it('reports failure instead of throwing when the append fails', async () => {
    const turn = await runFailedUserWriteTurn();
    jest
      .spyOn(store, 'appendConvoMessageReference')
      .mockRejectedValue(new Error('Error appending the message reference'));

    await expect(
      recoverTurnMessageReference(store, {
        userId: turn.userId,
        conversationId: turn.conversationId,
        messageId: String(turn.recoveredUserRow?._id),
        alreadyRecorded: false,
        managesConversation: true,
        context: 'save.spec recovery',
      }),
    ).resolves.toBe(false);
  });
});

describe('runAfterSeed', () => {
  it('holds the write while the seed is in flight', async () => {
    let finishSeed: () => void = () => undefined;
    const seed = new Promise<void>((resolve) => {
      finishSeed = resolve;
    });
    const write = jest.fn().mockResolvedValue('written');

    const pending = runAfterSeed(seed, write)();
    expect(write).not.toHaveBeenCalled();

    finishSeed();
    await expect(pending).resolves.toBe('written');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('starts the write synchronously once the seed has landed', async () => {
    const seed = Promise.resolve();
    const write = jest.fn().mockResolvedValue('written');
    const start = runAfterSeed(seed, write);
    await seed;
    await Promise.resolve();

    void start();

    expect(write).toHaveBeenCalledTimes(1);
  });
});

it('records one conversation start after the insert, never on later saves', async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const req: TurnConversationRequest = {
    ...createRequest(userId),
    productTracking: getProductTrackingConfig({ productTracking: { enabled: true } }),
    productTracker: jest.fn(),
  };
  const fields = seedFields(req, randomUUID());
  await seedTurnConversation(store, fields);
  await seedTurnConversation(store, fields);
  expect(req.productTracker).toHaveBeenCalledTimes(1);
  expect(req.productTracker).toHaveBeenCalledWith({
    name: 'librechat.chat.conversation.started',
    feature: 'chat',
    conversationId: fields.conversationId,
  });
});
