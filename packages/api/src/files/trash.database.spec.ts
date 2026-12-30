import os from 'node:os';
import axios from 'axios';
import path from 'node:path';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createMethods, createModels, logger, runAsSystem } from '@librechat/data-schemas';
import type { AppConfig, IMongoFile } from '@librechat/data-schemas';
import type { TrashPage } from 'librechat-data-provider';
import type { AxiosInstance } from 'axios';
import { createDeleteFileWithSecondaryStorage } from './storage';
import { createTrashHandlers, startTrashPurge } from './trash';
import { createStoredFileChecker } from '~/storage/presence';
import { createFileProvisionRecovery } from './operations';
import { createLocalFileDeleter } from '~/storage/local';
import { finalizeFileDeletion } from './finalize';
import { createVectorFileDeleter } from './rag';

/** A permanent delete that fails must leave the file in Trash, where it can be tried again. */

let mongo: MongoMemoryServer;
let directory: string;
let File: mongoose.Model<IMongoFile>;
let methods: ReturnType<typeof createMethods>;
/** Set to make the vector store unreachable. */
let ragDown = false;
/** Set to make the code service refuse a delete. */
let codeRefuses = false;
/** How many copies the code service still holds. */
let codeCopies = 0;
const owner = new mongoose.Types.ObjectId();
const userId = owner.toString();
const day = 86_400_000;

const bytes = () => path.join(directory, userId, 'notes.txt');

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'trash-purge-'));
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  methods = createMethods(mongoose);
}, 30_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
  await rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  ragDown = false;
  codeRefuses = false;
  codeCopies = 1;
  await File.deleteMany({});
  await mongoose.models.Message.deleteMany({});
  await mkdir(path.join(directory, userId), { recursive: true });
  await writeFile(bytes(), 'notes');
});

/** Which of the two cleanup keys an admin has set. */
type Setup = boolean | 'cleanup';
const start = '2020-01-01T00:00:00Z';

function config(switchedOn: Setup): AppConfig {
  return {
    paths: { uploads: directory, publicPath: directory },
    fileConfig: switchedOn
      ? {
          retainedFileCleanup: true,
          ...(switchedOn === true && { vectorOwnershipTrackingStart: start }),
        }
      : {},
  } as unknown as AppConfig;
}

const code = async (_req: unknown, file: { file_id: string }) => {
  if (codeRefuses) throw Object.assign(new Error('refused'), { response: { status: 403 } });
  codeCopies -= 1;
  await File.updateOne(
    { file_id: file.file_id },
    { $unset: { 'metadata.codeEnvRef': 1 } },
    { timestamps: false },
  );
  return { deleted: true as const };
};

const vectors = () =>
  createVectorFileDeleter({
    baseUrl: 'http://rag.invalid',
    httpClient: {
      delete: async () => {
        if (ragDown) throw new Error('socket hang up');
        return {};
      },
    } as unknown as AxiosInstance,
    generateToken: async () => 'token',
    ownershipTrackingStart: start,
  });

type DeleteParams = Parameters<
  Parameters<typeof createTrashHandlers>[0]['processDeleteRequest']
>[0];

function deleter(switchedOn: Setup, ragEnabled = true) {
  const fileStorage = { ...methods, recovery: createFileProvisionRecovery() };
  return async ({ files }: DeleteParams) => {
    const deletedFileIds: string[] = [];
    const failedFileIds: string[] = [];
    const removedFileIds: string[] = [];
    for (const file of files as unknown as IMongoFile[]) {
      const local = createLocalFileDeleter({
        deleteRagFile: async () => true,
        hasOtherImageReference: async () => false,
        logger,
      });
      const remove = createDeleteFileWithSecondaryStorage({
        source: 'local',
        deleteFile: local,
        getDeleteFile: (source) => (source === 'execute_code' ? code : vectors()),
        clearFileEmbeddings: methods.clearFileEmbeddings,
        isFileStorageClean: methods.isFileStorageClean,
        fileStorage,
        logger,
        ragEnabled,
        onRemoval: () => removedFileIds.push(file.file_id),
      });
      await remove({ user: { id: userId }, config: config(switchedOn) } as never, file as never)
        .then(() => deletedFileIds.push(file.file_id))
        .catch(() => failedFileIds.push(file.file_id));
    }
    return finalizeFileDeletion(
      {
        deletedFileIds,
        failedFileIds,
        removedFileIds,
        files: files as never,
        userId,
        fileConfig: config(switchedOn).fileConfig,
        ragEnabled,
      },
      {
        deleteFiles: methods.deleteFiles,
        removeAgentResourceFilesFromAllAgents: methods.removeAgentResourceFilesFromAllAgents,
        failTrashedFiles: methods.failTrashedFiles,
        logger,
      },
    );
  };
}

function app(switchedOn: Setup, ragEnabled = true) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    Object.assign(req, { user: { id: userId }, config: config(switchedOn) });
    next();
  });
  const handlers = createTrashHandlers({
    ...methods,
    processDeleteRequest: deleter(switchedOn, ragEnabled),
    hasStoredFile: createStoredFileChecker(),
  });
  server.get('/trash', handlers.list);
  server.post('/trash/:fileId', handlers.trash);
  server.post('/trash/:fileId/restore', handlers.restore);
  server.delete('/trash/:fileId', handlers.purge);
  return server;
}

async function addFile(extra: Record<string, unknown> = {}) {
  await File.create({
    file_id: 'notes',
    user: owner,
    filename: 'notes.txt',
    filepath: `/uploads/${userId}/notes.txt`,
    type: 'text/plain',
    bytes: 5,
    source: 'local',
    embedded: true,
    embeddingOwnersComplete: true,
    embeddingOwnersTrackedAt: new Date(),
    ...extra,
  });
}

