import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { IAgentQueuedTurn, IMongoFile } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '~/agents/chat/origin';
import { createFileProvisionRecovery, withFileDeletion } from './operations';
import { getInitializationFailure } from '~/agents/failures/initialization';
import { handleAgentQueuedTurnEnqueue } from '~/agents/queuedTurnHttp';
import { AttachmentObjectNotFoundError } from './encode/utils';
import { discoverConnectedAgents } from '~/agents/discovery';
import { admitChatTurn } from '~/agents/chat/admission';
import { initializeAgent } from '~/agents/initialize';
import { sweepExpiredFiles } from './sweep';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let models: ReturnType<typeof createModels>;
const userId = new mongoose.Types.ObjectId();
const user = userId.toString();
const otherUserId = new mongoose.Types.ObjectId();
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  methods = createMethods(mongoose);
  await Promise.all([
    models.File.createIndexes(),
    models.Conversation.createIndexes(),
    models.AgentQueuedTurn.createIndexes(),
  ]);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await Promise.all([
    models.File.deleteMany({}),
    models.Message.deleteMany({}),
    models.Conversation.deleteMany({}),
    models.AgentQueuedTurn.deleteMany({}),
    models.AgentQueuedTurnSequence.deleteMany({}),
  ]);
});

async function createUpload(extra: Partial<IMongoFile> = {}) {
  const file_id = randomUUID();
  await models.File.create({
    user: userId,
    file_id,
    context: 'message_attachment',
    filename: 'notes.txt',
    filepath: `${file_id}.txt`,
    type: 'text/plain',
    bytes: 12,
    ...extra,
  });
  return file_id;
}

async function createConversation(
  extra: { expiredAt?: Date; isTemporary?: boolean; tenantId?: string } = {},
) {
  const conversationId = randomUUID();
  await models.Conversation.create({
    user,
    conversationId,
    endpoint: 'agents',
    agent_id: 'agent_1',
    ...extra,
  });
  return conversationId;
}

function createDeleteSweep() {
  const storage = { ...methods, recovery: createFileProvisionRecovery() };
  return jest.fn(
    async ({
      files,
    }: {
      files: Array<{ file_id: string; updatedAt?: Date; expiredAt?: Date | null }>;
    }) => {
      const [file] = files;
      try {
        await withFileDeletion({
          file: { ...file, user, tenantId: undefined },
          userId: user,
          storage,
          operation: async (primaryDeleted) => {
            primaryDeleted(true);
          },
        });
        await models.File.deleteOne({ file_id: file.file_id });
        return { deletedFileIds: [file.file_id], failedFileIds: [] };
      } catch {
        return { deletedFileIds: [], failedFileIds: [file.file_id] };
      }
    },
  );
}

function queuedTurnDeps(
  overrides: Partial<Parameters<typeof handleAgentQueuedTurnEnqueue>[2]> = {},
): Parameters<typeof handleAgentQueuedTurnEnqueue>[2] {
  return {
    methods,
    lifecycle: {
      schedule: jest.fn(async () => 'delivery-1'),
      cancel: jest.fn(),
    },
    getFiles: methods.getFiles as Parameters<typeof handleAgentQueuedTurnEnqueue>[2]['getFiles'],
    checkAgentAccess: jest.fn(async () => true),
    ...overrides,
  };
}

function admissionDeps(
  extra: Partial<Parameters<typeof admitChatTurn>[2]> = {},
): Parameters<typeof admitChatTurn>[2] {
  return {
    claimSessionStart: jest.fn(async () => false),
    saveStartNotes: jest.fn(async () => {}),
    addPluginNotes: jest.fn(async () => true),
    getFiles: methods.getFiles,
    holdFiles: methods.holdFiles,
    getMessages: methods.getMessages,
    ...extra,
  };
}

