import mongoose from 'mongoose';
import { ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileContext, FileSources } from 'librechat-data-provider';
import { CodeUploadRecoveryError, recoverStuckCodeUploads } from './codeUploads';
import { createMethods } from '~/methods';
import { createModels } from '~/models';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
const db = () => mongoose.connection.db!;
const files = () => db().collection('files');
const claimsOf = async (fileId: string) =>
  (await files().findOne({ file_id: fileId }))?.storageOperations?.provisioning;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  methods = createMethods(mongoose);
}, 30_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

function baseFile(overrides: Record<string, unknown> = {}) {
  return {
    user: new ObjectId(),
    file_id: `file-${new ObjectId().toHexString()}`,
    filename: 'secret-report.csv',
    filepath: '/uploads/secret-report.csv',
    type: 'text/csv',
    bytes: 128,
    source: FileSources.local,
    context: FileContext.message_attachment,
    usage: 0,
    object: 'file',
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

it('validates all options before touching the database', async () => {
  await expect(recoverStuckCodeUploads(mongoose.connection, { dryRun: false })).rejects.toThrow(
    'paused',
  );
  await expect(recoverStuckCodeUploads(mongoose.connection, { tenantId: '   ' })).rejects.toThrow(
    'tenantId',
  );
  await expect(
    recoverStuckCodeUploads(mongoose.connection, { userId: 'not-an-object-id' }),
  ).rejects.toThrow('userId');
  await expect(recoverStuckCodeUploads(mongoose.connection, { fileId: '' })).rejects.toThrow(
    'fileId',
  );
  await expect(recoverStuckCodeUploads(mongoose.connection, { batchSize: 0 })).rejects.toThrow(
    'batchSize',
  );
  await expect(recoverStuckCodeUploads(mongoose.connection, { recordLimit: -1 })).rejects.toThrow(
    'recordLimit',
  );
  await expect(
    recoverStuckCodeUploads(mongoose.connection, { tenantSummaryLimit: 0 }),
  ).rejects.toThrow('tenantSummaryLimit');
  await expect(
    recoverStuckCodeUploads(mongoose.connection, { maxTimeMS: Number.NaN }),
  ).rejects.toThrow('maxTimeMS');
  await expect(
    recoverStuckCodeUploads(mongoose.connection, { maxTimeMS: 2_147_483_648 }),
  ).rejects.toThrow('maxTimeMS');
  expect(await db().listCollections().toArray()).toEqual([]);
});

it('previews stuck claims without writing, then releases them to unblock deletion, trash, and cleanup', async () => {
  const user = new ObjectId();
  const updatedAt = new Date('2026-12-10T12:00:00.000Z');
  const codeEnvRef = {
    kind: 'user',
    id: user.toHexString(),
    storage_session_id: 'sess-1',
    file_id: 'remote-1',
  };
  await files().insertOne(
    baseFile({
      user,
      file_id: 'stuck-code-file',
      tenantId: 'tenant-a',
      updatedAt,
      metadata: { codeEnvRef, codeDestination: true },
      storageOperations: {
        provisioning: ['claim-1', 'claim-2'],
        futureFence: 'keep-me',
      },
    }),
  );

  // While stuck, deletion and trash fail closed.
  expect(
    await methods.acquireFileDeletion({
      file_id: 'stuck-code-file',
      userId: user.toHexString(),
      tenantId: 'tenant-a',
      token: 'del-1',
      updatedAt,
    }),
  ).toBeNull();
  expect(
    await methods.trashFile(
      { fileId: 'stuck-code-file', userId: user.toHexString(), tenantId: 'tenant-a' },
      new Date('2026-12-11T00:00:00.000Z'),
      new Date('2026-12-20T00:00:00.000Z'),
    ),
  ).toBe(false);

  const preview = await recoverStuckCodeUploads(mongoose.connection);
  expect(preview).toMatchObject({
    dryRun: true,
    tenantScope: 'all',
    matchedFiles: 1,
    totalClaims: 2,
    resolvedFiles: 0,
    releasedClaims: 0,
    skipped: 0,
    byClassification: { code: 1, unclassified: 0, search: 0 },
    tenants: [
      { tenantId: 'tenant-a', matchedFiles: 1, resolvedFiles: 0, releasedClaims: 0, skipped: 0 },
    ],
  });
  expect(preview.records).toHaveLength(1);
  expect(preview.records[0]).toMatchObject({
    file_id: 'stuck-code-file',
    user: user.toHexString(),
    tenantId: 'tenant-a',
    classification: 'code',
    claimCount: 2,
    hasCodeEnvRef: true,
    codeDestination: true,
    embedded: false,
    searchDestination: false,
  });
  expect(JSON.stringify(preview)).not.toContain('secret-report.csv');

  const applied = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
  });
  expect(applied).toMatchObject({
    dryRun: false,
    matchedFiles: 1,
    totalClaims: 2,
    resolvedFiles: 1,
    releasedClaims: 2,
    skipped: 0,
  });

  const stored = await files().findOne({ file_id: 'stuck-code-file' });
  expect(stored?.storageOperations).toEqual({ provisioning: [], futureFence: 'keep-me' });
  expect(stored?.updatedAt).toEqual(updatedAt);
  expect(stored?.metadata).toEqual({ codeEnvRef, codeDestination: true });

  // Re-running is idempotent.
  const rerun = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
  });
  expect(rerun).toMatchObject({ matchedFiles: 0, resolvedFiles: 0, releasedClaims: 0 });

  // Deletion and storage-clean checks are now unblocked.
  expect(
    await methods.acquireFileDeletion({
      file_id: 'stuck-code-file',
      userId: user.toHexString(),
      tenantId: 'tenant-a',
      token: 'del-2',
      updatedAt,
    }),
  ).toEqual({ resumed: false });
});