const codeCopy = {
  metadata: {
    codeEnvRef: { kind: 'user', id: userId, storage_session_id: 'session', file_id: 'copy' },
  },
};

const listed = async (server: express.Express) =>
  ((await request(server).get('/trash').expect(200)).body as TrashPage).files;

it('keeps a file in Trash, restorable, when the delete was refused before removing anything', async () => {
  const server = app(false);
  await addFile();
  await request(server).post('/trash/notes').expect(204);

  await request(server).delete('/trash/notes').expect(503);
  const { body } = await request(server).delete('/trash/notes').expect(503);
  expect(body).toEqual({ code: 'FILE_CLEANUP_BLOCKED' });

  const [file] = await listed(server);
  expect(file).toMatchObject({ file_id: 'notes' });
  expect(file.deletion).toBeUndefined();
  await request(server).post('/trash/notes/restore').expect(204);
  await expect(readFile(bytes(), 'utf8')).resolves.toBe('notes');
});

it('keeps a partly deleted file in Trash without restore until deleting it again works', async () => {
  const server = app(true);
  await addFile();
  await request(server).post('/trash/notes').expect(204);
  ragDown = true;

  const { body } = await request(server).delete('/trash/notes').expect(503);
  expect(body.code).toBeUndefined();

  expect(await listed(server)).toMatchObject([{ file_id: 'notes', deletion: 'failed' }]);
  await request(server).post('/trash/notes/restore').expect(404);
  ragDown = false;
  await request(server).delete('/trash/notes').expect(204);
  expect(await listed(server)).toEqual([]);
  await expect(readFile(bytes(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps a file listed when the scheduled purge after its Trash time fails', async () => {
  const server = app(false);
  await addFile({
    trashedAt: new Date(Date.now() - 31 * day),
    purgeAfter: new Date(Date.now() - 1),
  });
  const sweep = startTrashPurge(
    { appConfig: config(false) },
    { ...methods, processDeleteRequest: deleter(false), runAsSystem },
  );
  await sweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(await listed(server)).toMatchObject([{ file_id: 'notes', deletion: 'failed' }]);
  await request(server).post('/trash/notes/restore').expect(404);
});

it('removes no copy when the delete of another copy is bound to be refused', async () => {
  const server = app('cleanup');
  await addFile(codeCopy);
  await request(server).post('/trash/notes').expect(204);

  await request(server).delete('/trash/notes').expect(503);

  expect(codeCopies).toBe(1);
  expect((await listed(server))[0].deletion).toBeUndefined();
  await request(server).post('/trash/notes/restore').expect(204);
});

it('withholds restore when a delete from outside Trash removed part of a file', async () => {
  const server = app(true);
  await addFile(codeCopy);
  await request(server).post('/trash/notes').expect(204);
  codeRefuses = true;
  const files = await File.find({ file_id: 'notes' }).lean();

  await deleter(true)({ files } as never);

  expect(await listed(server)).toMatchObject([{ file_id: 'notes', deletion: 'failed' }]);
  await request(server).post('/trash/notes/restore').expect(404);
  codeRefuses = false;
  await request(server).delete('/trash/notes').expect(204);
});

it('leaves the record of another person who holds the same file_id restorable', async () => {
  const server = app(true);
  await addFile(codeCopy);
  await request(server).post('/trash/notes').expect(204);
  const files = await File.find({ file_id: 'notes' }).lean();
  const other = new mongoose.Types.ObjectId();
  await addFile({ user: other, trashedAt: new Date(), purgeAfter: new Date(Date.now() + day) });
  codeRefuses = true;

  await deleter(true)({ files } as never);

  const theirs = await File.findOne({ user: other }).lean();
  expect(theirs?.purgeStartedAt ?? null).toBeNull();
  expect(await listed(server)).toMatchObject([{ file_id: 'notes', deletion: 'failed' }]);
});

it.each([
  [
    'a delete from outside Trash that ended without an answer',
    { purgeStartedAt: null, storageOperations: { deletionPending: true } },
    'failed',
  ],
  ['a failed delete from an older server', { purgeRetryable: true }, 'failed'],
  ['a delete that never finished', { purgeStartedAt: new Date(Date.now() - 2 * day) }, 'failed'],
  ['a delete still running', { purgeStartedAt: new Date() }, 'running'],
])('lists %s', async (_case, stored, deletion) => {
  await addFile({
    trashedAt: new Date(Date.now() - 3 * day),
    purgeAfter: new Date(Date.now() - 2 * day),
    purgeStartedAt: new Date(Date.now() - 2 * day),
    ...stored,
  });

  expect(await listed(app(false))).toMatchObject([{ file_id: 'notes', deletion }]);
});

it.each([
  ['before the first copy', { ...codeCopy }],
  ['after the code copy', {}],
  ['after the vectors', { ...codeCopy, embedded: false }],
  ['after the primary', { embedded: false }],
] as const)('resumes an interrupted purge %s without permitting restore', async (stage, copies) => {
  const server = app(true);
  await addFile({
    ...copies,
    trashedAt: new Date(0),
    purgeStartedAt: new Date(),
    purgeAfter: new Date(0),
    storageOperations: { deleting: 'stopped', deletionPending: true, heartbeat: new Date() },
  });
  if (stage === 'after the primary') await rm(bytes());
  expect(await listed(server)).toMatchObject([{ deletion: 'running' }]);
  await File.collection.updateOne(
    { file_id: 'notes' },
    { $set: { 'storageOperations.heartbeat': new Date(0) } },
  );
  expect(await listed(server)).toMatchObject([{ deletion: 'failed' }]);
  await request(server).post('/trash/notes/restore').expect(404);
  await request(server).delete('/trash/notes').expect(204);
  expect(await listed(server)).toEqual([]);
  expect(await File.exists({ file_id: 'notes' })).toBeNull();
  if ('metadata' in copies) expect(codeCopies).toBe(0);
  await expect(readFile(bytes())).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['an expired heartbeat', false],
  ['a legacy token without a RAG API', true],
] as const)('reports missing setup before and after takeover of %s', async (_case, legacy) => {
  await addFile({
    ...codeCopy,
    trashedAt: new Date(0),
    purgeStartedAt: new Date(0),
    purgeAfter: new Date(0),
    storageOperations: {
      deleting: 'stopped',
      deletionPending: true,
      ...(!legacy && { heartbeat: new Date(0) }),
    },
  });

  const expectBlocked = async (server: express.Express) => {
    await request(server).delete('/trash/notes').expect(503, { code: 'FILE_CLEANUP_BLOCKED' });
    expect(await listed(server)).toMatchObject([{ file_id: 'notes', deletion: 'failed' }]);
    await request(server).post('/trash/notes/restore').expect(404);
    expect(codeCopies).toBe(1);
    await expect(readFile(bytes(), 'utf8')).resolves.toBe('notes');
  };

  // Disabled cleanup refuses before acquisition. A legacy token must first be observed.
  await expectBlocked(legacy ? app(true, false) : app(false));
  const held = await File.findOne({ file_id: 'notes' }).lean();
  expect(held?.storageOperations?.deleting).toBe('stopped');
  if (legacy) {
    await File.collection.updateOne(
      { file_id: 'notes' },
      { $set: { 'storageOperations.firstSeen': new Date(0) } },
    );
  }
  // Missing ownership tracking or a missing RAG API refuses after the new owner takes over.
  await expectBlocked(legacy ? app(true, false) : app('cleanup'));
  const released = await File.findOne({ file_id: 'notes' }).lean();
  expect(released?.storageOperations?.deleting).toBeUndefined();

  const configured = app(true);
  await request(configured).delete('/trash/notes').expect(204);
  expect(await listed(configured)).toEqual([]);
});

it.each([
  ['names the files this server is not set up to delete', false, false, ['notes']],
  ['leaves an outage unnamed', true, true, undefined],
] as const)('%s', async (_case, switchedOn, down, blocked) => {
  ragDown = down;
  await addFile();
  const files = await File.find({ file_id: 'notes' }).lean();

  const outcome = await deleter(switchedOn)({ files } as never);

  expect(outcome.failedFileIds).toEqual(['notes']);
  expect(outcome.blockedFileIds).toEqual(blocked);
});

it.each([
  ['recorded vectors', {}],
  [
    'a settled search upload',
    {
      embedded: false,
      storageOperations: {
        provisioning: ['a'],
        searchUploads: [{ token: 'a', namespace: 'agent', startedAt: new Date(0) }],
      },
    },
  ],
] as const)('keeps both copies for %s without a RAG API', async (_case, extra) => {
  const server = app(true, false);
  await addFile({ ...codeCopy, ...extra });
  await request(server).post('/trash/notes').expect(204);

  const { body } = await request(server).delete('/trash/notes').expect(503);

  expect(body).toEqual({ code: 'FILE_CLEANUP_BLOCKED' });
  expect(codeCopies).toBe(1);
  await request(server).post('/trash/notes/restore').expect(204);
});

it('extends Trash instead of auto-restoring on an unmarked follow-up turn, while permitting manual actions', async () => {
  const server = app(true);
  const now = Date.now();
  const trashedAt = new Date(now - 31 * day);
  const turnAt = new Date(now - 5 * day);
  const chat = { user: userId, conversationId: 'chat-side-c' };
  await addFile({
    embedded: false,
    trashedAt,
    purgeAfter: new Date(now - 1000),
    trashUsage: 1,
    trashUsageAt: trashedAt,
    usage: 1,
  });
  const before = new Date(trashedAt.getTime() - day);
  await mongoose.models.Message.collection.insertMany([
    {
      ...chat,
      _id: mongoose.Types.ObjectId.createFromTime(Math.floor(before.getTime() / 1000)),
      messageId: 'm1',
      files: [{ file_id: 'notes' }],
      createdAt: before,
    },
    {
      ...chat,
      messageId: 'm2',
      createdAt: turnAt,
    },
  ]);

  const sweep = startTrashPurge(
    { appConfig: config(true) },
    { ...methods, processDeleteRequest: deleter(true), runAsSystem },
  );
  await sweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));

  const [item] = await listed(server);
  expect(item).toMatchObject({
    file_id: 'notes',
    purgeAfter: new Date(turnAt.getTime() + 30 * day).toISOString(),
  });
  expect(item.deletion).toBeUndefined();
  await request(server).delete('/trash/notes').expect(204);
  expect(await listed(server)).toEqual([]);
});

it('recovers a legacy refused file when reused and its bytes exist, but rejects restore when bytes are missing', async () => {
  const server = app(false);
  const now = Date.now();
  const trashedAt = new Date(now - 31 * day);
  await addFile({
    ...codeCopy,
    embedded: false,
    trashedAt,
    purgeAfter: new Date(now - day),
    purgeStartedAt: new Date(now - 2 * day),
    purgeRetryable: true,
    usage: 2,
  });
  await mongoose.models.Message.collection.insertOne({
    user: userId,
    conversationId: 'chat-b15',
    messageId: 'm-b15',
    files: [{ file_id: 'notes' }],
    createdAt: new Date(now - 1000),
  });

  // First verify missing bytes cannot be restored or claimed restorable (sweep or manual).
  await rm(bytes());
  const missingSweep = startTrashPurge(
    { appConfig: config(false) },
    {
      ...methods,
      processDeleteRequest: deleter(false),
      hasStoredFile: createStoredFileChecker(),
      runAsSystem,
    },
  );
  await missingSweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await request(server).post('/trash/notes/restore').expect(404);
  const [missingListed] = await listed(server);
  expect(missingListed).toMatchObject({ file_id: 'notes', deletion: 'failed' });
  expect(missingListed.restorable).toBeUndefined();

  // When bytes are really present on disk, Trash lists it as restorable and manual restore succeeds.
  await writeFile(bytes(), 'notes');
  expect(await listed(server)).toMatchObject([
    { file_id: 'notes', deletion: 'failed', restorable: true },
  ]);
  await request(server).post('/trash/notes/restore').expect(204);
  expect(await listed(server)).toEqual([]);
});

it('propagates storage verification outages as 500 on restore and honors per-owner retention overrides in sweeps', async () => {
  const now = Date.now();
  const trashedAt = new Date(now - 31 * day);
  await addFile({
    ...codeCopy,
    embedded: false,
    trashedAt,
    purgeAfter: new Date(now - day),
    purgeStartedAt: new Date(now - 2 * day),
    purgeRetryable: true,
    usage: 2,
  });
  await mongoose.models.Message.collection.insertOne({
    user: userId,
    conversationId: 'chat-outage',
    messageId: 'm-outage',
    files: [{ file_id: 'notes' }],
    createdAt: new Date(now - 1000),
  });

  const failingServer = express();
  failingServer.use(express.json());
  failingServer.use((req, _res, next) => {
    Object.assign(req, { user: { id: userId }, config: config(false) });
    next();
  });
  const failingHandlers = createTrashHandlers({
    ...methods,
    processDeleteRequest: deleter(false),
    hasStoredFile: createStoredFileChecker({
      hasLocalFile: async () => {
        throw Object.assign(new Error('storage offline'), { code: 'EIO' });
      },
    }),
  });
  failingServer.get('/trash', failingHandlers.list);
  failingServer.post('/trash/:fileId/restore', failingHandlers.restore);

  await request(failingServer).post('/trash/notes/restore').expect(500);
  const [failedListRow] = await listed(failingServer);
  expect(failedListRow).toMatchObject({ file_id: 'notes', deletion: 'failed', unverified: true });
  expect(failedListRow.restorable).toBeUndefined();

  // Per-owner override (30 days) overrides a shorter YAML base (5 days) for a 20-day-old unmarked turn.
  await File.deleteMany({});
  await mongoose.models.Message.deleteMany({});
  const turnAt = new Date(now - 20 * day);
  const before = new Date(trashedAt.getTime() - day);
  await addFile({
    embedded: false,
    trashedAt,
    purgeAfter: new Date(now - 1000),
    trashUsage: 1,
    trashUsageAt: trashedAt,
    usage: 1,
  });
  await mongoose.models.Message.collection.insertMany([
    {
      user: userId,
      conversationId: 'chat-override',
      _id: mongoose.Types.ObjectId.createFromTime(Math.floor(before.getTime() / 1000)),
      messageId: 'mo1',
      files: [{ file_id: 'notes' }],
      createdAt: before,
    },
    { user: userId, conversationId: 'chat-override', messageId: 'mo2', createdAt: turnAt },
  ]);
  const base = { ...config(true), fileTrashRetentionDays: 5 } as AppConfig;
  const loadAppConfig = jest.fn(async () => ({ ...base, fileTrashRetentionDays: 30 }) as AppConfig);
  const overrideSweep = startTrashPurge(
    { appConfig: base, loadAppConfig },
    {
      ...methods,
      processDeleteRequest: deleter(true),
      getUserById: async () => ({ role: 'USER' }),
      runAsSystem,
    },
  );
  await overrideSweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(loadAppConfig).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      role: 'USER',
      idOnTheSource: null,
      failClosed: true,
    }),
  );
  const row = await File.findOne({ file_id: 'notes' }).lean();
  expect(row?.purgeAfter?.toISOString()).toBe(new Date(turnAt.getTime() + 30 * day).toISOString());

  // When failClosed config loading rejects transiently, the file is retried rather than purged.
  await File.updateOne({ file_id: 'notes' }, { $set: { purgeAfter: new Date(now - 1000) } });
  const failedPolicySweep = startTrashPurge(
    {
      appConfig: base,
      loadAppConfig: async () => {
        throw new Error('override store unavailable');
      },
    },
    {
      ...methods,
      processDeleteRequest: deleter(true),
      getUserById: async () => ({ role: 'USER' }),
      runAsSystem,
    },
  );
  await failedPolicySweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const retriedRow = await File.findOne({ file_id: 'notes' }).lean();
  expect(retriedRow).toMatchObject({ purgeRetryable: true, purgeIntact: true });
});

