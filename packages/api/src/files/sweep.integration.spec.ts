import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileSources, PrincipalModel, PrincipalType } from 'librechat-data-provider';
import {
  AppService,
  BASE_CONFIG_PRINCIPAL_ID,
  createMethods,
  createModels,
  runAsSystem,
  tenantStorage,
} from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { AxiosInstance } from 'axios';
import { createDeleteFileWithSecondaryStorage } from './storage';
import { createFileProvisionRecovery } from './operations';
import { createAppConfigService } from '~/app/service';
import { finalizeFileDeletion } from './finalize';
import { createVectorFileDeleter } from './rag';
import { sweepExpiredFiles } from './sweep';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const TRACKING_START = '2020-01-01T00:00:00.000Z';

let server: InstanceType<typeof MongoMemoryServer>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  delete process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS;
  await Promise.all(
    ['Config', 'User', 'File', 'Conversation', 'Message'].map((name) =>
      mongoose.models[name]?.deleteMany({}),
    ),
  );
});

it('removes an upload with the next sweep once its last permanent holder is deleted @scenario:released-upload-leaves-with-the-next-sweep', async () => {
  const { Conversation, Message, File } = createModels(mongoose);
  const methods = createMethods(mongoose);
  const user = new mongoose.Types.ObjectId().toString();
  const due = new Date(Date.now() - 1000);
  const orphaned = randomUUID();
  const kept = randomUUID();
  /** What a conversion leaves behind: no deadline, and the one retention selected, now past. */
  for (const file_id of [orphaned, kept]) {
    await File.create({
      user,
      file_id,
      context: 'message_attachment',
      filename: 'upload',
      filepath: `${file_id}.txt`,
      type: 'text/plain',
      bytes: 1,
      retentionHold: due,
    });
  }
  /** One permanent fork per upload; the first is deleted the way a user deletes a chat. */
  const forks = [orphaned, kept].map(() => randomUUID());
  for (const [index, file_id] of [orphaned, kept].entries()) {
    await Conversation.create({
      user,
      conversationId: forks[index],
      title: 'Permanent fork',
      endpoint: 'openAI',
    });
    await Message.create({
      user,
      conversationId: forks[index],
      messageId: randomUUID(),
      text: 'fork',
      isCreatedByUser: true,
      files: [{ file_id }],
    });
  }
  await methods.deleteConvos(user, { conversationId: forks[0] });

  const processDeleteRequest = jest.fn(async ({ files }: { files: { file_id: string }[] }) => {
    await File.deleteMany({ file_id: { $in: files.map((file) => file.file_id) } });
    return { deletedFileIds: files.map((file) => file.file_id), failedFileIds: [] };
  });
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const sweep = () =>
    sweepExpiredFiles(
      { limit: 10 },
      {
        getExpiredFiles: methods.getExpiredFiles,
        releaseHeldFiles: methods.releaseHeldFiles,
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        processDeleteRequest,
        logger,
      },
    );

  expect(await sweep()).toEqual({ scanned: 1, deleted: 1, failed: 0 });
  expect(processDeleteRequest).toHaveBeenCalledTimes(1);
  expect(processDeleteRequest.mock.calls[0][0].files.map((file) => file.file_id)).toEqual([
    orphaned,
  ]);
  expect(await File.findOne({ file_id: orphaned }).lean()).toBeNull();

  /** The upload a permanent fork still references stays undated and is looked at again a day on. */
  const stayed = await File.findOne({ file_id: kept }).select('+retentionHold').lean();
  expect(stayed?.expiredAt).toBeUndefined();
  expect(stayed?.retentionHold?.getTime()).toBeGreaterThan(Date.now() + DAY - 60_000);

  expect(await sweep()).toEqual({ scanned: 0, deleted: 0, failed: 0 });
  expect(processDeleteRequest).toHaveBeenCalledTimes(1);
});