it('isolates named tenants and unscoped (--no-tenant) records strictly', async () => {
  await files().insertMany([
    baseFile({
      file_id: 'unscoped-absent',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-u1'] },
    }),
    baseFile({
      file_id: 'unscoped-null',
      tenantId: null,
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-u2'] },
    }),
    baseFile({
      file_id: 'tenant-a-file',
      tenantId: 'tenant-a',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-a'] },
    }),
    baseFile({
      file_id: 'tenant-b-file',
      tenantId: 'tenant-b',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-b'] },
    }),
  ]);

  const onlyA = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    tenantId: 'tenant-a',
  });
  expect(onlyA).toMatchObject({
    tenantScope: 'tenant-a',
    matchedFiles: 1,
    resolvedFiles: 1,
    releasedClaims: 1,
  });
  expect(await claimsOf('tenant-a-file')).toEqual([]);
  expect(await claimsOf('tenant-b-file')).toEqual(['tok-b']);
  expect(await claimsOf('unscoped-absent')).toEqual(['tok-u1']);

  const onlyUnscoped = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    tenantId: null,
  });
  expect(onlyUnscoped).toMatchObject({
    tenantScope: 'none',
    matchedFiles: 2,
    resolvedFiles: 2,
    releasedClaims: 2,
  });
  expect(await claimsOf('unscoped-absent')).toEqual([]);
  expect(await claimsOf('unscoped-null')).toEqual([]);
  expect(await claimsOf('tenant-b-file')).toEqual(['tok-b']);
});

it('classifies code, unclassified, and search files and excludes vectordb, unfinished snapshots, and active deletions', async () => {
  await files().insertMany([
    baseFile({
      file_id: 'code-only',
      metadata: { codeEnvRefs: { default: { file_id: 'r1' } } },
      storageOperations: { provisioning: ['tok-code'] },
    }),
    baseFile({
      file_id: 'first-turn-unclassified',
      metadata: { destinationChosen: false },
      storageOperations: { provisioning: ['tok-unclass'] },
    }),
    baseFile({
      file_id: 'search-and-code',
      embedded: true,
      metadata: { codeDestination: true, embeddedEntities: ['agent-1'] },
      storageOperations: { provisioning: ['tok-search'] },
    }),
    // Excluded records:
    baseFile({
      file_id: 'vectordb-source',
      source: FileSources.vectordb,
      filepath: 'vectordb',
      storageOperations: { provisioning: ['tok-vdb'] },
    }),
    {
      _id: new ObjectId(),
      user: new ObjectId(),
      file_id: 'unfinished-snapshot',
      context: FileContext.execute_code_snapshot,
      storageOperations: { provisioning: ['tok-snap'] },
    },
    baseFile({
      file_id: 'active-delete',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-del'], deleting: 'del-owner' },
    }),
    baseFile({
      file_id: 'pending-delete',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-pend'], deletionPending: true },
    }),
  ]);

  const bulkDefault = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
  });
  expect(bulkDefault).toMatchObject({
    matchedFiles: 3,
    resolvedFiles: 1,
    skipped: 2,
    skippedUnclassified: 1,
    skippedSearch: 1,
    byClassification: { code: 1, unclassified: 1, search: 1 },
  });
  expect(await claimsOf('code-only')).toEqual([]);
  expect(await claimsOf('first-turn-unclassified')).toEqual(['tok-unclass']);
  expect(await claimsOf('search-and-code')).toEqual(['tok-search']);

  // Opt-in for unclassified resolves first-turn deferred Code API uploads without touching search files.
  const withUnclassified = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    includeUnclassified: true,
  });
  expect(withUnclassified).toMatchObject({
    matchedFiles: 2,
    resolvedFiles: 1,
    skippedSearch: 1,
  });
  expect(await claimsOf('first-turn-unclassified')).toEqual([]);

  // Explicit single-file targeting resolves an inspected search-marked file.
  const targeted = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    fileId: 'search-and-code',
  });
  expect(targeted).toMatchObject({ matchedFiles: 1, resolvedFiles: 1, skipped: 0 });
  expect(await claimsOf('search-and-code')).toEqual([]);

  // Excluded records were never touched or deleted.
  expect(await claimsOf('vectordb-source')).toEqual(['tok-vdb']);
  expect(await claimsOf('unfinished-snapshot')).toEqual(['tok-snap']);
  expect(await claimsOf('active-delete')).toEqual(['tok-del']);
  expect(await claimsOf('pending-delete')).toEqual(['tok-pend']);
});