it('preserves purgeIntact when a manual purge is refused before removing anything', async () => {
  const claimedAt = new Date(Date.now() - 2 * day);
  await addFile({
    ...codeCopy,
    trashedAt: new Date(Date.now() - 31 * day),
    purgeAfter: new Date(Date.now() - day),
    purgeStartedAt: claimedAt,
    purgeRetryable: true,
    purgeIntact: true,
    purgeIntactAt: claimedAt,
  });

  // Refused before storage acquisition (retainedFileCleanup off).
  await request(app(false)).delete('/trash/notes').expect(503, { code: 'FILE_CLEANUP_BLOCKED' });
  const afterFirst = await File.findOne({ file_id: 'notes' }).lean();
  expect(afterFirst?.purgeIntact).toBe(true);
  expect(afterFirst?.purgeIntactAt?.getTime()).toBe(afterFirst?.purgeStartedAt?.getTime());

  // Refused after storage acquisition (missing vectorOwnershipTrackingStart).
  await request(app('cleanup'))
    .delete('/trash/notes')
    .expect(503, { code: 'FILE_CLEANUP_BLOCKED' });
  const afterSecond = await File.findOne({ file_id: 'notes' }).lean();
  expect(afterSecond?.purgeIntact).toBe(true);
  expect(afterSecond?.purgeIntactAt?.getTime()).toBe(afterSecond?.purgeStartedAt?.getTime());
});