it('leaves a refused upload temporary and keeps it once accepted even if scheduling fails', async () => {
  const conversationId = await createConversation();
  const expiresAt = new Date(Date.now() + HOUR);
  const file_id = await createUpload({ expiresAt, temp_file_id: 'draft' });
  const second = await createUpload({ expiresAt });
  const body = {
    conversationId,
    parentMessageId: 'parent-1',
    clientRequestId: 'overflow',
    text: 'follow up',
    files: [{ file_id }, { file_id: second }],
  };
  await models.AgentQueuedTurn.collection.insertMany(
    Array.from({ length: 100 }, (_, activeSlot) => ({
      user: userId,
      conversationId,
      activeSlot,
      clientRequestId: randomUUID(),
      status: 'queued',
      sequence: activeSlot + 1,
    })),
  );
  const enqueue = () =>
    handleAgentQueuedTurnEnqueue(
      { id: user },
      body,
      queuedTurnDeps({
        lifecycle: {
          schedule: async () => {
            throw new Error('offline');
          },
          cancel: jest.fn(),
        },
      }),
    );
  expect(await enqueue()).toMatchObject({ status: 429 });
  expect(await models.File.findOne({ file_id }).lean()).toMatchObject({
    expiresAt,
    temp_file_id: 'draft',
    usage: 0,
  });
  await models.AgentQueuedTurn.deleteMany({ conversationId });
  const update = models.File.collection.updateMany.bind(models.File.collection);
  jest
    .spyOn(models.File.collection, 'updateMany')
    .mockImplementationOnce(update)
    .mockImplementationOnce(async (filter, change, options) => {
      await update({ ...filter, file_id }, change, options);
      throw new Error('interrupted after the first upload');
    });
  expect(await enqueue()).toMatchObject({ status: 503, body: { code: 'FILE_RETENTION_FAILED' } });
  expect(await methods.listActiveAgentQueuedTurns({ user: userId, conversationId })).toEqual([]);
  expect(
    (await models.File.findOne({ file_id }).select('+retentionHold').lean())?.retentionHold,
  ).toBeInstanceOf(Date);
  // The retry arrives late enough that the ordinary file hold must renew the mark.
  const due = new Date(Date.now() + HOUR);
  await models.File.updateOne({ file_id }, { $set: { retentionHold: due, queuedUploadHold: due } });
  for (let i = 0; i < 2; i++) {
    expect(await enqueue()).toMatchObject({
      status: 503,
      body: { code: 'QUEUED_TURN_SCHEDULING_PENDING' },
    });
    for (const id of [file_id, second]) {
      const kept = await models.File.findOne({ file_id: id }).select('+retentionHold').lean();
      expect(kept?.retentionHold).toBeUndefined();
      expect(kept?.expiresAt).toBeUndefined();
      expect(kept?.usage).toBe(1);
    }
  }
});

it('queues nothing when an upload vanishes while the turn is saved', async () => {
  const conversationId = await createConversation();
  const expiresAt = new Date(Date.now() + HOUR);
  const [kept, early, late] = await Promise.all(
    [0, 1, 2].map(() => createUpload({ expiresAt, temp_file_id: 'draft' })),
  );
  const enqueue = (file_id: string, overrides?: Parameters<typeof queuedTurnDeps>[0]) =>
    handleAgentQueuedTurnEnqueue(
      { id: user },
      {
        conversationId,
        parentMessageId: 'parent-1',
        clientRequestId: file_id,
        text: 'follow up',
        files: [{ file_id: kept }, { file_id }],
      },
      queuedTurnDeps(overrides),
    );
  const refused = { status: 400, body: { code: 'INVALID_FILES' } };

  const getFiles: typeof methods.getFiles = async (...args) => {
    const files = await methods.getFiles(...args);
    await models.File.deleteOne({ file_id: early });
    return files;
  };
  expect(
    await enqueue(early, { getFiles: getFiles as ReturnType<typeof queuedTurnDeps>['getFiles'] }),
  ).toEqual(refused);
  // The other upload is still the draft it was.
  expect(await models.File.findOne({ file_id: kept }).lean()).toMatchObject({
    expiresAt,
    temp_file_id: 'draft',
    usage: 0,
  });

  const create = models.AgentQueuedTurn.create.bind(models.AgentQueuedTurn);
  jest.spyOn(models.AgentQueuedTurn, 'create').mockImplementationOnce((async (row: object) => {
    await models.File.deleteOne({ file_id: late });
    return create(row);
  }) as unknown as typeof models.AgentQueuedTurn.create);
  expect(await enqueue(late)).toEqual(refused);
  expect(await models.AgentQueuedTurn.countDocuments()).toBe(0);
});