describe('expired file sweep resolved owner config', () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  function createMemoryCache(namespace: string) {
    const store = new Map<string, unknown>();
    return {
      opts: {
        store: {
          keys: () => store.keys(),
        },
      },
      get: async (key: string) => store.get(`${namespace}:${key}`),
      set: async (key: string, value: unknown) => {
        store.set(`${namespace}:${key}`, value);
        return true;
      },
      delete: async (key: string) => store.delete(`${namespace}:${key}`),
    };
  }

  function createHarness(yamlConfig: Partial<TCustomConfig>) {
    const models = createModels(mongoose);
    const methods = createMethods(mongoose);
    const cache = createMemoryCache('app_config');
    const configService = createAppConfigService({
      loadBaseConfig: () => AppService({ config: yamlConfig }),
      setCachedTools: async () => undefined,
      getCache: () => cache,
      cacheKeys: { APP_CONFIG: 'app_config' },
      getApplicableConfigs: methods.getApplicableConfigs,
      getUserPrincipals: methods.getUserPrincipals,
    });
    const fileStorage = { ...methods, recovery: createFileProvisionRecovery() };
    const codeCopies = new Set<string>();
    const vectorCopies = new Set<string>();

    const processDeleteRequest = async ({
      req,
      files,
    }: Parameters<Parameters<typeof sweepExpiredFiles>[1]['processDeleteRequest']>[0]) => {
      const deletedFileIds: string[] = [];
      const failedFileIds: string[] = [];
      const removedFileIds: string[] = [];
      for (const file of files as unknown as IMongoFile[]) {
        const remove = createDeleteFileWithSecondaryStorage({
          source: file.source ?? FileSources.local,
          deleteFile: async () => undefined,
          getDeleteFile: (source) =>
            source === FileSources.execute_code
              ? async (_req, target) => {
                  codeCopies.delete(target.file_id ?? '');
                  await models.File.updateOne(
                    { file_id: target.file_id },
                    { $unset: { 'metadata.codeEnvRef': 1 } },
                    { timestamps: false },
                  );
                  return { deleted: true as const };
                }
              : async (vectorReq, target) =>
                  createVectorFileDeleter({
                    baseUrl: 'http://rag.invalid',
                    httpClient: {
                      delete: async () => {
                        if (target.file_id) {
                          vectorCopies.delete(target.file_id);
                        }
                        return {};
                      },
                    } as unknown as AxiosInstance,
                    generateToken: async () => 'token',
                    ownershipTrackingStart:
                      vectorReq.config?.fileConfig?.vectorOwnershipTrackingStart,
                  })({ user: vectorReq.user }, target as IMongoFile),
          clearFileEmbeddings: methods.clearFileEmbeddings,
          isFileStorageClean: methods.isFileStorageClean,
          fileStorage,
          logger,
          ragEnabled: true,
          onRemoval: () => removedFileIds.push(file.file_id),
        });
        await remove(req as never, file as never)
          .then(() => deletedFileIds.push(file.file_id))
          .catch(() => failedFileIds.push(file.file_id));
      }
      return finalizeFileDeletion(
        {
          deletedFileIds,
          failedFileIds,
          removedFileIds,
          files: files as never,
          userId: req.user.id,
          tenantId: req.user.tenantId,
          fileConfig: req.config?.fileConfig,
          ragEnabled: true,
        },
        {
          deleteFiles: methods.deleteFiles,
          removeAgentResourceFilesFromAllAgents: methods.removeAgentResourceFilesFromAllAgents,
          logger,
        },
      );
    };

    const seedExpiredFile = async (
      user: mongoose.Types.ObjectId,
      extra: Partial<IMongoFile> = {},
    ) => {
      const file_id = randomUUID();
      const hasCode = extra.metadata?.codeEnvRef != null;
      if (hasCode) {
        codeCopies.add(file_id);
      }
      if (extra.embedded === true) {
        vectorCopies.add(file_id);
      }
      await models.File.create({
        user,
        file_id,
        context: 'message_attachment',
        filename: 'report.txt',
        filepath: `/uploads/${user.toString()}/${file_id}.txt`,
        type: 'text/plain',
        bytes: 12,
        source: FileSources.local,
        expiredAt: new Date(Date.now() - 1000),
        ...extra,
      });
      return file_id;
    };

    return {
      models,
      methods,
      configService,
      processDeleteRequest,
      seedExpiredFile,
      codeCopies,
      vectorCopies,
    };
  }

  it('keeps an expired file with a code copy or embeddings when yaml is true and the panel sets false', async () => {
    const {
      models,
      methods,
      configService,
      processDeleteRequest,
      seedExpiredFile,
      codeCopies,
      vectorCopies,
    } = createHarness({
      fileConfig: {
        retainedFileCleanup: true,
        vectorOwnershipTrackingStart: TRACKING_START,
      },
    });
    const baseConfig = await configService.getAppConfig({ baseOnly: true });
    const user = await models.User.create({
      name: 'Owner',
      email: 'owner-keep@example.com',
      role: 'USER',
    });
    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE_CONFIG_PRINCIPAL_ID,
      PrincipalModel.ROLE,
      { fileConfig: { retainedFileCleanup: false } },
      0,
    );
    const fileId = await seedExpiredFile(user._id, {
      embedded: true,
      embeddingOwnersComplete: true,
      embeddingOwnersTrackedAt: new Date(),
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: user._id.toString(),
          storage_session_id: 'session-1',
          file_id: 'code-copy-1',
        },
      },
    });

    const result = await runAsSystem(() =>
      sweepExpiredFiles(
        { appConfig: baseConfig, loadAppConfig: configService.getAppConfig, limit: 10 },
        {
          getExpiredFiles: methods.getExpiredFiles,
          processDeleteRequest,
          incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
          deferExpiredFile: methods.deferExpiredFile,
          getUserById: (id) => methods.getUserById(id, 'role idOnTheSource'),
          logger,
        },
      ),
    );

    expect(result).toEqual({ scanned: 1, deleted: 0, failed: 1 });
    expect(await models.File.findOne({ file_id: fileId }).lean()).not.toBeNull();
    expect(codeCopies.has(fileId)).toBe(true);
    expect(vectorCopies.has(fileId)).toBe(true);
  });

  it('deletes an expired file when yaml is unset and the owner panel override enables cleanup', async () => {
    const {
      models,
      methods,
      configService,
      processDeleteRequest,
      seedExpiredFile,
      codeCopies,
      vectorCopies,
    } = createHarness({});
    const baseConfig = await configService.getAppConfig({ baseOnly: true });
    const tenantId = 'tenant-cleanup';
    const user = await tenantStorage.run({ tenantId }, () =>
      models.User.create({
        name: 'Tenant User',
        email: 'owner-delete@example.com',
        role: 'USER',
        tenantId,
      }),
    );
    await tenantStorage.run({ tenantId }, () =>
      methods.upsertConfig(
        PrincipalType.ROLE,
        'USER',
        PrincipalModel.ROLE,
        {
          fileConfig: {
            retainedFileCleanup: true,
            vectorOwnershipTrackingStart: TRACKING_START,
          },
        },
        10,
      ),
    );
    const fileId = await tenantStorage.run({ tenantId }, () =>
      seedExpiredFile(user._id, {
        tenantId,
        embedded: true,
        embeddingOwnersComplete: true,
        embeddingOwnersTrackedAt: new Date(),
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: user._id.toString(),
            storage_session_id: 'session-2',
            file_id: 'code-copy-2',
          },
        },
      }),
    );

    const result = await runAsSystem(() =>
      sweepExpiredFiles(
        { appConfig: baseConfig, loadAppConfig: configService.getAppConfig, limit: 10 },
        {
          getExpiredFiles: methods.getExpiredFiles,
          processDeleteRequest,
          incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
          deferExpiredFile: methods.deferExpiredFile,
          getUserById: (id) => methods.getUserById(id, 'role idOnTheSource'),
          logger,
        },
      ),
    );

    expect(result).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(await runAsSystem(() => models.File.findOne({ file_id: fileId }).lean())).toBeNull();
    expect(codeCopies.has(fileId)).toBe(false);
    expect(vectorCopies.has(fileId)).toBe(false);
  });

  it('keeps an expired file without parking it when owner config loading fails', async () => {
    process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS = '2';
    const { models, methods, configService, processDeleteRequest, seedExpiredFile, codeCopies } =
      createHarness({
        fileConfig: { retainedFileCleanup: true },
      });
    const baseConfig = await configService.getAppConfig({ baseOnly: true });
    const failingUser = await models.User.create({
      name: 'Failing Owner',
      email: 'owner-outage@example.com',
      role: 'USER',
    });
    const healthyUser = await models.User.create({
      name: 'Healthy Owner',
      email: 'owner-healthy@example.com',
      role: 'USER',
    });
    const fileId = await seedExpiredFile(failingUser._id, {
      expiredAt: new Date(Date.now() - 6 * HOUR),
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: failingUser._id.toString(),
          storage_session_id: 'session-3',
          file_id: 'code-copy-3',
        },
      },
    });
    const otherFileId = await seedExpiredFile(healthyUser._id, {
      expiredAt: new Date(Date.now() - HOUR),
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: healthyUser._id.toString(),
          storage_session_id: 'session-3b',
          file_id: 'code-copy-3b',
        },
      },
    });
    let outage = true;
    const loadAppConfig: typeof configService.getAppConfig = async (options) => {
      if (outage && options?.userId === failingUser._id.toString()) {
        throw new Error('config store unavailable');
      }
      return configService.getAppConfig(options);
    };

    const runPass = (now: Date, limit = 1) =>
      runAsSystem(() =>
        sweepExpiredFiles(
          { appConfig: baseConfig, loadAppConfig, limit },
          {
            getExpiredFiles: (batchLimit) => methods.getExpiredFiles(batchLimit, { now }),
            processDeleteRequest,
            incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
            deferExpiredFile: methods.deferExpiredFile,
            getUserById: (id) => methods.getUserById(id, 'role idOnTheSource'),
            logger,
          },
        ),
      );

    const t0 = Date.now();
    expect(await runPass(new Date(t0), 1)).toEqual({ scanned: 1, deleted: 0, failed: 1 });
    // Delay grows with overdue age (6h overdue -> ~6h deferral, longer than 2 * 1h interval).
    const afterFirst = await models.File.findOne({ file_id: fileId }).lean();
    expect(afterFirst?.deletionRetryAt).toBeInstanceOf(Date);
    expect(afterFirst!.deletionRetryAt!.getTime() - t0).toBeGreaterThan(5 * HOUR);
    expect(afterFirst!.deletionRetryAt!.getTime() - t0).toBeLessThan(7 * HOUR);

    // An intervening pass is not blocked by the older failing file and deletes the other owner's file.
    expect(await runPass(new Date(t0 + HOUR), 1)).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(await models.File.findOne({ file_id: otherFileId }).lean()).toBeNull();

    // Long overdue files cap at 24h under a sub-24h interval, without incrementing deletionAttempts.
    await models.File.updateOne(
      { file_id: fileId },
      { $set: { expiredAt: new Date(Date.now() - 72 * HOUR), deletionRetryAt: null } },
    );
    const tCap = Date.now();
    expect(await runPass(new Date(tCap), 1)).toEqual({ scanned: 1, deleted: 0, failed: 1 });
    const afterCap = await models.File.findOne({ file_id: fileId }).lean();
    expect(afterCap!.deletionRetryAt!.getTime() - tCap).toBeGreaterThan(23 * HOUR);
    expect(afterCap!.deletionRetryAt!.getTime() - tCap).toBeLessThanOrEqual(DAY + 60_000);

    // With a 24h+ sweep interval, deferral exceeds the interval so the next pass still reaches other owners.
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = String(DAY);
    let tDaily = 0;
    try {
      await models.File.updateOne({ file_id: fileId }, { $set: { deletionRetryAt: null } });
      tDaily = Date.now();
      expect(await runPass(new Date(tDaily), 1)).toEqual({ scanned: 1, deleted: 0, failed: 1 });
    } finally {
      delete process.env.FILE_RETENTION_SWEEP_INTERVAL_MS;
    }

    const kept = await models.File.findOne({ file_id: fileId }).lean();
    expect(kept).not.toBeNull();
    expect(kept?.deletionAttempts).toBeUndefined();
    expect(kept?.deletionRetryAt).toBeInstanceOf(Date);
    expect(kept!.deletionRetryAt!.getTime() - tDaily).toBeGreaterThan(DAY);
    expect(kept!.deletionRetryAt!.getTime() - tDaily).toBeLessThanOrEqual(2 * DAY + 60_000);
    expect(codeCopies.has(fileId)).toBe(true);

    outage = false;
    const afterRetry = new Date(kept!.deletionRetryAt!.getTime() + 1000);
    expect(await runPass(afterRetry, 1)).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(await models.File.findOne({ file_id: fileId }).lean()).toBeNull();
    expect(codeCopies.has(fileId)).toBe(false);
  });

  it('picks up a panel override change on the next pass without restarting', async () => {
    const { models, methods, configService, processDeleteRequest, seedExpiredFile, codeCopies } =
      createHarness({
        fileConfig: { retainedFileCleanup: true },
      });
    const baseConfig = await configService.getAppConfig({ baseOnly: true });
    const user = await models.User.create({
      name: 'Owner',
      email: 'owner-next-pass@example.com',
      role: 'USER',
    });
    await methods.upsertConfig(
      PrincipalType.ROLE,
      BASE_CONFIG_PRINCIPAL_ID,
      PrincipalModel.ROLE,
      { fileConfig: { retainedFileCleanup: false } },
      0,
    );
    const fileId = await seedExpiredFile(user._id, {
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: user._id.toString(),
          storage_session_id: 'session-4',
          file_id: 'code-copy-4',
        },
      },
    });
    const sweepOptions = {
      appConfig: baseConfig,
      loadAppConfig: configService.getAppConfig,
      limit: 10,
    };

    const first = await runAsSystem(() =>
      sweepExpiredFiles(sweepOptions, {
        getExpiredFiles: methods.getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        getUserById: (id) => methods.getUserById(id, 'role idOnTheSource'),
        logger,
      }),
    );
    expect(first).toEqual({ scanned: 1, deleted: 0, failed: 1 });
    expect(await models.File.findOne({ file_id: fileId }).lean()).not.toBeNull();
    expect(codeCopies.has(fileId)).toBe(true);

    await methods.deleteConfig(PrincipalType.ROLE, BASE_CONFIG_PRINCIPAL_ID);
    await configService.clearOverrideCache();

    const nextPassAt = new Date(Date.now() + 2 * HOUR);
    const second = await runAsSystem(() =>
      sweepExpiredFiles(sweepOptions, {
        getExpiredFiles: (limit) => methods.getExpiredFiles(limit, { now: nextPassAt }),
        processDeleteRequest,
        incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
        deferExpiredFile: methods.deferExpiredFile,
        getUserById: (id) => methods.getUserById(id, 'role idOnTheSource'),
        logger,
      }),
    );
    expect(second).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(await models.File.findOne({ file_id: fileId }).lean()).toBeNull();
    expect(codeCopies.has(fileId)).toBe(false);
  });
});