it('ignores a stale trashUsage left by a v0.9.0 restore and re-trash, and handles missing trashUsageAt safely', async () => {
  await addFile({ embedded: false, usage: 1 });
  // 1. New server trashes the file and writes trashUsage + trashUsageAt.
  await request(app(true)).post('/trash/notes').expect(204);
  // 2. v0.9.0 restores it, unsetting only trashedAt and purgeAfter (trashUsage + trashUsageAt stay).
  await File.updateOne(
    { file_id: 'notes' },
    { $unset: { trashedAt: 1, purgeAfter: 1 } },
    { timestamps: false },
  );
  // 3. The file is used again, so usage grows.
  await File.updateOne({ file_id: 'notes' }, { $inc: { usage: 1 } }, { timestamps: false });
  // 4. v0.9.0 trashes it again at a later trashedAt without writing trashUsage, and it becomes due.
  const reTrashedAt = new Date(Date.now() + 5000);
  await File.updateOne(
    { file_id: 'notes' },
    { $set: { trashedAt: reTrashedAt, purgeAfter: new Date(Date.now() - 1000) } },
    { timestamps: false },
  );
  // 5. The sweep must purge it, not auto-restore it from the stale trashUsage baseline.
  const sweep = startTrashPurge(
    { appConfig: config(true) },
    { ...methods, processDeleteRequest: deleter(true), runAsSystem },
  );
  await sweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await File.findOne({ file_id: 'notes' }).lean()).toBeNull();

  // A pre-PR dev row with trashUsage but missing trashUsageAt never auto-restores from usage,
  // yet still preserves turn-grace deferral for an unmarked continuation instead of deleting early.
  await writeFile(bytes(), 'notes');
  const legacyTrashAt = new Date(Date.now() - 31 * day);
  const legacyTurnAt = new Date(Date.now() - 2 * day);
  await addFile({
    embedded: false,
    usage: 2,
    trashUsage: 1,
    trashedAt: legacyTrashAt,
    purgeAfter: new Date(Date.now() - day),
  });
  const legacyBefore = new Date(legacyTrashAt.getTime() - day);
  await mongoose.models.Message.collection.insertMany([
    {
      _id: mongoose.Types.ObjectId.createFromTime(Math.floor(legacyBefore.getTime() / 1000)),
      messageId: 'm-legacy-orig',
      conversationId: 'c-legacy-dev',
      user: userId,
      files: [{ file_id: 'notes', user: userId }],
      createdAt: legacyBefore,
    },
    {
      messageId: 'm-legacy-turn',
      conversationId: 'c-legacy-dev',
      user: userId,
      createdAt: legacyTurnAt,
    },
  ]);
  const legacySweep = startTrashPurge(
    { appConfig: config(true) },
    { ...methods, processDeleteRequest: deleter(true), runAsSystem },
  );
  await legacySweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const legacyRow = await File.findOne({ file_id: 'notes' }).lean();
  expect(legacyRow?.trashedAt).toBeTruthy();
  expect(legacyRow?.purgeAfter?.toISOString()).toBe(
    new Date(legacyTurnAt.getTime() + 30 * day).toISOString(),
  );

  // A mismatched trashUsageAt (restored and re-trashed by v0.9.0) still preserves turn-grace
  // deferral for a newer unmarked turn while never auto-restoring from the stale counter.
  await File.deleteMany({});
  await mongoose.models.Message.deleteMany({});
  const staleAt = new Date(legacyTrashAt.getTime() - 5 * day);
  await addFile({
    embedded: false,
    usage: 2,
    trashUsage: 1,
    trashUsageAt: staleAt,
    trashedAt: legacyTrashAt,
    purgeAfter: new Date(Date.now() - day),
  });
  await mongoose.models.Message.collection.insertMany([
    {
      _id: mongoose.Types.ObjectId.createFromTime(Math.floor(legacyBefore.getTime() / 1000)),
      messageId: 'm-stale-orig',
      conversationId: 'c-stale-dev',
      user: userId,
      files: [{ file_id: 'notes', user: userId }],
      createdAt: legacyBefore,
    },
    {
      messageId: 'm-stale-turn',
      conversationId: 'c-stale-dev',
      user: userId,
      createdAt: legacyTurnAt,
    },
  ]);
  const staleTurnSweep = startTrashPurge(
    { appConfig: config(true) },
    { ...methods, processDeleteRequest: deleter(true), runAsSystem },
  );
  await staleTurnSweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const staleTurnRow = await File.findOne({ file_id: 'notes' }).lean();
  expect(staleTurnRow?.trashedAt).toBeTruthy();
  expect(staleTurnRow?.purgeAfter?.toISOString()).toBe(
    new Date(legacyTurnAt.getTime() + 30 * day).toISOString(),
  );
});