it('keeps a dated file for a waiting queued turn past its end date and releases it after cancellation', async () => {
  const now = Date.now();
  const expiredAt = new Date(now + HOUR);
  const conversationId = await createConversation();
  const file_id = await createUpload({ expiredAt });

  const queued = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-hold-1',
      text: 'analyze this',
      files: [{ file_id }],
    },
    queuedTurnDeps(),
  );

  expect(queued.status).toBe(202);
  const held = await models.File.findOne({ file_id }).select('+retentionHold').lean();
  expect(held?.expiredAt ?? null).toBeNull();
  expect(held?.retentionHold).toBeInstanceOf(Date);

  // Past the original end date: sweep must not remove the file while the turn waits.
  const processDeleteRequest = createDeleteSweep();
  const afterOriginalExpiry = new Date(now + 2 * HOUR);
  expect(
    await sweepExpiredFiles(
      { limit: 10 },
      {
        getExpiredFiles: (limit) => methods.getExpiredFiles(limit, { now: afterOriginalExpiry }),
        processDeleteRequest,
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        logger,
      },
    ),
  ).toEqual({ scanned: 0, deleted: 0, failed: 0 });
  expect(processDeleteRequest).not.toHaveBeenCalled();

  // Release check past RECHECK_MS must keep the file while the turn is queued or claimed.
  const recheckAt = new Date(now + 30 * HOUR);
  expect(await methods.releaseHeldFiles(10, { now: recheckAt })).toEqual({
    examined: 1,
    released: 0,
  });

  const turnId = (queued.body.receipt as { queuedTurnId: string }).queuedTurnId;
  await models.AgentQueuedTurn.updateOne({ _id: turnId }, { $set: { status: 'claimed' } });
  const whileClaimedAt = new Date(recheckAt.getTime() + 30 * HOUR);
  expect(await methods.releaseHeldFiles(10, { now: whileClaimedAt })).toEqual({
    examined: 1,
    released: 0,
  });

  // Lookup on AgentQueuedTurn must use an index rather than scanning the full collection.
  const explained = (await models.AgentQueuedTurn.collection
    .find({
      tenantId: null,
      'files.0': { $exists: true },
      'files.file_id': { $in: [file_id] },
      status: { $in: ['reserving', 'queued', 'claimed'] },
    })
    .explain('executionStats')) as {
    queryPlanner?: { winningPlan?: unknown };
  };
  expect(JSON.stringify(explained.queryPlanner?.winningPlan)).toContain('IXSCAN');
  expect(JSON.stringify(explained.queryPlanner?.winningPlan)).not.toContain('COLLSCAN');

  // Cancelling the turn lets releaseHeldFiles restore the end date so the sweep deletes it.
  await models.AgentQueuedTurn.updateOne({ _id: turnId }, { $set: { status: 'queued' } });
  await methods.cancelAgentQueuedTurn({
    user: userId,
    conversationId,
    queuedTurnId: turnId,
    settledAt: whileClaimedAt,
  });

  const afterCancelAt = new Date(whileClaimedAt.getTime() + 30 * HOUR);
  expect(await methods.releaseHeldFiles(10, { now: afterCancelAt })).toEqual({
    examined: 1,
    released: 1,
  });
  const released = await models.File.findOne({ file_id }).select('+retentionHold').lean();
  expect(released?.expiredAt).toBeInstanceOf(Date);
  expect(released?.retentionHold ?? null).toBeNull();

  expect(
    await sweepExpiredFiles(
      { limit: 10 },
      {
        getExpiredFiles: (limit) => methods.getExpiredFiles(limit, { now: afterCancelAt }),
        processDeleteRequest,
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        logger,
      },
    ),
  ).toEqual({ scanned: 1, deleted: 1, failed: 0 });
  expect(await models.File.countDocuments({ file_id })).toBe(0);
});

