import mongoose from 'mongoose';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { createRecordExists, withStoredUploadCleanup } from './orphan';
import { createOwnedFileWriter, FileOwnerDeletedError } from './owner';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  createModels(mongoose);
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function upload(state: 'active' | 'deleting' | 'gone') {
  const user = new mongoose.Types.ObjectId();
  if (state !== 'gone') {
    await mongoose.models.User.collection.insertOne({
      _id: user,
      email: `${user}@example.com`,
      ...(state === 'deleting' && { agentTriggerDeletionStartedAt: new Date() }),
    });
  }
  const file = {
    user: user.toString(),
    file_id: `file-${user}`,
    filename: 'report.csv',
    filepath: '/uploads/report.csv',
    source: FileSources.local,
    type: 'text/csv',
    bytes: 8,
  };
  const createFile = createOwnedFileWriter({
    createFile: (data: typeof file, permanent: boolean) =>
      methods.createFile(data as never, permanent),
    isOwnerActive: methods.isAgentTriggerPrincipalActive,
    removeRecord: methods.deleteFile,
  });
  const deleteBytes = jest.fn(async () => undefined);
  const result = await withStoredUploadCleanup(
    {
      stored: file,
      req: { user: { id: file.user } },
      recordExists: createRecordExists(methods.findFileById),
      resolveDeleteFile: () => deleteBytes,
      logger: { error: jest.fn() },
    },
    () => createFile(file, true),
  ).catch((error: unknown) => error);
  return { result, deleteBytes, records: await methods.findFileById(file.file_id) };
}

it('records the file of an active account', async () => {
  const { result, deleteBytes, records } = await upload('active');
  expect(result).toMatchObject({ filename: 'report.csv' });
  expect(records).not.toBeNull();
  expect(deleteBytes).not.toHaveBeenCalled();
});

it.each(['deleting', 'gone'] as const)(
  'leaves neither record nor bytes when the account is %s by the time the upload ends',
  async (state) => {
    const { result, deleteBytes, records } = await upload(state);
    expect(result).toBeInstanceOf(FileOwnerDeletedError);
    expect(records).toBeNull();
    expect(deleteBytes).toHaveBeenCalledTimes(1);
  },
);

it('leaves the record to callers whose own rollback needs it', async () => {
  const createFile = jest.fn(async (_file: { file_id: string; user: string }) => 'created');
  const write = createOwnedFileWriter({ createFile, isOwnerActive: async () => false });
  await expect(write({ file_id: 'a', user: 'b' })).rejects.toMatchObject({
    code: 'ACCOUNT_DELETION_IN_PROGRESS',
  });
  expect(createFile).toHaveBeenCalledTimes(1);
});
