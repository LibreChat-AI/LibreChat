import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMessageMethods } from './message';
import { createModels } from '~/models';

jest.setTimeout(60000);
const user = new mongoose.Types.ObjectId().toString();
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

const add = async (fields: object = {}) => {
  const file_id = randomUUID();
  await mongoose.models.File.create({
    file_id,
    user,
    filename: 'notes.txt',
    filepath: '/uploads/notes.txt',
    storageKey: 'uploads/notes.txt',
    source: 'local',
    object: 'file',
    type: 'text/plain',
    text: 'What the file says',
    bytes: 18,
    ...fields,
  });
  return file_id;
};

const save = async (ids: string[], isCreatedByUser = true) => {
  const messageId = randomUUID();
  const message = { messageId, conversationId: randomUUID(), isCreatedByUser, text: 'Read it' };
  const { saveMessage } = createMessageMethods(mongoose);
  const namedFiles = ids.map((file_id, part) => ({ file_id, part }));
  await saveMessage({ userId: user }, message, { namedFiles });
  return mongoose.models.Message.findOne({ messageId }).lean<{ files?: object[] }>();
};

describe('a question that names stored files', () => {
  it('keeps what shows them and their places, in their order, without address or text', async () => {
    const [first, second] = [await add(), await add({ filename: 'more.txt' })];
    const shown = { type: 'text/plain', bytes: 18 };
    expect((await save([second, first, second]))?.files).toEqual([
      { file_id: second, filename: 'more.txt', ...shown, parts: [0, 2] },
      { file_id: first, filename: 'notes.txt', ...shown, parts: [1] },
    ]);
  });

  it.each([
    ['of someone else', { user: new mongoose.Types.ObjectId() }],
    ['in the trash', { trashedAt: new Date() }],
  ])('leaves out a file %s', async (_, fields) => {
    expect((await save([await add(fields), randomUUID()]))?.files).toBeUndefined();
  });

  it('gives an answer none', async () => {
    expect((await save([await add()], false))?.files).toBeUndefined();
  });
});