it('holds temporary-chat queued turns only until chat expiry and keeps shared files until the last waiting turn settles', async () => {
  const now = Date.now();
  const early = new Date(now + DAY);
  const chatEnd = new Date(now + 5 * DAY);
  const tempConvoId = await createConversation({ isTemporary: true, expiredAt: chatEnd });
  const tempFileId = await createUpload({ expiredAt: early });

  const tempQueued = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId: tempConvoId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-temp-1',
      text: 'in temp chat',
      files: [{ file_id: tempFileId }],
    },
    queuedTurnDeps(),
  );
  expect(tempQueued.status).toBe(202);
  const tempFile = await models.File.findOne({ file_id: tempFileId })
    .select('+retentionHold')
    .lean();
  expect(tempFile?.expiredAt?.getTime()).toBe(chatEnd.getTime());
  expect(tempFile?.retentionHold ?? null).toBeNull();

  const permConvoId = await createConversation();
  const sharedFileId = await createUpload({ expiredAt: early });
  const first = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId: permConvoId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-shared-1',
      text: 'first queued turn',
      files: [{ file_id: sharedFileId }],
    },
    queuedTurnDeps(),
  );
  const second = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId: permConvoId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-shared-2',
      text: 'second queued turn',
      files: [{ file_id: sharedFileId }],
    },
    queuedTurnDeps(),
  );
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);

  const firstId = (first.body.receipt as { queuedTurnId: string }).queuedTurnId;
  const secondId = (second.body.receipt as { queuedTurnId: string }).queuedTurnId;
  await methods.cancelAgentQueuedTurn({
    user: userId,
    conversationId: permConvoId,
    queuedTurnId: firstId,
    settledAt: new Date(now),
  });
  const check1 = new Date(now + 3 * DAY);
  expect(await methods.releaseHeldFiles(10, { now: check1 })).toEqual({ examined: 1, released: 0 });

  await methods.cancelAgentQueuedTurn({
    user: userId,
    conversationId: permConvoId,
    queuedTurnId: secondId,
    settledAt: check1,
  });
  const check2 = new Date(check1.getTime() + 2 * DAY);
  expect(await methods.releaseHeldFiles(10, { now: check2 })).toEqual({ examined: 1, released: 1 });
});

it('refuses files being deleted on queueing, handles sweep race, and keeps clientRequestId replays working', async () => {
  const conversationId = await createConversation();
  const deletingId = await createUpload({
    storageOperations: { deleting: 'tok-active', deletionPending: true },
  });
  const pendingId = await createUpload({
    storageOperations: { deletionPending: true },
  });

  for (const [label, file_id] of [
    ['deleting', deletingId],
    ['pending', pendingId],
  ] as const) {
    const res = await handleAgentQueuedTurnEnqueue(
      { id: user },
      {
        conversationId,
        parentMessageId: 'parent-1',
        clientRequestId: `req-${label}`,
        text: 'attach deleting file',
        files: [{ file_id }],
      },
      queuedTurnDeps(),
    );
    expect(res).toEqual({ status: 400, body: { code: 'INVALID_FILES' } });
  }
  expect(await models.AgentQueuedTurn.countDocuments({ conversationId })).toBe(0);

  // Sweep claims the file between getFiles and the hold/usage write.
  const racedId = await createUpload({ expiredAt: new Date(Date.now() - 1000) });
  const racedDoc = await models.File.findOne({ file_id: racedId }).lean();
  let claimedDuringCheck = false;
  const racedGetFiles: NonNullable<
    Parameters<typeof handleAgentQueuedTurnEnqueue>[2]['getFiles']
  > = async (filter, sort, select) => {
    const docs = await methods.getFiles(filter, sort as never, select as never);
    if (!claimedDuringCheck && racedDoc) {
      claimedDuringCheck = true;
      await methods.acquireFileDeletion({
        file_id: racedId,
        userId: user,
        tenantId: null,
        token: 'sweep-winner',
        updatedAt: racedDoc.updatedAt,
        expiredAt: racedDoc.expiredAt,
      });
    }
    return docs;
  };
  const racedRes = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-raced',
      text: 'raced with sweep',
      files: [{ file_id: racedId }],
    },
    queuedTurnDeps({ getFiles: racedGetFiles }),
  );
  expect(racedRes).toEqual({ status: 400, body: { code: 'INVALID_FILES' } });
  expect(await models.AgentQueuedTurn.countDocuments({ conversationId })).toBe(0);

  // Replay by clientRequestId succeeds even after the file starts deleting.
  const liveId = await createUpload();
  const body = {
    conversationId,
    parentMessageId: 'parent-1',
    clientRequestId: 'req-replay-1',
    text: 'replay me',
    files: [{ file_id: liveId }],
  };
  const first = await handleAgentQueuedTurnEnqueue({ id: user }, body, queuedTurnDeps());
  expect(first.status).toBe(202);
  await models.File.updateOne(
    { file_id: liveId },
    { $set: { storageOperations: { deleting: 'later', deletionPending: true } } },
  );
  const replayed = await handleAgentQueuedTurnEnqueue({ id: user }, body, queuedTurnDeps());
  expect(replayed.status).toBe(202);
  expect((replayed.body.receipt as IAgentQueuedTurn & { queuedTurnId: string }).queuedTurnId).toBe(
    (first.body.receipt as { queuedTurnId: string }).queuedTurnId,
  );

  // A transient retention failure on a live file keeps 503 FILE_RETENTION_FAILED.
  const transientId = await createUpload({ expiresAt: new Date(Date.now() + HOUR) });
  jest.spyOn(models.File.collection, 'updateMany').mockRejectedValueOnce(new Error('offline'));
  const unretainedRes = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-transient-unretained',
      text: 'transient miss',
      files: [{ file_id: transientId }],
    },
    queuedTurnDeps(),
  );
  expect(unretainedRes).toEqual({ status: 503, body: { code: 'FILE_RETENTION_FAILED' } });

  jest.spyOn(models.File.collection, 'find').mockImplementationOnce(() => {
    throw new Error('temporary database hiccup');
  });
  const holdErrorRes = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-transient-hold',
      text: 'transient hold error',
      files: [{ file_id: transientId }],
    },
    queuedTurnDeps({
      getFiles: async () => [await models.File.findOne({ file_id: transientId }).lean().orFail()],
    }),
  );
  expect(holdErrorRes).toEqual({ status: 503, body: { code: 'FILE_RETENTION_FAILED' } });
});

