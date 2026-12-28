import os from 'node:os';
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
  await File.deleteMany({});
  await mkdir(path.join(directory, userId), { recursive: true });
  await writeFile(bytes(), 'notes');
});

function config(switchedOn: boolean): AppConfig {
  return {
    paths: { uploads: directory, publicPath: directory },
    fileConfig: switchedOn
      ? { retainedFileCleanup: true, vectorOwnershipTrackingStart: '2020-01-01T00:00:00Z' }
      : {},
  } as unknown as AppConfig;
}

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
    ownershipTrackingStart: '2020-01-01T00:00:00Z',
  });

type DeleteParams = Parameters<
  Parameters<typeof createTrashHandlers>[0]['processDeleteRequest']
>[0];

function deleter(switchedOn: boolean) {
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
        getDeleteFile: () => vectors(),
        clearFileEmbeddings: methods.clearFileEmbeddings,
        isFileStorageClean: methods.isFileStorageClean,
        fileStorage,
        logger,
        onRemoval: () => removedFileIds.push(file.file_id),
      });
      await remove({ user: { id: userId }, config: config(switchedOn) } as never, file as never)
        .then(() => deletedFileIds.push(file.file_id))
        .catch(() => failedFileIds.push(file.file_id));
    }
    return finalizeFileDeletion(
      { deletedFileIds, failedFileIds, removedFileIds, files: files as never, userId },
      {
        deleteFiles: methods.deleteFiles,
        removeAgentResourceFilesFromAllAgents: methods.removeAgentResourceFilesFromAllAgents,
        logger,
      },
    );
  };
}

function app(switchedOn: boolean) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    Object.assign(req, { user: { id: userId }, config: config(switchedOn) });
    next();
  });
  const handlers = createTrashHandlers({ ...methods, processDeleteRequest: deleter(switchedOn) });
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

const listed = async (server: express.Express) =>
  ((await request(server).get('/trash').expect(200)).body as TrashPage).files;

it('keeps a file in Trash, restorable, when the delete was refused before removing anything', async () => {
  const server = app(false);
  await addFile();
  await request(server).post('/trash/notes').expect(204);

  await request(server).delete('/trash/notes').expect(503);
  await request(server).delete('/trash/notes').expect(503);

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

  await request(server).delete('/trash/notes').expect(503);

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

it.each([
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
