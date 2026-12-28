import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { findUsedFileIds } from './usedFiles';
import { createModels } from '~/models';

describe('findUsedFileIds', () => {
  let server: MongoMemoryServer;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    createModels(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  /** One record per place a file can be referenced from, each holding a file named after it. */
  const holders: Array<[id: string, model: string, record: (id: string) => object]> = [
    ['agent', 'Agent', (id) => ({ tool_resources: { context: { file_ids: [id] } } })],
    [
      'agent-version',
      'Agent',
      (id) => ({ versions: [{ tool_resources: { file_search: { file_ids: [id] } } }] }),
    ],
    ['message', 'Message', (id) => ({ files: [{ file_id: id }] })],
    ['message-part', 'Message', (id) => ({ content: [{ image_file: { file_id: id } }] })],
    [
      'citation',
      'Message',
      (id) => ({ attachments: [{ file_search: { sources: [{ fileId: id }] } }] }),
    ],
    ['conversation', 'Conversation', (id) => ({ files: [id] })],
    ['tool-call', 'ToolCall', (id) => ({ attachments: [{ file_id: id }] })],
    ['queued-turn', 'AgentQueuedTurn', (id) => ({ files: [{ file_id: id }] })],
    ['preset', 'Preset', (id) => ({ file_ids: [id] })],
    ['project', 'ChatProject', (id) => ({ file_ids: [id] })],
    ['schedule', 'Schedule', (id) => ({ file_ids: [id] })],
    ['skill', 'SkillFile', (id) => ({ file_id: id })],
    ['shared-link', 'SharedLink', (id) => ({ fileSnapshots: [{ file_id: id }] })],
  ];

  it('finds a file wherever it is referenced and only there', async () => {
    for (const [id, model, record] of holders) {
      /** Distinct values for whichever of these the collection keeps unique. */
      const keys = { id, messageId: id, conversationId: id, shareId: id };
      await mongoose.models[model].collection.insertOne({ ...keys, ...record(id) });
    }
    const referenced = holders.map(([id]) => id);

    const used = await findUsedFileIds(mongoose, [...referenced, 'unreferenced'], null);

    expect(used.sort()).toEqual(referenced.sort());
  });
});