it('refuses only newly attached deleting files on send while allowing unknown ids, history replays, and edits carrying sibling files', async () => {
  const conversationId = await createConversation();
  const deletingId = await createUpload({
    storageOperations: { deleting: 'tok-active', deletionPending: true },
  });
  const pendingId = await createUpload({
    storageOperations: { deletionPending: true },
  });
  const trashedId = await createUpload({ trashedAt: new Date() });
  const foreignId = await createUpload({ user: otherUserId });
  const otherTenantId = await createUpload({ tenantId: 'tenant-other' });
  const recoveredId = await createUpload({ storageOperations: {} });

  // Newly attached deleting and pending-deletion files are refused before anything is saved.
  for (const file_id of [deletingId, pendingId]) {
    let caught: unknown;
    try {
      await admitChatTurn(
        {
          user: { id: user },
          body: { files: [{ file_id }] },
        },
        { text: 'hello', conversationId, isNew: false },
        admissionDeps(),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AttachmentObjectNotFoundError);
    expect(getInitializationFailure(caught)).toMatchObject({
      status: 400,
      code: 'ATTACHMENT_OBJECT_NOT_FOUND',
    });
  }

  // Unknown, trashed, other-user, other-tenant, and cleanly recovered ids stay as on dev.
  for (const file_id of ['unknown-file-id', trashedId, foreignId, otherTenantId, recoveredId]) {
    await expect(
      admitChatTurn(
        { user: { id: user }, body: { files: [{ file_id }] } },
        { text: 'hello again', conversationId, isNew: false },
        admissionDeps(),
      ),
    ).resolves.toBeUndefined();
  }

  // Regenerating or continuing history that names a file being deleted keeps working.
  await expect(
    admitChatTurn(
      {
        user: { id: user },
        body: {
          isRegenerate: true,
          overrideParentMessageId: 'msg-1',
          files: [{ file_id: deletingId }],
        },
      },
      { text: 'old prompt', conversationId, isNew: false },
      admissionDeps(),
    ),
  ).resolves.toBeUndefined();

  await expect(
    admitChatTurn(
      {
        user: { id: user },
        body: {
          isContinued: true,
          overrideParentMessageId: 'msg-1',
          files: [{ file_id: pendingId }],
        },
      },
      { text: 'continue', conversationId, isNew: false },
      admissionDeps(),
    ),
  ).resolves.toBeUndefined();

  // Editing or retrying an existing user message carrying a deleting file keeps working.
  await models.Message.create({
    messageId: 'saved-user-msg',
    conversationId,
    parentMessageId: '00000000-0000-0000-0000-000000000000',
    user,
    sender: 'User',
    text: 'original prompt',
    isCreatedByUser: true,
    files: [{ file_id: deletingId }],
  });
  await expect(
    admitChatTurn(
      {
        user: { id: user },
        body: {
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          files: [{ file_id: deletingId }],
        },
      },
      { text: 'edited prompt', conversationId, isNew: false },
      admissionDeps(),
    ),
  ).resolves.toBeUndefined();

  // Adding a brand-new deleting file alongside a carried-over file is still refused.
  await expect(
    admitChatTurn(
      {
        user: { id: user },
        body: {
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          files: [{ file_id: deletingId }, { file_id: pendingId }],
        },
      },
      { text: 'edited with bad new file', conversationId, isNew: false },
      admissionDeps(),
    ),
  ).rejects.toThrow(AttachmentObjectNotFoundError);
});

it('allows a paused-run connected agent and an already-queued turn to run when a file is being deleted', async () => {
  const conversationId = await createConversation();
  const deletingId = await createUpload({
    storageOperations: { deleting: 'tok-active', deletionPending: true },
  });
  const recoveredId = await createUpload({ storageOperations: {} });

  // Approving a paused run with a connected agent succeeds while its file is being deleted.
  const prevApiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-key';
  try {
    const loadTools = jest.fn(async () => ({
      tools: [],
      toolContextMap: {},
      dynamicToolContextMap: {},
      toolDefinitions: [],
      hasDeferredTools: false,
    }));
    const initDb = {
      getFiles: methods.getFiles,
      getConvoFiles: methods.getConvoFiles,
      getProjectFiles: jest.fn(async () => []),
      getToolFilesByIds: jest.fn(async () => []),
      getUserKey: jest.fn(async () => 'sk-test-key'),
      getUserKeyValues: jest.fn(async () => ({})),
      updateFilesUsage: methods.updateFilesUsage,
      recordFilesUsage: jest.fn(async () => undefined),
    };
    const connectedAgent = {
      _id: new mongoose.Types.ObjectId(),
      id: 'agent_connected',
      name: 'Connected',
      provider: 'openAI',
      model: 'gpt-4o',
      tools: [],
      model_parameters: { model: 'gpt-4o' },
    } as unknown as Agent;

    const resumeReq = {
      user: { id: user, role: 'USER' },
      body: { files: [{ file_id: deletingId }, { file_id: recoveredId }] },
      config: {},
    } as unknown as ServerRequest;
    const primaryConfig = {
      id: 'agent_primary',
      provider: 'openAI',
      model: 'gpt-4o',
      tools: [],
      edges: [{ from: 'agent_primary', to: 'agent_connected', edgeType: 'handoff' }],
    };
    const requestFiles = [{ file_id: deletingId }, { file_id: recoveredId }] as IMongoFile[];
    const discovered = await discoverConnectedAgents(
      {
        req: resumeReq,
        res: {} as Response,
        primaryConfig: primaryConfig as never,
        allowedProviders: new Set(['openAI']),
        getEndpointModels: async () => ({ openAI: ['gpt-4o'] }),
        loadTools,
        requestFiles,
        conversationId,
        recordLinkedPromptUsage: false,
      },
      {
        getAgent: jest.fn(async ({ id }) => (id === 'agent_connected' ? connectedAgent : null)),
        checkPermission: jest.fn(async () => true),
        validateAgentModel: jest.fn(async () => ({ isValid: true })),
        db: initDb as never,
      },
    );
    const connectedConfig = discovered.agentConfigs.get('agent_connected');
    expect(connectedConfig).toBeDefined();
    expect((connectedConfig?.attachments ?? []).map((f) => f.file_id)).toEqual([recoveredId]);

    // An already-accepted queued turn whose file started deleting meanwhile still runs.
    const queuedReq = {
      user: { id: user },
      body: { files: [{ file_id: deletingId }, { file_id: recoveredId }] },
      config: {},
    };
    captureChatTurnOrigin(queuedReq, {
      triggered: true,
      body: {
        agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE, sourceId: 'turn-1' },
      },
    });
    await expect(
      admitChatTurn(
        queuedReq,
        { text: 'queued prompt', conversationId, isNew: false },
        admissionDeps(),
      ),
    ).resolves.toBeUndefined();
    const queuedInitialized = await initializeAgent(
      {
        req: queuedReq as unknown as ServerRequest,
        res: {} as Response,
        agent: connectedAgent,
        loadTools,
        requestFiles,
        conversationId,
        endpointOption: { endpoint: 'agents' },
        allowedProviders: new Set(['openAI']),
      },
      initDb as never,
    );
    expect((queuedInitialized.attachments ?? []).map((f) => f.file_id)).toEqual([recoveredId]);
  } finally {
    if (prevApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = prevApiKey;
    }
  }
});