it('keeps claims that become unclassified even when search recovery is enabled', async () => {
  const file = baseFile({
    metadata: { codeDestination: true },
    storageOperations: { provisioning: ['claim'] },
  });
  await files().insertOne(file);
  const original = mongoose.mongo.Collection.prototype.updateOne;
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
    .mockImplementationOnce(async function (this: unknown, filter, update, options) {
      await files().updateOne(
        { file_id: file.file_id },
        { $unset: { 'metadata.codeDestination': '' } },
      );
      return original.call(this, filter, update, options);
    });
  try {
    const result = await recoverStuckCodeUploads(mongoose.connection, {
      dryRun: false,
      writersPaused: true,
      includeSearch: true,
    });
    expect(result).toMatchObject({ resolvedFiles: 0, skippedChanged: 1 });
    expect(await claimsOf(file.file_id)).toEqual(['claim']);
  } finally {
    spy.mockRestore();
  }
});

it('detects concurrent claim, nested-array, and eligibility changes via atomic CAS', async () => {
  await files().insertMany([
    baseFile({
      file_id: 'nested-race',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-1'] },
    }),
    baseFile({
      file_id: 'search-race',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-2'] },
    }),
  ]);

  const originalUpdateOne = mongoose.mongo.Collection.prototype.updateOne;
  let call = 0;
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
    .mockImplementation(async function (this: unknown, filter, update, options) {
      call++;
      if (call === 1) {
        // Mutate `[tok-1]` into `[[tok-1]]` before the conditional update runs.
        await originalUpdateOne.call(
          this,
          { file_id: 'nested-race' },
          { $set: { 'storageOperations.provisioning': [['tok-1']] } },
        );
      } else if (call === 2) {
        // Simulate a concurrent RAG writer setting `embedded: true` before apply lands.
        await originalUpdateOne.call(
          this,
          { file_id: 'search-race' },
          { $set: { embedded: true } },
        );
      }
      return originalUpdateOne.call(this, filter, update, options);
    });

  try {
    const result = await recoverStuckCodeUploads(mongoose.connection, {
      dryRun: false,
      writersPaused: true,
    });
    expect(result).toMatchObject({
      matchedFiles: 2,
      resolvedFiles: 0,
      skipped: 2,
      skippedChanged: 2,
    });
  } finally {
    spy.mockRestore();
  }

  expect(await claimsOf('nested-race')).toEqual([['tok-1']]);
  expect(await claimsOf('search-race')).toEqual(['tok-2']);
});

it('skips malformed container, owner, tenant, and _id documents without aborting valid ones', async () => {
  await files().insertMany([
    baseFile({
      file_id: 'valid-file',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-good'] },
    }),
    baseFile({
      file_id: 'nested-token',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: [['tok-nested']] },
    }),
    baseFile({
      file_id: 'blank-token',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['   '] },
    }),
    baseFile({
      file_id: '   ',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-blank-id'] },
    }),
    baseFile({
      file_id: 'bad-user',
      user: 'not-an-objectid',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-bad-user'] },
    }),
    baseFile({
      file_id: 'object-tenant',
      tenantId: { $ne: null },
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-obj-tenant'] },
    }),
    baseFile({
      _id: { bad: 'id' },
      file_id: 'object-id',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-obj-id'] },
    }),
  ]);

  const result = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
  });
  expect(result).toMatchObject({
    matchedFiles: 1,
    resolvedFiles: 1,
    skipped: 6,
    skippedMalformed: 6,
  });
  expect(await claimsOf('valid-file')).toEqual([]);
  expect(await claimsOf('nested-token')).toEqual([['tok-nested']]);
  expect(await claimsOf('object-tenant')).toEqual(['tok-obj-tenant']);
});

