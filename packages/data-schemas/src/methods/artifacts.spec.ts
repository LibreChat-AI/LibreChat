import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileContext, FileSources } from 'librechat-data-provider';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { readResponseArtifactCatalog } from './artifacts';
import { createModels } from '~/models';

let mongo: MongoMemoryServer;
const userId = new mongoose.Types.ObjectId().toString();
const tenantId = 'tenant-a';
const conversationId = 'conversation-a';
const runId = 'response-a';
const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);

const scope = { userId, tenantId, conversationId, runId };

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await runAsSystem(() =>
    Promise.all([mongoose.models.File.deleteMany({}), mongoose.models.Message.deleteMany({})]),
  );
});

describe('readResponseArtifactCatalog', () => {
  it('reads run and code-output artifacts without aggregation and preserves projected shape', async () => {
    const Message = mongoose.model('Message');
    const File = mongoose.model('File');
    await tenantStorage.run({ tenantId }, async () => {
      await Message.create({
        user: userId,
        tenantId,
        conversationId,
        messageId: runId,
        isCreatedByUser: false,
        attachments: [
          null,
          'malformed',
          { file_id: 'code-1', metadata: { codeOutput: { messageId: runId, sha256: shaA } } },
          { file_id: 'code-1', metadata: { codeOutput: { messageId: runId, sha256: shaA } } },
          { file_id: 'wrong-sha', metadata: { codeOutput: { messageId: runId, sha256: shaA } } },
          { file_id: 'bad-sha', metadata: { codeOutput: { messageId: runId, sha256: 'not-hex' } } },
        ],
      });
      await File.create([
        {
          file_id: 'run-1',
          user: userId,
          tenantId,
          conversationId,
          filename: 'run.txt',
          filepath: '/uploads/run.txt',
          bytes: 3,
          type: 'text/plain',
          source: FileSources.local,
          context: FileContext.run_artifact,
          metadata: {
            runFile: {
              runId,
              executionId: 'exec-1',
              agentId: 'agent-1',
              sourceFileId: 'src-1',
              publishedAt: '2026-12-18T00:00:00.000Z',
              inputFileIds: [],
            },
          },
          text: 'private text',
          createdAt: new Date('2026-12-18T00:00:01.000Z'),
        },
        {
          file_id: 'code-1',
          user: userId,
          tenantId,
          conversationId,
          filename: 'code.py',
          filepath: '/uploads/code.py',
          bytes: 6,
          type: 'text/plain',
          source: FileSources.local,
          context: FileContext.execute_code,
          metadata: { codeOutput: { messageId: runId, sha256: shaA } },
          text: 'private code',
          createdAt: new Date('2026-12-18T00:00:02.000Z'),
        },
        {
          file_id: 'wrong-sha',
          user: userId,
          tenantId,
          conversationId,
          filename: 'stale.py',
          filepath: '/uploads/stale.py',
          bytes: 6,
          type: 'text/plain',
          source: FileSources.local,
          context: FileContext.execute_code,
          metadata: { codeOutput: { messageId: runId, sha256: shaB } },
          createdAt: new Date('2026-12-18T00:00:03.000Z'),
        },
      ]);
    });

    const messageAggregate = jest.spyOn(Message, 'aggregate');
    const fileAggregate = jest.spyOn(File, 'aggregate');
    try {
      const listed = await tenantStorage.run({ tenantId }, () =>
        readResponseArtifactCatalog(mongoose, scope, { kind: 'list', limit: 10 }),
      );
      expect(listed).toEqual([
        {
          file_id: 'run-1',
          user: userId,
          tenantId,
          conversationId,
          filename: 'run.txt',
          filepath: '/uploads/run.txt',
          bytes: 3,
          type: 'text/plain',
          source: FileSources.local,
        },
        {
          file_id: 'code-1',
          user: userId,
          tenantId,
          conversationId,
          filename: 'code.py',
          filepath: '/uploads/code.py',
          bytes: 6,
          type: 'text/plain',
          source: FileSources.local,
          sha256: shaA,
        },
      ]);
      expect(listed![0]).not.toHaveProperty('sha256');
      expect(listed![0]).not.toHaveProperty('metadata');
      expect(listed![0]).not.toHaveProperty('_id');
      expect(listed![0]).not.toHaveProperty('text');

      const single = await tenantStorage.run({ tenantId }, () =>
        readResponseArtifactCatalog(mongoose, scope, { kind: 'file', fileId: 'code-1' }),
      );
      expect(single).toEqual([listed![1]]);
      expect(messageAggregate).not.toHaveBeenCalled();
      expect(fileAggregate).not.toHaveBeenCalled();
    } finally {
      messageAggregate.mockRestore();
      fileAggregate.mockRestore();
    }
  });

  it('handles non-array attachments and non-ObjectId message users without throwing', async () => {
    await runAsSystem(async () => {
      await mongoose.models.Message.collection.insertOne({
        user: userId,
        tenantId,
        conversationId,
        messageId: runId,
        isCreatedByUser: false,
        attachments: 'not-an-array',
      });
      await mongoose.models.File.create({
        file_id: 'run-non-array',
        user: userId,
        tenantId,
        conversationId,
        filename: 'run.txt',
        filepath: '/uploads/run.txt',
        bytes: 3,
        type: 'text/plain',
        source: FileSources.local,
        context: FileContext.run_artifact,
        metadata: {
          runFile: {
            runId,
            executionId: 'exec-1',
            agentId: 'agent-1',
            sourceFileId: 'src-1',
            publishedAt: '2026-12-18T00:00:00.000Z',
            inputFileIds: [],
          },
        },
      });
    });

    const listed = await tenantStorage.run({ tenantId }, () =>
      readResponseArtifactCatalog(mongoose, scope, { kind: 'list', limit: 5 }),
    );
    expect(listed?.map((file) => file.file_id)).toEqual(['run-non-array']);

    const nonObjectIdUser = 'external-user-id';
    await runAsSystem(() =>
      mongoose.models.Message.collection.insertOne({
        user: nonObjectIdUser,
        tenantId,
        conversationId,
        messageId: runId,
        isCreatedByUser: false,
        attachments: [],
      }),
    );

    const files = await tenantStorage.run({ tenantId }, () =>
      readResponseArtifactCatalog(
        mongoose,
        { ...scope, userId: nonObjectIdUser },
        { kind: 'list', limit: 5 },
      ),
    );
    expect(files).toEqual([]);
  });
});
