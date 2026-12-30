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
import { createTrashHandlers, startFileSweeps, startTrashPurge } from './trash';
import { createDeleteFileWithSecondaryStorage } from './storage';
import { createStoredFileChecker } from '~/storage/presence';
import { createFileProvisionRecovery } from './operations';
import { createLocalFileDeleter } from '~/storage/local';
import { getCleanupGraceDays } from './eligibility';
import { finalizeFileDeletion } from './finalize';
import { createVectorFileDeleter } from './rag';
import { sweepExpiredFiles } from './sweep';

/** A permanent delete that fails must leave the file in Trash, where it can be tried again. */

let mongo: MongoMemoryServer;
let directory: string;
let File: mongoose.Model<IMongoFile>;
let methods: ReturnType<typeof createMethods>;
/** Set to make the vector store unreachable. */
let ragDown = false;
/** Set to make the code service refuse (403) or fail transiently (503). */
let codeRefuses: boolean | number = false;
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
type Setup = boolean | 'cleanup' | 'default';
const start = '2020-01-01T00:00:00Z';

function config(switchedOn: Setup): AppConfig {
  return {
    paths: { uploads: directory, publicPath: directory },
    ...(switchedOn !== 'default' && {
      fileConfig: switchedOn
        ? {
            retainedFileCleanup: true,
            ...(switchedOn === true && { vectorOwnershipTrackingStart: start }),
          }
        : { retainedFileCleanup: false },
    }),
  } as unknown as AppConfig;
}