it('keeps a claimed queued turn file alive when its mark is due and release plus sweep run after admission before message save', async () => {
  const now = Date.now();
  const conversationId = await createConversation();
  const file_id = await createUpload({ expiredAt: new Date(now + HOUR) });

  const queued = await handleAgentQueuedTurnEnqueue(
    { id: user },
    {
      conversationId,
      parentMessageId: 'parent-1',
      clientRequestId: 'req-claimed-due-mark',
      text: 'waiting past recheck',
      files: [{ file_id }],
    },
    queuedTurnDeps(),
  );
  expect(queued.status).toBe(202);
  const queuedTurnId = (queued.body.receipt as { queuedTurnId: string }).queuedTurnId;

  const claimId = 'claim-1';
  const admissionId = 'delivery-1';
  const claimNow = Date.now();
  await methods.reserveAgentQueuedTurnDelivery({
    user: userId,
    conversationId,
    queuedTurnId,
    deliveryKey: admissionId,
  });
  await methods.markQueuedTurnScheduled({
    user: userId,
    conversationId,
    queuedTurnId,
    deliveryKey: admissionId,
    scheduledAt: new Date(claimNow),
  });
  const claimed = await methods.claimNextAgentQueuedTurn({
    user: userId,
    conversationId,
    queuedTurnId,
    claimId,
    claimBy: 'worker-1',
    now: new Date(claimNow),
    leaseUntil: new Date(claimNow + HOUR),
  });
  expect(claimed.outcome).toBe('acquired');

  // Simulate the 24-hour retentionHold mark becoming due before the turn dispatches.
  await models.File.updateOne({ file_id }, { $set: { retentionHold: new Date(claimNow - 1000) } });

  const begun = await methods.beginAgentQueuedTurnAdmission({
    user: userId,
    conversationId,
    queuedTurnId,
    claimId,
    claimBy: 'worker-1',
    admissionId,
    startedAt: new Date(claimNow),
  });
  expect(begun.outcome).toBe('started');
  if (begun.outcome !== 'started') {
    throw new Error(`Expected started admission, got ${begun.outcome}`);
  }

  const queuedReq = {
    user: { id: user },
    body: { files: [{ file_id }] },
    config: {},
  };
  captureChatTurnOrigin(queuedReq, {
    triggered: true,
    body: {
      agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE, sourceId: queuedTurnId },
      pluginContext: [],
    },
  });
  await admitChatTurn(
    queuedReq,
    { text: 'waiting past recheck', conversationId, isNew: false },
    admissionDeps(),
  );

  const admitted = await methods.markAgentQueuedTurnAdmitted({
    user: userId,
    conversationId,
    queuedTurnId,
    claimId,
    claimBy: 'worker-1',
    admissionId,
    admissionMode: 'ordinary',
    effectivePredecessorCreatedAt: begun.turn.admissionEffectivePredecessorCreatedAt,
    lineagePredecessorId: begun.turn.admissionLineagePredecessorId,
    settledAt: new Date(claimNow),
  });
  expect(admitted.outcome).toBe('admitted');

  // Release and sweep run after the turn is marked admitted, before the user message is saved.
  const sweepAt = new Date(claimNow + 2 * HOUR);
  await methods.releaseHeldFiles(100, { now: new Date(claimNow) });
  await sweepExpiredFiles(
    { limit: 10 },
    {
      getExpiredFiles: (limit) => methods.getExpiredFiles(limit, { now: sweepAt }),
      processDeleteRequest: createDeleteSweep(),
      incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
      deferExpiredFile: methods.deferExpiredFile,
      logger,
    },
  );

  const surviving = await models.File.findOne({ file_id }).lean();
  expect(surviving).not.toBeNull();
  expect(surviving?.expiredAt ?? null).toBeNull();
});
