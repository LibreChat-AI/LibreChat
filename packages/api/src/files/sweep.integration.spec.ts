import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { sweepExpiredFiles } from './sweep';

const DAY = 24 * 60 * 60 * 1000;

let server: InstanceType<typeof MongoMemoryServer>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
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