it('ignores stale purgeIntact after an older server overwrites purgeStartedAt and removes bytes', async () => {
  const now = Date.now();
  const t1 = new Date(now - 3 * day);
  const t2 = new Date(now - day);
  // New server refused delete at t1 (leaving purgeIntact + purgeIntactAt: t1), then v0.9.0 claimed
  // at t2, removed backing bytes, and failed without leaving deletionPending.
  await addFile({
    ...codeCopy,
    embedded: false,
    trashedAt: new Date(now - 31 * day),
    purgeAfter: new Date(now - 2 * day),
    purgeStartedAt: t2,
    purgeRetryable: true,
    purgeIntact: true,
    purgeIntactAt: t1,
    usage: 2,
  });
  await rm(bytes(), { force: true });
  await mongoose.models.Message.collection.insertOne({
    user: userId,
    conversationId: 'chat-stale-intact',
    messageId: 'm-stale-intact',
    files: [{ file_id: 'notes' }],
    createdAt: new Date(now - 1000),
  });

  const server = app(false);
  const [row] = await listed(server);
  expect(row).toMatchObject({ file_id: 'notes', deletion: 'failed' });
  expect(row.restorable).toBeUndefined();
  await request(server).post('/trash/notes/restore').expect(404);
  const sweep = startTrashPurge(
    { appConfig: config(false) },
    {
      ...methods,
      processDeleteRequest: deleter(false),
      hasStoredFile: createStoredFileChecker(),
      runAsSystem,
    },
  );
  await sweep.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const after = await File.findOne({ file_id: 'notes' }).lean();
  expect(after?.trashedAt).toBeTruthy();
  expect(after?.purgeIntact).toBeUndefined();
});

