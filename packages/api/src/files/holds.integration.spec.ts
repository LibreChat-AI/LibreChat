import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { createFileProvisionRecovery, withFileDeletion } from './operations';
import { sweepExpiredFiles } from './sweep';

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let models: ReturnType<typeof createModels>;
const user = new mongoose.Types.ObjectId().toString();
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await Promise.all([models.File.deleteMany({}), models.Message.deleteMany({})]);
});

async function expiredUpload() {
  const file_id = randomUUID();
  await models.File.create({
    user,
    file_id,
    context: 'message_attachment',
    filename: 'upload',
    filepath: `${file_id}.txt`,
    type: 'text/plain',
    bytes: 1,
    expiredAt: new Date(Date.now() - 1000),
  });
  return file_id;
}

/** A permanent chat saves a message that references the upload. */
const attach = (file_id: string) =>
  methods.saveMessage(
    { userId: user, isTemporary: false },
    {
      conversationId: randomUUID(),
      messageId: randomUUID(),
      text: 'reuses an old upload',
      isCreatedByUser: true,
      files: [{ file_id }],
    },
  );

type Deps = Parameters<typeof sweepExpiredFiles>[1];
type Row = { file_id: string; updatedAt?: Date; expiredAt?: Date | null };

/** Deletes through the same claim the application uses, so the fence is the real one. */
function deletes() {
  const storage = { ...methods, recovery: createFileProvisionRecovery() };
  return jest.fn(async ({ files }: { files: Row[] }) => {
    const [file] = files;
    try {
      await withFileDeletion({
        file: { ...file, user, tenantId: undefined },
        userId: user,
        storage,
        operation: async (primaryDeleted) => {
          await models.File.deleteOne({ file_id: file.file_id });
          primaryDeleted(true);
        },
      });
      return { deletedFileIds: [file.file_id], failedFileIds: [] };
    } catch {
      return { deletedFileIds: [], failedFileIds: [file.file_id] };
    }
  });
}

const sweep = (
  getExpiredFiles: Deps['getExpiredFiles'],
  processDeleteRequest: Deps['processDeleteRequest'],
) =>
  sweepExpiredFiles(
    { limit: 10 },
    {
      getExpiredFiles,
      processDeleteRequest,
      incrementFileDeletionAttempts: methods.incrementFileDeletionAttempts,
      deferExpiredFile: methods.deferExpiredFile,
      logger,
    },
  );

it('keeps an upload that a message references while the sweep is deleting it @scenario:sweep-keeps-an-upload-a-message-attaches-meanwhile', async () => {
  const file_id = await expiredUpload();
  const processDeleteRequest = deletes();
  /** The sweep has read the expired file when the message lands, before its claim. */
  const getExpiredFiles = async (limit: number) => {
    const rows = await methods.getExpiredFiles(limit);
    await attach(file_id);
    return rows;
  };

  expect(await sweep(getExpiredFiles, processDeleteRequest)).toEqual({
    scanned: 1,
    deleted: 0,
    failed: 1,
  });

  const kept = await models.File.findOne({ file_id }).select('+retentionHold').lean();
  expect(kept).not.toBeNull();
  expect(kept?.expiredAt ?? null).toBeNull();
  expect(kept?.retentionHold).toBeInstanceOf(Date);
  expect(await models.Message.countDocuments({ 'files.file_id': file_id })).toBe(1);
});

it('does not select an upload that a message referenced after it expired @scenario:sweep-skips-an-upload-a-message-attached-after-expiry', async () => {
  const file_id = await expiredUpload();
  await attach(file_id);
  const processDeleteRequest = deletes();

  expect(await sweep((limit) => methods.getExpiredFiles(limit), processDeleteRequest)).toEqual({
    scanned: 0,
    deleted: 0,
    failed: 0,
  });

  expect(processDeleteRequest).not.toHaveBeenCalled();
  expect(await models.File.countDocuments({ file_id })).toBe(1);
});