const code = async (_req: unknown, file: { file_id: string }) => {
  if (codeRefuses) {
    const status = typeof codeRefuses === 'number' ? codeRefuses : 403;
    throw Object.assign(new Error('refused'), { response: { status } });
  }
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

describe('per-file cleanup grace period (real MongoDB)', () => {
  const flushPass = async (handle: { stop: () => Promise<void> }) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    await handle.stop();
  };

  it('postpones refused expired and trashed files once (including v0.9.0 residue and late File Search), clamps grace days, logs once, and deletes all on next pass after grace', async () => {
    expect(getCleanupGraceDays(undefined)).toBe(30);
    expect(getCleanupGraceDays(0)).toBe(30);
    expect(getCleanupGraceDays(-5)).toBe(30);
    expect(getCleanupGraceDays(7)).toBe(7);
    expect(getCleanupGraceDays(3650)).toBe(30);

    const now = Date.now();
    const past = new Date(now - 2 * day);
    const makeDisk = async (name: string) => {
      await writeFile(path.join(directory, userId, name), name);
      return `/uploads/${userId}/${name}`;
    };

    const expV90Path = await makeDisk('exp-v90.py');
    const expModPath = await makeDisk('exp-mod.py');
    const expPlainPath = await makeDisk('exp-plain.txt');
    const expFreshPath = await makeDisk('exp-fresh.py');
    const trashV90Path = await makeDisk('trash-v90.py');
    const trashModPath = await makeDisk('trash-mod.py');
    const trashFsPath = await makeDisk('trash-fs.txt');
    codeCopies = 5;

    for (const doc of [
      {
        file_id: 'exp-v90',
        filename: 'exp-v90.py',
        filepath: expV90Path,
        embedded: false,
        expiredAt: past,
        deletionAttempts: 2,
        deletionRetryAt: past,
        ...codeCopy,
      },
      {
        file_id: 'exp-mod',
        filename: 'exp-mod.py',
        filepath: expModPath,
        embedded: false,
        expiredAt: past,
        ...codeCopy,
      },
      {
        file_id: 'exp-plain',
        filename: 'exp-plain.txt',
        filepath: expPlainPath,
        embedded: false,
        expiredAt: past,
      },
      {
        file_id: 'exp-fresh',
        filename: 'exp-fresh.py',
        filepath: expFreshPath,
        embedded: false,
        expiredAt: past,
        ...codeCopy,
      },
      {
        file_id: 'trash-v90',
        filename: 'trash-v90.py',
        filepath: trashV90Path,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
        purgeStartedAt: new Date(now - 3 * day),
        purgeRetryable: true,
        ...codeCopy,
      },
      {
        file_id: 'trash-mod',
        filename: 'trash-mod.py',
        filepath: trashModPath,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
        ...codeCopy,
      },
      {
        file_id: 'trash-fs',
        filename: 'trash-fs.txt',
        filepath: trashFsPath,
        embedded: true,
        embeddingOwnersComplete: true,
        embeddingOwnersTrackedAt: new Date(now - 10 * day),
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
      },
    ]) {
      await addFile(doc);
    }

    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const runExpired = (setup: Setup, retentionDays?: number) =>
      sweepExpiredFiles(
        {
          appConfig: {
            ...config(setup),
            ...(retentionDays != null && { fileTrashRetentionDays: retentionDays }),
          } as AppConfig,
          limit: 50,
        },
        {
          getExpiredFiles: methods.getExpiredFiles,
          processDeleteRequest: (params) => deleter(setup)(params as never),
          incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
          deferExpiredFile: methods.deferExpiredFile,
          postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
          ragEnabled: true,
          logger: sweepLogger,
        },
      );
    const runTrash = async (setup: Setup, retentionDays?: number) => {
      const handle = startTrashPurge(
        {
          appConfig: {
            ...config(setup),
            ...(retentionDays != null && { fileTrashRetentionDays: retentionDays }),
          } as AppConfig,
        },
        {
          claimTrashedFile: methods.claimTrashedFile,
          retryTrashedFile: methods.retryTrashedFile,
          postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
          processDeleteRequest: deleter(setup),
          hasStoredFile: createStoredFileChecker(),
          ragEnabled: true,
          runAsSystem,
        },
      );
      await flushPass(handle);
    };

    // 1. Cleanup OFF on current server: plain deletes, modern Code & File Search get cleanupRefusedAt.
    await File.updateOne(
      { file_id: 'exp-v90' },
      { $set: { deletionRetryAt: new Date(now + day) } },
    );
    await File.updateOne({ file_id: 'exp-fresh' }, { $set: { expiredAt: new Date(now + day) } });
    await runExpired(false);
    expect(await File.findOne({ file_id: 'exp-plain' }).lean()).toBeNull();
    const expModRefused = await File.findOne({ file_id: 'exp-mod' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(expModRefused?.cleanupRefusedAt).toBeInstanceOf(Date);
    expect(expModRefused?.deletionAttempts).toBe(1);

    await File.updateOne({ file_id: 'trash-v90' }, { $set: { purgeAfter: new Date(now + day) } });
    await runTrash(false);
    const trashModRefused = await File.findOne({ file_id: 'trash-mod' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(trashModRefused?.cleanupRefusedAt).toBeInstanceOf(Date);
    expect(trashModRefused?.purgeIntact).toBe(true);
    expect(
      (await File.findOne({ file_id: 'trash-fs' }).select('+cleanupRefusedAt').lean())
        ?.cleanupRefusedAt,
    ).toBeInstanceOf(Date);

    // 2. Cleanup switched ON (Code only, without vectorOwnershipTrackingStart; retentionDays: 3650 -> clamped 30d).
    await File.updateMany(
      { file_id: { $in: ['exp-v90', 'exp-mod'] } },
      { $set: { deletionRetryAt: past } },
    );
    await File.updateOne({ file_id: 'exp-fresh' }, { $set: { expiredAt: past } });
    await File.updateMany(
      { file_id: { $in: ['trash-v90', 'trash-mod', 'trash-fs'] } },
      { $set: { purgeAfter: past } },
    );

    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      sweepLogger.warn.mockClear();
      await runExpired('cleanup', 3650);
      // Fresh never-refused Code file is deleted on its date; v0.9.0 and modern refused files get 30d grace.
      expect(await File.findOne({ file_id: 'exp-fresh' }).lean()).toBeNull();
      const expV90Graced = await File.findOne({ file_id: 'exp-v90' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      const expModGraced = await File.findOne({ file_id: 'exp-mod' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      for (const row of [expV90Graced, expModGraced]) {
        expect(row?.cleanupRefusedAt).toBeNull();
        expect(row?.deletionAttempts).toBeUndefined();
        expect(row?.cleanupGraceUntil).toBeInstanceOf(Date);
        expect((row?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
        expect((row?.deletionRetryAt?.getTime() ?? 0) - now).toBeLessThanOrEqual(31 * day);
      }
      expect(sweepLogger.warn).toHaveBeenCalledTimes(1);
      expect(sweepLogger.warn.mock.calls[0][0]).toMatch(
        /Postponed 2 overdue file\(s\) until .+afterwards they are deleted if fileConfig\.retainedFileCleanup is on then/,
      );
      expect(sweepLogger.warn.mock.calls[0][0]).not.toMatch(/exp-v90|exp-mod/);

      warnSpy.mockClear();
      await runTrash('cleanup', 3650);
      const trashV90Graced = await File.findOne({ file_id: 'trash-v90' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      const trashModGraced = await File.findOne({ file_id: 'trash-mod' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      const trashFsStillRefused = await File.findOne({ file_id: 'trash-fs' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      // Legacy v0.9.0 trashed row preserves purgeStartedAt + purgeRetryable for #22078 and records null mark.
      expect(trashV90Graced?.purgeStartedAt).toBeInstanceOf(Date);
      expect(trashV90Graced?.purgeRetryable).toBe(true);
      expect(trashV90Graced?.cleanupRefusedAt).toBeNull();
      expect(trashV90Graced?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((trashV90Graced?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
      expect((trashV90Graced?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
      // Modern intact refused row clears purgeStartedAt so it returns to clean restorable Trash.
      expect(trashModGraced?.purgeStartedAt).toBeUndefined();
      expect(trashModGraced?.cleanupRefusedAt).toBeNull();
      expect(trashModGraced?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((trashModGraced?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
      // File Search file stays refused without vectorOwnershipTrackingStart.
      expect(trashFsStillRefused?.cleanupRefusedAt).toBeInstanceOf(Date);
      expect(trashFsStillRefused?.purgeAfter?.getTime() ?? Infinity).toBeLessThan(now);

      const trashGraceLogs = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .filter((msg) => msg.includes('[files/cleanup]'));
      expect(trashGraceLogs).toHaveLength(1);
      expect(trashGraceLogs[0]).toMatch(/Postponed 2 overdue file\(s\)/);

      // 3. Startup waiting summary logs once on leader and stays silent on follower.
      const summary = await methods.getCleanupGraceSummary(new Date());
      expect(summary.count).toBe(4);
      expect(summary.earliestAt).toBeInstanceOf(Date);
      expect(summary.latestAt).toBeInstanceOf(Date);

      const leaderLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const followerLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const leaderHandle = startFileSweeps(
        { appConfig: config('cleanup') },
        {
          claimTrashedFile: jest.fn().mockResolvedValue(null),
          retryTrashedFile: methods.retryTrashedFile,
          processDeleteRequest: deleter('cleanup'),
          sweepExpiredFiles: jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 }),
          getCleanupGraceSummary: methods.getCleanupGraceSummary,
          runAsSystem,
          isLeader: jest.fn().mockResolvedValue(true),
          logger: leaderLog,
        },
      );
      const followerHandle = startFileSweeps(
        { appConfig: config('cleanup') },
        {
          claimTrashedFile: jest.fn().mockResolvedValue(null),
          retryTrashedFile: methods.retryTrashedFile,
          processDeleteRequest: deleter('cleanup'),
          sweepExpiredFiles: jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 }),
          getCleanupGraceSummary: methods.getCleanupGraceSummary,
          runAsSystem,
          isLeader: jest.fn().mockResolvedValue(false),
          logger: followerLog,
        },
      );
      await flushPass(leaderHandle);
      await flushPass(followerHandle);
      expect(leaderLog.warn).toHaveBeenCalledTimes(1);
      expect(leaderLog.warn.mock.calls[0][0]).toMatch(
        /4 overdue file\(s\) are kept .+afterwards they are deleted if fileConfig\.retainedFileCleanup is on then/,
      );
      expect(followerLog.warn).not.toHaveBeenCalled();

      // 4. File Search tracking switched on later -> trash-fs gets its own grace period (7 days).
      await runTrash(true, 7);
      const trashFsGraced = await File.findOne({ file_id: 'trash-fs' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      expect(trashFsGraced?.cleanupRefusedAt).toBeNull();
      expect(trashFsGraced?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((trashFsGraced?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(6 * day);
      expect((trashFsGraced?.purgeAfter?.getTime() ?? 0) - now).toBeLessThanOrEqual(8 * day);

      // 5. After grace ends, EVERY postponed file (expired + trashed, v0.9.0 + modern + FS) deletes on next pass.
      await File.updateMany(
        { file_id: { $in: ['exp-v90', 'exp-mod'] } },
        { $set: { deletionRetryAt: past } },
      );
      await File.updateMany(
        { file_id: { $in: ['trash-v90', 'trash-mod', 'trash-fs'] } },
        { $set: { purgeAfter: past } },
      );
      await runExpired(true);
      await runTrash(true);
      expect(
        await File.find({
          file_id: { $in: ['exp-v90', 'exp-mod', 'trash-v90', 'trash-mod', 'trash-fs'] },
        }).lean(),
      ).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('never postpones real storage failures (even after deletionPending clears) and grants no second grace on v0.9.0 return', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const expPath = `/uploads/${userId}/fail-exp.py`;
    const trashPath = `/uploads/${userId}/fail-trash.py`;
    await writeFile(path.join(directory, userId, 'fail-exp.py'), 'e');
    await writeFile(path.join(directory, userId, 'fail-trash.py'), 't');
    codeCopies = 2;

    await addFile({
      file_id: 'fail-exp',
      filename: 'fail-exp.py',
      filepath: expPath,
      embedded: false,
      expiredAt: past,
      ...codeCopy,
    });
    await addFile({
      file_id: 'fail-trash',
      filename: 'fail-trash.py',
      filepath: trashPath,
      embedded: false,
      trashedAt: new Date(now - 35 * day),
      purgeAfter: past,
      ...codeCopy,
    });

    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const runExpired = () =>
      sweepExpiredFiles(
        { appConfig: config('cleanup'), limit: 10 },
        {
          getExpiredFiles: methods.getExpiredFiles,
          processDeleteRequest: (params) => deleter('cleanup')(params as never),
          incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
          deferExpiredFile: methods.deferExpiredFile,
          postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
          ragEnabled: true,
          logger: sweepLogger,
        },
      );
    const runTrash = async () => {
      const handle = startTrashPurge(
        { appConfig: config('cleanup') },
        {
          claimTrashedFile: methods.claimTrashedFile,
          retryTrashedFile: methods.retryTrashedFile,
          postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
          processDeleteRequest: deleter('cleanup'),
          hasStoredFile: createStoredFileChecker(),
          ragEnabled: true,
          runAsSystem,
        },
      );
      await flushPass(handle);
    };

    // 1. Transient Code 503 failure records cleanupRefusedAt: null and must NOT be postponed.
    codeRefuses = 503;
    await runExpired();
    await runTrash();
    const expAfter503 = await File.findOne({ file_id: 'fail-exp' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    const trashAfter503 = await File.findOne({ file_id: 'fail-trash' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(expAfter503?.storageOperations?.deletionPending).toBe(true);
    expect(expAfter503?.cleanupRefusedAt).toBeNull();
    expect(trashAfter503?.storageOperations?.deletionPending).toBe(true);
    expect(trashAfter503?.cleanupRefusedAt).toBeNull();
    expect(sweepLogger.warn).not.toHaveBeenCalled();

    // 2. Clear deletionPending on both and switch to definitive 403 (which clears deletionPending):
    //    NEITHER gets false grace because cleanupRefusedAt is explicitly null.
    codeRefuses = 403;
    await File.updateMany(
      { file_id: { $in: ['fail-exp', 'fail-trash'] } },
      {
        $unset: { 'storageOperations.deletionPending': 1 },
        $set: { deletionRetryAt: past, purgeAfter: past },
      },
    );
    await runExpired();
    await runTrash();
    expect(
      (await File.findOne({ file_id: 'fail-exp' }).select('+cleanupGraceUntil').lean())
        ?.cleanupGraceUntil,
    ).toBeUndefined();
    expect(
      (await File.findOne({ file_id: 'fail-exp' }).lean())?.deletionRetryAt?.getTime() ?? Infinity,
    ).toBeLessThan(now + 2 * day);
    expect(
      (await File.findOne({ file_id: 'fail-trash' }).lean())?.purgeAfter?.getTime() ?? Infinity,
    ).toBeLessThanOrEqual(Date.now());
    expect(sweepLogger.warn).not.toHaveBeenCalled();

    // Storage recovers -> BOTH delete immediately on the next pass.
    codeRefuses = false;
    await File.updateMany(
      { file_id: { $in: ['fail-exp', 'fail-trash'] } },
      { $set: { deletionRetryAt: past, purgeAfter: past } },
    );
    await runExpired();
    await runTrash();
    expect(await File.findOne({ file_id: 'fail-exp' }).lean()).toBeNull();
    expect(await File.findOne({ file_id: 'fail-trash' }).lean()).toBeNull();

    // 3. After a grace time was already given (cleanupRefusedAt: null), returning from v0.9.0 gives no second grace.
    await writeFile(path.join(directory, userId, 'return-v90.py'), 'r');
    codeCopies = 1;
    await addFile({
      file_id: 'return-v90',
      filename: 'return-v90.py',
      filepath: `/uploads/${userId}/return-v90.py`,
      embedded: false,
      trashedAt: new Date(now - 60 * day),
      purgeAfter: past,
      cleanupRefusedAt: null,
      purgeStartedAt: new Date(now - 5 * day),
      purgeRetryable: true,
      ...codeCopy,
    });
    await runTrash();
    expect(await File.findOne({ file_id: 'return-v90' }).lean()).toBeNull();
  });

  it('protects restored expired trashed files until graceUntil, clears cleanupGraceUntil on restore, permits manual purge, and handles concurrent grace atomically', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const graceUntil = new Date(now + 30 * day);
    for (const name of ['restore-exp.py', 'man-mod.py', 'man-v90.py', 'race-exp.py']) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 3;

    for (const doc of [
      {
        file_id: 'restore-exp',
        filename: 'restore-exp.py',
        filepath: `/uploads/${userId}/restore-exp.py`,
        embedded: false,
        expiredAt: past,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
        purgeStartedAt: new Date(now - 3 * day),
        purgeRetryable: true,
        purgeIntact: true,
        purgeIntactAt: new Date(now - 3 * day),
        cleanupRefusedAt: new Date(now - 3 * day),
        ...codeCopy,
      },
      {
        file_id: 'man-mod',
        filename: 'man-mod.py',
        filepath: `/uploads/${userId}/man-mod.py`,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: graceUntil,
        cleanupRefusedAt: null,
        cleanupGraceUntil: graceUntil,
        ...codeCopy,
      },
      {
        file_id: 'man-v90',
        filename: 'man-v90.py',
        filepath: `/uploads/${userId}/man-v90.py`,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: graceUntil,
        purgeStartedAt: new Date(now - 1000),
        purgeRetryable: true,
        cleanupRefusedAt: null,
        cleanupGraceUntil: graceUntil,
        ...codeCopy,
      },
      {
        file_id: 'race-exp',
        filename: 'race-exp.py',
        filepath: `/uploads/${userId}/race-exp.py`,
        embedded: false,
        expiredAt: past,
        cleanupRefusedAt: past,
        ...codeCopy,
      },
    ]) {
      await addFile(doc);
    }

    // 1. Grace on modern refused trashed file with past expiredAt -> restore clears cleanupGraceUntil, keeps deletionRetryAt!
    const handle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(handle);
    expect((await methods.getCleanupGraceSummary(new Date())).count).toBe(3);

    const server = app('cleanup');
    await request(server).post('/trash/restore-exp/restore').expect(204);
    const restored = await File.findOne({ file_id: 'restore-exp' })
      .select('+retentionHold +cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(restored?.trashedAt).toBeUndefined();
    expect(restored?.retentionHold).toBeInstanceOf(Date);
    expect(restored?.cleanupGraceUntil).toBeUndefined();
    expect(restored?.cleanupRefusedAt).toBeNull();
    expect((restored?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
    expect((await methods.getCleanupGraceSummary(new Date())).count).toBe(2);
    // Simulate 25h later when retentionHold expires with no permanent holder: deletionRetryAt still protects it.
    await methods.releaseHeldFiles(10, { now: new Date(now + 2 * day) });
    const dueEarly = await methods.getExpiredFiles(10, { now: new Date(now + 2 * day) });
    expect(dueEarly.map((f) => f.file_id)).not.toContain('restore-exp');
    const dueAfterGrace = await methods.getExpiredFiles(10, { now: new Date(now + 31 * day) });
    expect(dueAfterGrace.map((f) => f.file_id)).toContain('restore-exp');

    // 2. Manual Trash purge works AT ONCE during grace for both modern-graced and legacy v0.9.0-graced files.
    await request(server).delete('/trash/man-mod').expect(204);
    await request(server).delete('/trash/man-v90').expect(204);
    expect(await File.findOne({ file_id: 'man-mod' }).lean()).toBeNull();
    expect(await File.findOne({ file_id: 'man-v90' }).lean()).toBeNull();

    // 3. Concurrent atomic postponement succeeds for exactly one caller.
    const row = await File.findOne({ file_id: 'race-exp' }).lean();
    const outcomes = await Promise.all([
      methods.postponeExpiredFileForGrace(row!, graceUntil),
      methods.postponeExpiredFileForGrace(row!, graceUntil),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it('never exposes cleanupRefusedAt or cleanupGraceUntil to client queries or copies them across rows', async () => {
    const graceUntil = new Date(Date.now() + 10 * day);
    const refusedAt = new Date(Date.now() - day);
    await addFile({
      file_id: 'hidden-lib',
      filename: 'hidden-lib.png',
      context: 'image_generation',
      embedded: false,
      cleanupRefusedAt: refusedAt,
      cleanupGraceUntil: graceUntil,
    });
    await addFile({
      file_id: 'hidden-trash',
      filename: 'hidden-trash.txt',
      embedded: false,
      trashedAt: new Date(Date.now() - day),
      purgeAfter: graceUntil,
      cleanupRefusedAt: refusedAt,
      cleanupGraceUntil: graceUntil,
    });

    const libList = await methods.getFiles({ user: userId });
    const libFull = await methods.getFiles({ user: userId }, {}, {});
    const byId = await methods.findFileById('hidden-lib');
    const catalog = await methods.listCatalogFiles({ userId, limit: 10, search: '', view: 'all' });
    const pagedByDate = await methods.listFilesPage({ userId, limit: 10 });
    const pagedByName = await methods.listFilesPage({
      userId,
      limit: 10,
      sortBy: 'filename',
      sortOrder: 'asc',
    });
    const agentFiles = await methods.listAgentFiles(['hidden-lib', 'hidden-trash'], { userId });
    const trashedPage = await methods.listTrashedFiles({ userId, limit: 10 });

    const allReturned: unknown[] = [
      ...(libList ?? []),
      ...(libFull ?? []),
      ...(byId ? [byId] : []),
      ...catalog.files,
      ...pagedByDate.files,
      ...pagedByName.files,
      ...agentFiles,
      ...trashedPage.files,
    ];
    expect(allReturned.length).toBeGreaterThanOrEqual(8);
    for (const item of allReturned) {
      expect(item).not.toHaveProperty('cleanupRefusedAt');
      expect(item).not.toHaveProperty('cleanupGraceUntil');
    }

    // Spreading a row with both fields into createFile or updateFile must never persist them.
    const raw = await File.findOne({ file_id: 'hidden-lib' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(raw?.cleanupRefusedAt).toBeInstanceOf(Date);
    expect(raw?.cleanupGraceUntil).toBeInstanceOf(Date);
    await methods.createFile(
      {
        file_id: 'copied-row',
        user: owner,
        filename: 'copied.png',
        filepath: `/uploads/${userId}/copied.png`,
        type: 'image/png',
        bytes: 5,
        source: 'local',
        cleanupRefusedAt: raw!.cleanupRefusedAt,
        cleanupGraceUntil: raw!.cleanupGraceUntil,
      },
      true,
    );
    await methods.updateFile({
      file_id: 'copied-row',
      filename: 'copied-updated.png',
      cleanupRefusedAt: raw!.cleanupRefusedAt,
      cleanupGraceUntil: raw!.cleanupGraceUntil,
    });
    const copied = await File.findOne({ file_id: 'copied-row' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(copied?.cleanupRefusedAt).toBeUndefined();
    expect(copied?.cleanupGraceUntil).toBeUndefined();
  });

  it('retries an ordinary expired-file failure after one interval instead of granting grace', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const filePath = `/uploads/${userId}/exp-429.py`;
    await writeFile(path.join(directory, userId, 'exp-429.py'), 'x');
    codeCopies = 1;
    await addFile({
      file_id: 'exp-429',
      filename: 'exp-429.py',
      filepath: filePath,
      embedded: false,
      expiredAt: past,
      ...codeCopy,
    });
    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    // Pass 1: ordinary failure before storage claim (e.g. 429 / lock conflict; no blockedFileIds, no deletionPending).
    await sweepExpiredFiles(
      { appConfig: config('cleanup'), limit: 10 },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: async () => ({ deletedFileIds: [], failedFileIds: ['exp-429'] }),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    // One interval passes -> pass 2 must retry and delete immediately, not postpone 30 days.
    await File.updateOne({ file_id: 'exp-429' }, { $set: { deletionRetryAt: past } });
    await sweepExpiredFiles(
      { appConfig: config('cleanup'), limit: 10 },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    expect(await File.findOne({ file_id: 'exp-429' }).lean()).toBeNull();
    expect(sweepLogger.warn).not.toHaveBeenCalled();
  });

  it('does not grant new grace after an untouched failure on a graced or manually purged trashed file', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    for (const name of ['untouched-man.py', 'untouched-sweep.py']) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 2;
    for (const id of ['untouched-man', 'untouched-sweep']) {
      await addFile({
        file_id: id,
        filename: `${id}.py`,
        filepath: `/uploads/${userId}/${id}.py`,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
        purgeStartedAt: new Date(now - 3 * day),
        purgeRetryable: true,
        ...codeCopy,
      });
    }
    // Pass 1: v0.9.0-refused files receive their one grace period.
    const graceHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(graceHandle);

    // 2a. User chooses permanent delete during grace, and that attempt fails untouched (not blocked).
    const failUntouchedServer = express();
    failUntouchedServer.use(express.json());
    failUntouchedServer.use((req, _res, next) => {
      Object.assign(req, { user: { id: userId }, config: config('cleanup') });
      next();
    });
    const failHandlers = createTrashHandlers({
      ...methods,
      processDeleteRequest: async ({ files: [file] }) => ({
        deletedFileIds: [],
        failedFileIds: [file.file_id],
        intactFileIds: [file.file_id],
      }),
    });
    failUntouchedServer.delete('/trash/:fileId', failHandlers.purge);
    await request(failUntouchedServer).delete('/trash/untouched-man').expect(503);

    // 2b. Second file finishes grace, then a sweep attempt fails untouched (not blocked).
    await File.updateOne({ file_id: 'untouched-sweep' }, { $set: { purgeAfter: past } });
    const failSweep = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: async ({ files: [file] }) => ({
          deletedFileIds: [],
          failedFileIds: [file.file_id],
          intactFileIds: [file.file_id],
        }),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(failSweep);

    // Next sweep with working storage must delete BOTH immediately, never granting a new 30d grace.
    const deleteHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(deleteHandle);
    expect(
      await File.find({ file_id: { $in: ['untouched-man', 'untouched-sweep'] } }).lean(),
    ).toEqual([]);
  });

  it('preserves refusal state when claimTrashBatch retries an unverified row or config loading fails', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const trashedAt = new Date(now - 35 * day);
    await writeFile(path.join(directory, userId, 'unverified-v90.py'), 'u');
    codeCopies = 1;
    await addFile({
      file_id: 'unverified-v90',
      filename: 'unverified-v90.py',
      filepath: `/uploads/${userId}/unverified-v90.py`,
      embedded: false,
      trashedAt,
      purgeAfter: past,
      purgeStartedAt: new Date(now - 3 * day),
      purgeRetryable: true,
      usage: 2,
      trashUsage: 1,
      trashUsageAt: trashedAt,
      ...codeCopy,
    });
    // Pass 1: claimTrashBatch tries to verify intact bytes for a reused legacy row, storage throws -> retryTrashedFile(file).
    const unverifiedSweep = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: async () => {
          throw new Error('storage timeout');
        },
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(unverifiedSweep);

    // Later reuse is gone and storage is back -> row must still get grace, not delete immediately!
    await File.updateOne({ file_id: 'unverified-v90' }, { $set: { usage: 1, purgeAfter: past } });
    const graceSweep = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(graceSweep);
    const kept = await File.findOne({ file_id: 'unverified-v90' }).lean();
    expect(kept).not.toBeNull();
    expect((kept?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);

    // Config-load failure before decision must also leave refusal state untouched.
    await addFile({
      file_id: 'unloaded-v90',
      filename: 'unloaded-v90.py',
      filepath: `/uploads/${userId}/unverified-v90.py`,
      embedded: false,
      trashedAt,
      purgeAfter: past,
      purgeStartedAt: new Date(now - 3 * day),
      purgeRetryable: true,
      ...codeCopy,
    });
    const badCfgSweep = startTrashPurge(
      {
        appConfig: config('cleanup'),
        loadAppConfig: async () => {
          throw new Error('config store unreachable');
        },
      },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(badCfgSweep);
    const afterBadCfg = await File.findOne({ file_id: 'unloaded-v90' })
      .select('+cleanupRefusedAt')
      .lean();
    expect(afterBadCfg?.cleanupRefusedAt).toBeUndefined();
    const retryAfterCfg = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(retryAfterCfg);
    const gracedAfterCfg = await File.findOne({ file_id: 'unloaded-v90' }).lean();
    expect((gracedAfterCfg?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
  });

  it('excludes later failed files from startup summary, reports first to last date, and states conditional deletion', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    for (const name of ['wait-7d.py', 'wait-30d.py', 'later-fail.py']) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 3;
    for (const doc of [
      {
        file_id: 'wait-7d',
        filename: 'wait-7d.py',
        filepath: `/uploads/${userId}/wait-7d.py`,
        embedded: false,
        trashedAt: new Date(now - 35 * day),
        purgeAfter: past,
        cleanupRefusedAt: past,
        ...codeCopy,
      },
      {
        file_id: 'wait-30d',
        filename: 'wait-30d.py',
        filepath: `/uploads/${userId}/wait-30d.py`,
        embedded: false,
        expiredAt: past,
        cleanupRefusedAt: past,
        ...codeCopy,
      },
      {
        file_id: 'later-fail',
        filename: 'later-fail.py',
        filepath: `/uploads/${userId}/later-fail.py`,
        embedded: false,
        expiredAt: past,
        cleanupRefusedAt: past,
        ...codeCopy,
      },
    ]) {
      await addFile(doc);
    }
    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    // Postpone wait-7d with 7 days, and wait-30d + later-fail with 30 days.
    const trashHandle = startTrashPurge(
      { appConfig: { ...config('cleanup'), fileTrashRetentionDays: 7 } as AppConfig },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(trashHandle);
    await sweepExpiredFiles(
      { appConfig: { ...config('cleanup'), fileTrashRetentionDays: 30 } as AppConfig, limit: 10 },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    // later-fail finishes its grace period, then hits a real 503 failure (which pushes deletionRetryAt into the future).
    await File.updateOne({ file_id: 'later-fail' }, { $set: { deletionRetryAt: past } });
    codeRefuses = 503;
    await sweepExpiredFiles(
      { appConfig: config('cleanup'), limit: 10 },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    codeRefuses = false;

    const wait7d = await File.findOne({ file_id: 'wait-7d' }).lean();
    const wait30d = await File.findOne({ file_id: 'wait-30d' }).lean();
    const bootLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const bootHandle = startFileSweeps(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: jest.fn().mockResolvedValue(null),
        retryTrashedFile: methods.retryTrashedFile,
        processDeleteRequest: deleter('cleanup'),
        sweepExpiredFiles: jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 }),
        getCleanupGraceSummary: methods.getCleanupGraceSummary,
        runAsSystem,
        isLeader: jest.fn().mockResolvedValue(true),
        logger: bootLog,
      },
    );
    await flushPass(bootHandle);
    expect(bootLog.warn).toHaveBeenCalledTimes(1);
    const line = String(bootLog.warn.mock.calls[0][0]);
    expect(line).toContain('2 overdue file(s)');
    expect(line).toContain(wait7d!.purgeAfter!.toISOString());
    expect(line).toContain(wait30d!.deletionRetryAt!.toISOString());
    expect(line).toMatch(/if fileConfig\.retainedFileCleanup is on/i);
  });

  it('preserves cleanupRefusedAt across Trash auto-restore and extension so later sweeps still grant grace', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const trashedAt = new Date(now - 35 * day);
    const beforeTrash = new Date(trashedAt.getTime() - day);
    const recentTurn = new Date(now - 5 * day);
    for (const name of ['refused-restore.py', 'refused-extend.py']) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 2;
    await addFile({
      file_id: 'refused-restore',
      filename: 'refused-restore.py',
      filepath: `/uploads/${userId}/refused-restore.py`,
      embedded: false,
      expiredAt: past,
      trashedAt,
      purgeAfter: past,
      usage: 1,
      trashUsage: 1,
      trashUsageAt: trashedAt,
      ...codeCopy,
    });
    await addFile({
      file_id: 'refused-extend',
      filename: 'refused-extend.py',
      filepath: `/uploads/${userId}/refused-extend.py`,
      embedded: false,
      expiredAt: past,
      trashedAt,
      purgeAfter: past,
      usage: 1,
      trashUsage: 1,
      trashUsageAt: trashedAt,
      ...codeCopy,
    });
    // Step 1: Cleanup OFF -> Trash sweep refuses both and writes cleanupRefusedAt.
    const offHandle = startTrashPurge(
      { appConfig: config(false) },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter(false),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(offHandle);

    // Step 2: refused-restore is reused (certain -> auto-restore); refused-extend has an unmarked turn (defer -> extend).
    await File.updateOne({ file_id: 'refused-restore' }, { $set: { usage: 2 } });
    await mongoose.models.Message.collection.insertMany([
      {
        _id: mongoose.Types.ObjectId.createFromTime(Math.floor(beforeTrash.getTime() / 1000)),
        messageId: 'm-ext-orig',
        conversationId: 'c-ext-refused',
        user: userId,
        files: [{ file_id: 'refused-extend', user: userId }],
        createdAt: beforeTrash,
      },
      {
        messageId: 'm-ext-turn',
        conversationId: 'c-ext-refused',
        user: userId,
        createdAt: recentTurn,
      },
    ]);
    const reuseSweep = startTrashPurge(
      { appConfig: config(false) },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter(false),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(reuseSweep);

    // Step 3: Cleanup switches ON; hold expires on refused-restore and extended purgeAfter expires on refused-extend.
    await methods.releaseHeldFiles(10, { now: new Date(now + 2 * day) });
    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    await sweepExpiredFiles(
      { appConfig: config('cleanup'), limit: 10 },
      {
        getExpiredFiles: (limit) =>
          methods.getExpiredFiles(limit, { now: new Date(now + 3 * day) }),
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    const restoredGraced = await File.findOne({ file_id: 'refused-restore' }).lean();
    expect(restoredGraced).not.toBeNull();
    expect((restoredGraced?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);

    await File.updateOne({ file_id: 'refused-extend' }, { $set: { purgeAfter: past } });
    await mongoose.models.Message.deleteMany({ conversationId: 'c-ext-refused' });
    const onTrashHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(onTrashHandle);
    const extendedGraced = await File.findOne({ file_id: 'refused-extend' }).lean();
    expect(extendedGraced).not.toBeNull();
    expect((extendedGraced?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
  });

  it('resolves per-owner config for expired grace and writes no grace or mark when owner config fails to load', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const otherOwner = new mongoose.Types.ObjectId();
    const otherUserId = otherOwner.toString();
    await mkdir(path.join(directory, otherUserId), { recursive: true });
    for (const [uid, name] of [
      [userId, 'owner-on.py'],
      [otherUserId, 'owner-off.py'],
      [userId, 'cfg-down.py'],
    ]) {
      await writeFile(path.join(directory, uid, name), name);
    }
    codeCopies = 3;

    await addFile({
      file_id: 'owner-on',
      filename: 'owner-on.py',
      filepath: `/uploads/${userId}/owner-on.py`,
      embedded: false,
      expiredAt: past,
      deletionAttempts: 1,
      deletionRetryAt: past,
      ...codeCopy,
    });
    await addFile({
      file_id: 'owner-off',
      user: otherOwner,
      filename: 'owner-off.py',
      filepath: `/uploads/${otherUserId}/owner-off.py`,
      embedded: false,
      expiredAt: past,
      deletionAttempts: 1,
      deletionRetryAt: past,
      ...codeCopy,
    });
    await addFile({
      file_id: 'cfg-down',
      filename: 'cfg-down.py',
      filepath: `/uploads/${userId}/cfg-down.py`,
      embedded: false,
      expiredAt: past,
      deletionAttempts: 1,
      deletionRetryAt: past,
      ...codeCopy,
    });

    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    // 1. When loadAppConfig fails, no grace is given, no cleanupRefusedAt mark is written, and attempts stay unchanged.
    await File.updateMany(
      { file_id: { $in: ['owner-on', 'owner-off'] } },
      { $set: { deletionRetryAt: new Date(now + day) } },
    );
    await sweepExpiredFiles(
      {
        appConfig: config('cleanup'),
        limit: 10,
        loadAppConfig: async () => {
          throw new Error('config store unreachable');
        },
      },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    const afterDown = await File.findOne({ file_id: 'cfg-down' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    expect(afterDown?.cleanupRefusedAt).toBeUndefined();
    expect(afterDown?.cleanupGraceUntil).toBeUndefined();
    expect(afterDown?.deletionAttempts).toBe(1);
    expect(sweepLogger.warn).not.toHaveBeenCalled();

    // 2. Per-owner resolution: owner-on & cfg-down get owner's 7-day grace; owner-off stays refused with cleanupRefusedAt.
    await File.updateMany(
      { file_id: { $in: ['owner-on', 'owner-off', 'cfg-down'] } },
      { $set: { deletionRetryAt: past } },
    );
    await sweepExpiredFiles(
      {
        appConfig: config(false),
        limit: 10,
        loadAppConfig: async (opts) =>
          opts?.userId === userId
            ? ({ ...config('cleanup'), fileTrashRetentionDays: 7 } as AppConfig)
            : config(false),
      },
      {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest: async ({ req, files }) =>
          deleter(req.config?.fileConfig?.retainedFileCleanup === false ? false : 'cleanup')({
            req,
            files,
          } as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    const onRow = await File.findOne({ file_id: 'owner-on' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    const downRecovered = await File.findOne({ file_id: 'cfg-down' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    const offRow = await File.findOne({ file_id: 'owner-off' })
      .select('+cleanupRefusedAt +cleanupGraceUntil')
      .lean();
    for (const graced of [onRow, downRecovered]) {
      expect(graced?.cleanupRefusedAt).toBeNull();
      expect(graced?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((graced?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(6 * day);
      expect((graced?.deletionRetryAt?.getTime() ?? 0) - now).toBeLessThanOrEqual(8 * day);
    }
    expect(offRow?.cleanupRefusedAt).toBeInstanceOf(Date);
    expect(offRow?.cleanupGraceUntil).toBeUndefined();
    expect(sweepLogger.warn).toHaveBeenCalledTimes(1);
    expect(sweepLogger.warn.mock.calls[0][0]).toMatch(/Postponed 2 overdue file\(s\)/);
  });

  it('preserves a legacy v0.9.0 refusal when claimTrashBatch extends Trash and clears purgeStartedAt', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const trashedAt = new Date(now - 35 * day);
    const beforeTrash = new Date(trashedAt.getTime() - day);
    const recentTurn = new Date(now - 5 * day);
    await writeFile(path.join(directory, userId, 'legacy-extend.py'), 'e');
    codeCopies = 1;
    await addFile({
      file_id: 'legacy-extend',
      filename: 'legacy-extend.py',
      filepath: `/uploads/${userId}/legacy-extend.py`,
      embedded: false,
      trashedAt,
      purgeAfter: past,
      purgeStartedAt: new Date(now - 3 * day),
      purgeRetryable: true,
      usage: 1,
      trashUsage: 1,
      trashUsageAt: trashedAt,
      ...codeCopy,
    });
    await mongoose.models.Message.collection.insertMany([
      {
        _id: mongoose.Types.ObjectId.createFromTime(Math.floor(beforeTrash.getTime() / 1000)),
        messageId: 'm-leg-ext-orig',
        conversationId: 'c-leg-ext',
        user: userId,
        files: [{ file_id: 'legacy-extend', user: userId }],
        createdAt: beforeTrash,
      },
      {
        messageId: 'm-leg-ext-turn',
        conversationId: 'c-leg-ext',
        user: userId,
        createdAt: recentTurn,
      },
    ]);

    // Extending Trash removes purgeStartedAt; it must stamp cleanupRefusedAt in the same update.
    const extendHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(extendHandle);
    const extended = await File.findOne({ file_id: 'legacy-extend' })
      .select('+cleanupRefusedAt')
      .lean();
    expect(extended?.purgeStartedAt).toBeUndefined();
    expect(extended?.cleanupRefusedAt).toBeInstanceOf(Date);

    // Once the extension expires, cleanup ON must still grant grace rather than delete immediately.
    await File.updateOne({ file_id: 'legacy-extend' }, { $set: { purgeAfter: past } });
    await mongoose.models.Message.deleteMany({ conversationId: 'c-leg-ext' });
    const graceHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(graceHandle);
    const graced = await File.findOne({ file_id: 'legacy-extend' }).lean();
    expect(graced).not.toBeNull();
    expect((graced?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
  });

  it('preserves a legacy v0.9.0 refusal across manual and automatic Trash restore when purgeStartedAt clears', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    const trashedAt = new Date(now - 35 * day);
    for (const name of ['legacy-manual-restore.py', 'legacy-auto-restore.py']) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 2;
    for (const id of ['legacy-manual-restore', 'legacy-auto-restore']) {
      await addFile({
        file_id: id,
        filename: `${id}.py`,
        filepath: `/uploads/${userId}/${id}.py`,
        embedded: false,
        expiredAt: past,
        trashedAt,
        purgeAfter: past,
        purgeStartedAt: new Date(now - 3 * day),
        purgeRetryable: true,
        usage: 2,
        trashUsage: 1,
        trashUsageAt: trashedAt,
        ...codeCopy,
      });
    }

    // 1. Manual restore of an older v0.9.0-refused row removes purgeStartedAt and must record cleanupRefusedAt.
    await request(app('cleanup')).post('/trash/legacy-manual-restore/restore').expect(204);
    // 2. Automatic restore in claimTrashBatch removes purgeStartedAt and must record cleanupRefusedAt.
    const autoHandle = startTrashPurge(
      { appConfig: config('cleanup') },
      {
        claimTrashedFile: methods.claimTrashedFile,
        retryTrashedFile: methods.retryTrashedFile,
        postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
        processDeleteRequest: deleter('cleanup'),
        hasStoredFile: createStoredFileChecker(),
        ragEnabled: true,
        runAsSystem,
      },
    );
    await flushPass(autoHandle);

    for (const id of ['legacy-manual-restore', 'legacy-auto-restore']) {
      const restored = await File.findOne({ file_id: id }).select('+cleanupRefusedAt').lean();
      expect(restored?.trashedAt).toBeUndefined();
      expect(restored?.purgeStartedAt).toBeUndefined();
      expect(restored?.cleanupRefusedAt).toBeInstanceOf(Date);
    }

    // After retentionHold ends, expired sweep with cleanup ON must grant grace to both.
    await methods.releaseHeldFiles(10, { now: new Date(now + 2 * day) });
    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    await sweepExpiredFiles(
      { appConfig: config('cleanup'), limit: 10 },
      {
        getExpiredFiles: (limit) =>
          methods.getExpiredFiles(limit, { now: new Date(now + 3 * day) }),
        processDeleteRequest: (params) => deleter('cleanup')(params as never),
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
        ragEnabled: true,
        logger: sweepLogger,
      },
    );
    for (const id of ['legacy-manual-restore', 'legacy-auto-restore']) {
      const graced = await File.findOne({ file_id: id }).lean();
      expect(graced).not.toBeNull();
      expect((graced?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);
    }
  });

  it('with retainedFileCleanup omitted, postpones older-version-refused files once and refuses a File Search file without vectorOwnershipTrackingStart', async () => {
    const now = Date.now();
    const past = new Date(now - 2 * day);
    for (const name of [
      'default-exp-v89.py',
      'default-trash-v90.py',
      'default-exp-fs.txt',
      'default-trash-fs.txt',
    ]) {
      await writeFile(path.join(directory, userId, name), name);
    }
    codeCopies = 2;
    await addFile({
      file_id: 'default-exp-v89',
      filename: 'default-exp-v89.py',
      filepath: `/uploads/${userId}/default-exp-v89.py`,
      embedded: false,
      expiredAt: past,
      deletionAttempts: 1,
      deletionRetryAt: past,
      ...codeCopy,
    });
    await addFile({
      file_id: 'default-trash-v90',
      filename: 'default-trash-v90.py',
      filepath: `/uploads/${userId}/default-trash-v90.py`,
      embedded: false,
      trashedAt: new Date(now - 35 * day),
      purgeAfter: past,
      purgeStartedAt: new Date(now - 3 * day),
      purgeRetryable: true,
      ...codeCopy,
    });
    await addFile({
      file_id: 'default-exp-fs',
      filename: 'default-exp-fs.txt',
      filepath: `/uploads/${userId}/default-exp-fs.txt`,
      embedded: true,
      embeddingOwnersComplete: true,
      embeddingOwnersTrackedAt: new Date(now - 10 * day),
      expiredAt: past,
      deletionAttempts: 1,
      deletionRetryAt: past,
    });
    await addFile({
      file_id: 'default-trash-fs',
      filename: 'default-trash-fs.txt',
      filepath: `/uploads/${userId}/default-trash-fs.txt`,
      embedded: true,
      embeddingOwnersComplete: true,
      embeddingOwnersTrackedAt: new Date(now - 10 * day),
      trashedAt: new Date(now - 35 * day),
      purgeAfter: past,
      purgeStartedAt: new Date(now - 3 * day),
      purgeRetryable: true,
    });

    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    try {
      await sweepExpiredFiles(
        { appConfig: config('default'), limit: 10 },
        {
          getExpiredFiles: methods.getExpiredFiles,
          processDeleteRequest: (params) => deleter('default')(params as never),
          incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
          deferExpiredFile: methods.deferExpiredFile,
          postponeExpiredFileForGrace: methods.postponeExpiredFileForGrace,
          ragEnabled: true,
          logger: sweepLogger,
        },
      );
      const trashHandle = startTrashPurge(
        { appConfig: config('default') },
        {
          claimTrashedFile: methods.claimTrashedFile,
          retryTrashedFile: methods.retryTrashedFile,
          postponeTrashedFileForGrace: methods.postponeTrashedFileForGrace,
          processDeleteRequest: deleter('default'),
          hasStoredFile: createStoredFileChecker(),
          ragEnabled: true,
          runAsSystem,
        },
      );
      await flushPass(trashHandle);

      const expCode = await File.findOne({ file_id: 'default-exp-v89' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      expect(expCode?.cleanupRefusedAt).toBeNull();
      expect(expCode?.deletionAttempts).toBeUndefined();
      expect(expCode?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((expCode?.deletionRetryAt?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);

      const trashCode = await File.findOne({ file_id: 'default-trash-v90' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      expect(trashCode?.purgeStartedAt).toBeInstanceOf(Date);
      expect(trashCode?.purgeRetryable).toBe(true);
      expect(trashCode?.cleanupRefusedAt).toBeNull();
      expect(trashCode?.cleanupGraceUntil).toBeInstanceOf(Date);
      expect((trashCode?.purgeAfter?.getTime() ?? 0) - now).toBeGreaterThan(29 * day);

      const expFs = await File.findOne({ file_id: 'default-exp-fs' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      expect(expFs?.cleanupRefusedAt).toBeInstanceOf(Date);
      expect(expFs?.cleanupGraceUntil).toBeUndefined();
      expect(expFs?.deletionAttempts).toBe(2);

      const trashFs = await File.findOne({ file_id: 'default-trash-fs' })
        .select('+cleanupRefusedAt +cleanupGraceUntil')
        .lean();
      expect(trashFs?.cleanupRefusedAt).toBeInstanceOf(Date);
      expect(trashFs?.cleanupGraceUntil).toBeUndefined();
      expect(trashFs?.purgeAfter?.getTime() ?? Infinity).toBeLessThan(now);

      expect(codeCopies).toBe(2);
      expect(sweepLogger.warn).toHaveBeenCalledTimes(1);
      expect(sweepLogger.warn.mock.calls[0][0]).toMatch(/Postponed 1 overdue file\(s\)/);
      const trashGraceLogs = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .filter((msg) => msg.includes('[files/cleanup]'));
      expect(trashGraceLogs).toHaveLength(1);
      expect(trashGraceLogs[0]).toMatch(/Postponed 1 overdue file\(s\)/);
      const refusalLogs = JSON.stringify(
        warnSpy.mock.calls.filter(([msg]) => String(msg).includes('[files/delete]')),
      );
      expect(refusalLogs).toContain('default-exp-fs');
      expect(refusalLogs).toContain('default-trash-fs');
      expect(refusalLogs).toContain('fileConfig.vectorOwnershipTrackingStart');
      expect(refusalLogs).not.toContain('fileConfig.retainedFileCleanup');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