it('bounds Trash list verification when storage never answers, tolerates reuse lookup failures, treats Code 403 as unknown, and times out Firebase', async () => {
  const now = Date.now();
  const trashedAt = new Date(now - 31 * day);
  const fileIds = ['hang', 'missing', 'fast1', 'fast2', 'fast3'];
  for (const id of fileIds) {
    await addFile({
      file_id: id,
      embedded: false,
      trashedAt,
      purgeAfter: new Date(now - day),
      purgeStartedAt: new Date(now - 2 * day),
      purgeRetryable: true,
      usage: 2,
    });
  }
  await mongoose.models.Message.collection.insertOne({
    user: userId,
    conversationId: 'chat-slow-list',
    messageId: 'm-slow-list',
    files: fileIds.map((file_id) => ({ file_id })),
    createdAt: new Date(now - 1000),
  });

  let inFlight = 0;
  let maxInFlight = 0;
  let hangOutcome: 'missing' | 'error' | 'present' = 'missing';
  const releases: Array<() => void> = [];
  const slowServer = express();
  slowServer.use(express.json());
  slowServer.use((req, _res, next) => {
    Object.assign(req, { user: { id: userId }, config: config(false) });
    next();
  });
  const handlers = createTrashHandlers({
    ...methods,
    processDeleteRequest: deleter(false),
    hasStoredFile: async (_req, file, options) => {
      if (!options?.signal && file.file_id === 'hang') {
        if (hangOutcome === 'error') throw new Error('storage timeout');
        return hangOutcome === 'present';
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (file.file_id === 'hang') {
        return await new Promise<boolean>((resolve) => {
          releases.push(() => resolve(false));
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return file.file_id !== 'missing';
    },
  });
  slowServer.get('/trash', handlers.list);
  slowServer.post('/trash/:fileId/restore', handlers.restore);

  try {
    const started = Date.now();
    const rows = await listed(slowServer);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(rows).toHaveLength(5);
    expect(rows.find((r) => r.file_id === 'hang')).toMatchObject({
      deletion: 'failed',
      unverified: true,
    });
    expect(rows.find((r) => r.file_id === 'hang')?.restorable).toBeUndefined();
    expect(rows.find((r) => r.file_id === 'missing')?.restorable).toBeUndefined();
    expect(rows.find((r) => r.file_id === 'missing')?.unverified).toBeUndefined();
    expect(rows.find((r) => r.file_id === 'fast1')).toMatchObject({
      deletion: 'failed',
      restorable: true,
    });
    expect(rows.find((r) => r.file_id === 'fast1')?.unverified).toBeUndefined();

    // On-demand restore runs the full check and refuses when bytes are absent or storage fails.
    await request(slowServer).post('/trash/hang/restore').expect(404);
    expect((await File.findOne({ file_id: 'hang' }).lean())?.trashedAt).toBeTruthy();
    hangOutcome = 'error';
    await request(slowServer).post('/trash/hang/restore').expect(500);
    expect((await File.findOne({ file_id: 'hang' }).lean())?.trashedAt).toBeTruthy();
    hangOutcome = 'present';
    await request(slowServer).post('/trash/hang/restore').expect(204);
    expect((await File.findOne({ file_id: 'hang' }).lean())?.trashedAt).toBeUndefined();
  } finally {
    releases.forEach((release) => release());
  }

  // Rows whose loaded usage+purgeIntact already prove restorable skip findReusedFiles completely.
  const intactAt = new Date(now - 30 * day);
  await addFile({
    file_id: 'intact-used',
    filename: 'intact-used.txt',
    embedded: false,
    trashedAt,
    purgeAfter: new Date(now - 30 * day),
    purgeStartedAt: intactAt,
    purgeRetryable: true,
    purgeIntact: true,
    purgeIntactAt: intactAt,
    usage: 2,
    trashUsage: 1,
    trashUsageAt: trashedAt,
  });
  const skippedScanSpy = jest.spyOn(mongoose.models.Message, 'find');
  try {
    const { body: quickPage } = await request(slowServer)
      .get('/trash?search=intact-used')
      .expect(200);
    expect(skippedScanSpy).not.toHaveBeenCalled();
    expect(quickPage.files).toEqual([
      expect.objectContaining({
        file_id: 'intact-used',
        deletion: 'failed',
        restorable: true,
      }),
    ]);
  } finally {
    skippedScanSpy.mockRestore();
  }

  // A failing findReusedFiles must not fail GET /trash, marks lookup-dependent rows unverified,
  // keeps loaded intact rows restorable, and immediately closes sibling collection cursors.
  let siblingClosed = false;
  let siblingConsumed = 0;
  let siblingTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseSibling: (() => void) | undefined;
  const siblingCursor = {
    close: async () => {
      siblingClosed = true;
      clearTimeout(siblingTimer);
      releaseSibling?.();
    },
    async *[Symbol.asyncIterator]() {
      while (!siblingClosed) {
        siblingConsumed += 1;
        await new Promise<void>((resolve) => {
          releaseSibling = resolve;
          siblingTimer = setTimeout(resolve, 100);
        });
        if (siblingClosed) return;
        yield { _id: new mongoose.Types.ObjectId(), conversationId: 'sibling-chat' };
      }
    },
  };
  const siblingQuery = {
    select: () => siblingQuery,
    lean: () => siblingQuery,
    maxTimeMS: () => siblingQuery,
    cursor: () => siblingCursor,
  };
  const siblingSpy = jest
    .spyOn(mongoose.models.Conversation, 'find')
    .mockReturnValueOnce(siblingQuery as never);
  const lookupSpy = jest.spyOn(mongoose.models.ToolCall, 'find').mockImplementationOnce(() => {
    throw new Error('toolcall lookup unavailable');
  });
  try {
    const fallbackRows = await listed(slowServer);
    expect(fallbackRows).toHaveLength(5);
    expect(
      fallbackRows
        .filter((r) => r.file_id !== 'intact-used')
        .every((r) => r.restorable === undefined && r.unverified === true),
    ).toBe(true);
    expect(fallbackRows.find((r) => r.file_id === 'intact-used')).toMatchObject({
      deletion: 'failed',
      restorable: true,
    });
    expect(siblingClosed).toBe(true);
    const afterSiblingFail = siblingConsumed;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(siblingConsumed).toBe(afterSiblingFail);
  } finally {
    lookupSpy.mockRestore();
    siblingSpy.mockRestore();
    clearTimeout(siblingTimer);
    releaseSibling?.();
  }

  // Slow reuse cursors close and stop consuming rows when the Trash list budget expires.
  let closed = false;
  let consumed = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let releasePending: (() => void) | undefined;
  const slowCursor = {
    close: async () => {
      closed = true;
      clearTimeout(pendingTimer);
      releasePending?.();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        consumed += 1;
        await new Promise<void>((resolve) => {
          releasePending = resolve;
          pendingTimer = setTimeout(resolve, 100);
        });
        if (closed) return;
        yield { _id: new mongoose.Types.ObjectId(), conversationId: 'slow-chat' };
      }
    },
  };
  const slowQuery = {
    select: () => slowQuery,
    lean: () => slowQuery,
    maxTimeMS: () => slowQuery,
    cursor: () => slowCursor,
  };
  const slowCursorSpy = jest
    .spyOn(mongoose.models.Message, 'find')
    .mockReturnValueOnce(slowQuery as never);
  try {
    const timedOutRows = await listed(slowServer);
    expect(timedOutRows).toHaveLength(5);
    expect(
      timedOutRows
        .filter((r) => r.file_id !== 'intact-used')
        .every((r) => r.restorable === undefined && r.unverified === true),
    ).toBe(true);
    expect(timedOutRows.find((r) => r.file_id === 'intact-used')?.restorable).toBe(true);
    expect(closed).toBe(true);
    const afterReturn = consumed;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(consumed).toBe(afterReturn);
  } finally {
    slowCursorSpy.mockRestore();
    clearTimeout(pendingTimer);
    releasePending?.();
  }
  await File.deleteMany({ file_id: 'intact-used' });

  // RAG namespace probes respect fileConfig.vectorDeletionConcurrency and verify every required namespace.
  let ragInFlight = 0;
  let maxRagInFlight = 0;
  const ragBoundedChecker = createStoredFileChecker({
    ragBaseUrl: 'http://rag.invalid',
    httpClient: async () => {
      ragInFlight += 1;
      maxRagInFlight = Math.max(maxRagInFlight, ragInFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      ragInFlight -= 1;
      return { data: ['rag-many'], status: 200 } as never;
    },
    generateToken: async () => 'tok',
  });
  expect(
    await ragBoundedChecker(
      {
        user: { id: userId },
        config: {
          ...config(false),
          fileConfig: { vectorDeletionConcurrency: 2 },
        } as unknown as AppConfig,
      },
      {
        file_id: 'rag-many',
        source: 'vectordb',
        metadata: { embeddedEntities: Array.from({ length: 10 }, (_, i) => `agent-${i}`) },
      },
    ),
  ).toBe(true);
  expect(maxRagInFlight).toBeLessThanOrEqual(2);

  // Partial RAG presence (agent-a missing, agent-b present) returns false; operational failure on one namespace throws.
  const ragPartialChecker = createStoredFileChecker({
    ragBaseUrl: 'http://rag.invalid',
    httpClient: async (cfg) => {
      const entity = (cfg.params as { entity_id?: string } | undefined)?.entity_id;
      return { data: entity === 'agent-b' ? ['rag-partial'] : [], status: 200 } as never;
    },
    generateToken: async () => 'tok',
  });
  expect(
    await ragPartialChecker(
      { user: { id: userId }, config: config(false) },
      {
        file_id: 'rag-partial',
        source: 'vectordb',
        metadata: { embeddedEntities: ['agent-a', 'agent-b'] },
      },
    ),
  ).toBe(false);
  const ragHalfErrorChecker = createStoredFileChecker({
    ragBaseUrl: 'http://rag.invalid',
    httpClient: async (cfg) => {
      const entity = (cfg.params as { entity_id?: string } | undefined)?.entity_id;
      if (entity === 'agent-a') {
        throw Object.assign(new Error('rag 500'), { response: { status: 500 } });
      }
      return { data: ['rag-half-err'], status: 200 } as never;
    },
    generateToken: async () => 'tok',
  });
  await expect(
    ragHalfErrorChecker(
      { user: { id: userId }, config: config(false) },
      {
        file_id: 'rag-half-err',
        source: 'vectordb',
        metadata: { embeddedEntities: ['agent-a', 'agent-b'] },
      },
    ),
  ).rejects.toThrow('rag 500');

  // Default Code storage probes use createAxiosInstance() so LibreChat's proxy setting applies.
  const prevProxy = process.env.proxy;
  process.env.proxy = 'http://127.0.0.1:9';
  const realCreate = axios.create.bind(axios);
  let capturedProxy: unknown;
  const createSpy = jest.spyOn(axios, 'create').mockImplementation((cfg) => {
    const instance = realCreate(cfg);
    instance.defaults.adapter = async (reqConfig) => {
      capturedProxy = reqConfig.proxy;
      return {
        data: { destroy: () => undefined },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: reqConfig,
      };
    };
    return instance;
  });
  try {
    const proxyChecker = createStoredFileChecker({
      getAuthHeaders: async () => ({ 'X-API-Key': 'test' }),
      getBaseUrl: () => 'http://code.invalid',
    });
    expect(
      await proxyChecker(
        { user: { id: userId }, config: config(false) },
        {
          file_id: 'code-proxy',
          source: 'execute_code',
          filepath: '/api/files/code/download/sess1/file1',
        },
      ),
    ).toBe(true);
    expect(capturedProxy).toMatchObject({ host: '127.0.0.1', protocol: 'http', port: 9 });
  } finally {
    createSpy.mockRestore();
    if (prevProxy === undefined) delete process.env.proxy;
    else process.env.proxy = prevProxy;
  }

  // Code API 403 destroys the error response stream and throws (unknown), not returns false (missing).
  let errStreamDestroyed = false;
  const code403Checker = createStoredFileChecker({
    httpClient: async () => {
      throw Object.assign(new Error('forbidden'), {
        response: {
          status: 403,
          data: {
            destroy: () => {
              errStreamDestroyed = true;
            },
          },
        },
      });
    },
    getAuthHeaders: async () => ({ 'X-API-Key': 'test' }),
  });
  await expect(
    code403Checker(
      { user: { id: userId }, config: config(false) },
      {
        file_id: 'code403',
        source: 'execute_code',
        filepath: '/api/files/code/download/sess1/file1',
      },
    ),
  ).rejects.toThrow('forbidden');
  expect(errStreamDestroyed).toBe(true);

  const rag404Checker = createStoredFileChecker({
    ragBaseUrl: 'http://rag.invalid',
    httpClient: async () => {
      throw Object.assign(new Error('not found'), { response: { status: 404 } });
    },
    generateToken: async () => 'tok',
  });
  await expect(
    rag404Checker(
      { user: { id: userId }, config: config(false) },
      { file_id: 'rag404', source: 'vectordb' },
    ),
  ).rejects.toThrow('not found');

  const ragHtmlChecker = createStoredFileChecker({
    ragBaseUrl: 'http://rag.invalid',
    httpClient: async () => ({ data: '<html>502</html>', status: 200 }) as never,
    generateToken: async () => 'tok',
  });
  await expect(
    ragHtmlChecker(
      { user: { id: userId }, config: config(false) },
      { file_id: 'ragHtml', source: 'vectordb' },
    ),
  ).rejects.toThrow(/Unexpected RAG/i);

  // Firebase manual restore gets a bounded timeout via fileFetchMs.
  let releaseFirebase: (() => void) | undefined;
  const firebaseChecker = createStoredFileChecker({
    getFirebaseStorage: () => ({}) as never,
    getFirebaseRef: (_storage, blob) => ({ fullPath: blob }) as never,
    getFirebaseMetadata: () =>
      new Promise((resolve) => {
        releaseFirebase = () => resolve({} as never);
      }),
  });
  try {
    const shortConfig = {
      ...config(false),
      timeouts: { fileFetchMs: 50 },
    } as unknown as AppConfig;
    await expect(
      firebaseChecker(
        { user: { id: userId }, config: shortConfig },
        {
          file_id: 'fb1',
          source: 'firebase',
          filepath: `https://firebasestorage.googleapis.com/v0/b/b/o/images%2F${userId}%2Fpic.png?alt=media`,
        },
      ),
    ).rejects.toThrow(/timed out/i);
  } finally {
    releaseFirebase?.();
  }

  // Sweep batches verify independent reused legacy files concurrently within the batch limit.
  let batchVerifyInFlight = 0;
  let maxBatchVerifyInFlight = 0;
  const claimed = await methods.claimTrashedFile(new Date(), undefined, undefined, {
    limit: 4,
    additional: [],
    verifyIntact: async () => {
      batchVerifyInFlight += 1;
      maxBatchVerifyInFlight = Math.max(maxBatchVerifyInFlight, batchVerifyInFlight);
      await new Promise((resolve) => setTimeout(resolve, 40));
      batchVerifyInFlight -= 1;
      return true;
    },
  });
  expect(claimed).toBeNull();
  expect(maxBatchVerifyInFlight).toBeGreaterThanOrEqual(2);
});