it('matches both ObjectId and 24-hex string owners when filtering by userId', async () => {
  const owner = new ObjectId();
  await files().insertMany([
    baseFile({
      user: owner,
      file_id: 'owner-objectid',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-1'] },
    }),
    baseFile({
      user: owner.toHexString(),
      file_id: 'owner-string',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-2'] },
    }),
    baseFile({
      user: new ObjectId(),
      file_id: 'other-owner',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-3'] },
    }),
  ]);

  const result = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    userId: owner.toHexString(),
  });
  expect(result).toMatchObject({ matchedFiles: 2, resolvedFiles: 2, releasedClaims: 2 });
  expect(await claimsOf('other-owner')).toEqual(['tok-3']);
});

it('caps listed records and tenant summaries while resolving all matching rows and preserves partial progress on error', async () => {
  await files().insertMany([
    baseFile({
      file_id: 'f-1',
      tenantId: 't-1',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-1'] },
    }),
    baseFile({
      file_id: 'f-2',
      tenantId: 't-2',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-2'] },
    }),
    baseFile({
      file_id: 'f-3',
      tenantId: 't-3',
      metadata: { codeDestination: true },
      storageOperations: { provisioning: ['tok-3'] },
    }),
  ]);

  const bounded = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: true,
    recordLimit: 1,
    tenantSummaryLimit: 2,
  });
  expect(bounded).toMatchObject({
    matchedFiles: 3,
    recordsTruncated: true,
    tenantsTruncated: true,
  });
  expect(bounded.records).toHaveLength(1);
  expect(bounded.tenants).toHaveLength(2);

  // Verify maxTimeMS and wtimeoutMS are forwarded, fail on second update, and verify partialResult.
  const originalUpdateOne = mongoose.mongo.Collection.prototype.updateOne;
  const seenOptions: unknown[] = [];
  let calls = 0;
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
    .mockImplementation(async function (this: unknown, filter, update, options) {
      calls++;
      seenOptions.push(options);
      if (calls === 2) {
        throw new Error('transient primary stepdown');
      }
      return originalUpdateOne.call(this, filter, update, options);
    });

  try {
    let caught: unknown;
    try {
      await recoverStuckCodeUploads(mongoose.connection, {
        dryRun: false,
        writersPaused: true,
        maxTimeMS: 12_345,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodeUploadRecoveryError);
    expect((caught as CodeUploadRecoveryError).partialResult).toMatchObject({
      resolvedFiles: 1,
      releasedClaims: 1,
    });
    expect(seenOptions[0]).toMatchObject({
      maxTimeMS: 12_345,
      writeConcern: { w: 'majority', wtimeoutMS: 12_345 },
    });
  } finally {
    spy.mockRestore();
  }
});

it('treats a claim described as a search upload as search, not as unclassified', async () => {
  const file = baseFile({
    storageOperations: {
      provisioning: ['tok'],
      searchUploads: [{ token: 'tok', namespace: 'agent-1', startedAt: new Date() }],
    },
  });
  await files().insertOne(file);
  const result = await recoverStuckCodeUploads(mongoose.connection, {
    dryRun: false,
    writersPaused: true,
    includeUnclassified: true,
  });
  expect(result).toMatchObject({ resolvedFiles: 0, skippedSearch: 1 });
  expect(await claimsOf(file.file_id)).toEqual(['tok']);
});

it('lists and releases every locked file of one account, whatever locked it', async () => {
  const user = new ObjectId();
  const provisioning = ['tok'];
  const search = {
    provisioning,
    searchUploads: [{ token: 'tok', namespace: 'agent-1', startedAt: new Date() }],
  };
  const own = [
    baseFile({ user, storageOperations: { provisioning } }),
    baseFile({ user, storageOperations: { provisioning }, metadata: { codeDestination: true } }),
    baseFile({ user, storageOperations: search }),
  ];
  const other = baseFile({ storageOperations: { provisioning } });
  await files().insertMany([...own, other, baseFile({ user })]);
  const ids = own.map((file) => file.file_id).sort();

  const listed = await recoverStuckCodeUploads(mongoose.connection, { userId: user.toHexString() });
  expect(listed.records.map((record) => record.file_id).sort()).toEqual(ids);
  expect(await claimsOf(ids[0])).toEqual(provisioning);

  const released = await recoverStuckCodeUploads(mongoose.connection, {
    userId: user.toHexString(),
    dryRun: false,
    writersPaused: true,
    includeUnclassified: true,
    includeSearch: true,
  });
  expect(released).toMatchObject({ matchedFiles: 3, resolvedFiles: 3, skipped: 0 });
  for (const id of ids) expect(await claimsOf(id)).toEqual([]);
  const stored = await files().findOne({ file_id: own[2].file_id });
  expect(stored?.storageOperations.searchUploads).toEqual([]);
  expect(await claimsOf(other.file_id)).toEqual(provisioning);
});
