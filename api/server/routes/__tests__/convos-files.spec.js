const express = require('express');
const os = require('os');
const mongoose = require('mongoose');
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { MAX_FORM_FIELDS } = require('@librechat/api');
const { FileContext, FileSources } = require('librechat-data-provider');

jest.mock('~/server/services/Integrations', () => ({ service: null }));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
  getEndpointsConfig: jest.fn(),
}));
jest.mock('~/server/controllers/ModelController', () => ({ getEndpointModelsConfig: jest.fn() }));
jest.mock('~/server/middleware/requireJwtAuth', () => (_req, _res, next) => next());
jest.mock('~/server/middleware', () => {
  const pass = (_req, _res, next) => next();
  return {
    createImportLimiters: () => ({ importIpLimiter: pass, importUserLimiter: pass }),
    createForkLimiters: () => ({ forkIpLimiter: pass, forkUserLimiter: pass }),
    validateConvoAccess: pass,
    configMiddleware: pass,
    messageIpLimiter: pass,
    messageUserLimiter: pass,
    moderateText: pass,
  };
});
jest.mock('../imports', () => {
  const handler = (_req, res) => res.end();
  return { status: handler, upload: handler, inspect: handler, update: handler };
});
/** The run registry is not under test: nothing is generating in these chats. */
jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () =>
  require('../__test-utils__/convos-route-mocks').subagentThreadStore(),
);
jest.mock('~/server/services/Endpoints/agents/titles', () => ({
  titleTasks: { cancel: async () => {} },
  titleStreamHandler: (_req, res) => res.end(),
}));
jest.mock('~/server/services/Endpoints/agents/backgroundCompletion', () => ({
  pendingBackgroundToolCompletions: { list: async () => [] },
}));

describe('DELETE chats and their files', () => {
  let db;
  let app;
  let mongoServer;
  const owner = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    db = require('~/models');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: owner.toString(), role: 'USER' };
      req.config = { paths: { uploads: os.tmpdir() } };
      next();
    });
    app.use('/api/convos', require('../convos'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('imports a chat and refuses an import form with too many fields', async () => {
    const chat = {
      conversationId: uuidv4(),
      title: 'Imported',
      endpoint: 'openAI',
      messages: [{ messageId: uuidv4(), text: 'Hello', sender: 'User', isCreatedByUser: true }],
      recursive: false,
    };
    const send = (count) =>
      Array.from({ length: count })
        .reduce(
          (form, _, index) => form.field(`field${index}`, 'value'),
          request(app).post('/api/convos/import'),
        )
        .attach('file', Buffer.from(JSON.stringify(chat)), 'chat.json');

    await send(0).expect(201);
    expect(await mongoose.models.Conversation.countDocuments({ title: 'Imported' })).toBe(1);

    const refused = await send(MAX_FORM_FIELDS + 1).expect(400);
    expect(refused.body.error).toBe('invalid_request');
    expect(await mongoose.models.Conversation.countDocuments({ title: 'Imported' })).toBe(1);
    await mongoose.models.Conversation.deleteMany({});
    await mongoose.models.Message.deleteMany({});
  });

  const createFile = async (fields = {}) => {
    const file_id = uuidv4();
    await db.createFile(
      {
        file_id,
        user: owner,
        context: FileContext.message_attachment,
        filename: 'notes.txt',
        filepath: `/uploads/${file_id}__notes.txt`,
        source: FileSources.local,
        type: 'text/plain',
        bytes: 5,
        ...fields,
      },
      true,
    );
    return file_id;
  };

  const createChat = async (message, conversationId = uuidv4()) => {
    const user = owner.toString();
    await mongoose.models.Conversation.create({
      conversationId,
      user,
      endpoint: 'openAI',
    });
    await mongoose.models.Message.create({
      messageId: uuidv4(),
      conversationId,
      user,
      ...message,
    });
    return conversationId;
  };

  const deleteChat = async (conversationId, options) => {
    await request(app)
      .delete('/api/convos')
      .send({ arg: { conversationId, ...options } })
      .expect(201);
    expect(await mongoose.models.Conversation.exists({ conversationId })).toBeNull();
  };

  const trashed = async () => {
    const { files } = await db.listTrashedFiles({ userId: owner.toString() });
    return files.map((file) => file.file_id);
  };

  it('keeps the files when the request does not ask to move them', async () => {
    const file_id = await createFile();
    const conversationId = await createChat({ files: [{ file_id }] });

    await deleteChat(conversationId);

    expect(await trashed()).not.toContain(file_id);
  });

  it('moves uploaded and generated files only this chat used, from where they restore', async () => {
    const upload = await createFile();
    const conversationId = uuidv4();
    const image = await createFile({ context: FileContext.image_generation, conversationId });
    await createChat({ files: [{ file_id: upload }] }, conversationId);
    await mongoose.models.SharedLink.create({
      conversationId,
      user: owner.toString(),
      shareId: uuidv4(),
      fileSnapshots: [{ file_id: upload }],
    });

    await deleteChat(conversationId, { trashFiles: true });

    expect(await trashed()).toEqual(expect.arrayContaining([upload, image]));
    const target = { userId: owner.toString(), fileId: upload };
    expect(await db.restoreFile(target, new Date())).toBe(true);
    expect(await trashed()).not.toContain(upload);
  });

  it('moves the pictures an agent looked at, which only its answer names', async () => {
    const viewed = await createFile({ context: FileContext.viewed_image });
    const conversationId = await createChat({ attachments: [{ file_id: viewed, viewed: true }] });

    await deleteChat(conversationId, { trashFiles: true });

    expect(await trashed()).toContain(viewed);
  });

  it('keeps a file another chat still uses and a file someone else owns', async () => {
    const shared = await createFile();
    const theirs = await createFile({ user: other });
    await createChat({ content: [{ type: 'image_file', image_file: { file_id: shared } }] });
    const conversationId = await createChat({
      files: [{ file_id: shared }, { file_id: theirs }],
    });

    await deleteChat(conversationId, { trashFiles: true });

    const trash = await mongoose.models.File.find({
      file_id: { $in: [shared, theirs] },
      trashedAt: { $ne: null },
    });
    expect(trash).toEqual([]);
  });

  it('deletes the chat and keeps its files when the reference lookup fails', async () => {
    const file_id = await createFile();
    const conversationId = await createChat({ files: [{ file_id }] });
    const lookup = jest.spyOn(db, 'getUsedFileIds').mockRejectedValueOnce(new Error('down'));

    await deleteChat(conversationId, { trashFiles: true });

    expect(lookup).toHaveBeenCalled();
    expect(await trashed()).not.toContain(file_id);
    lookup.mockRestore();
  });

  it('answers while a slow lookup still runs, and moves the files after it', async () => {
    const file_id = await createFile();
    const conversationId = await createChat({ files: [{ file_id }] });
    let finish;
    const slow = new Promise((resolve) => (finish = resolve));
    const lookup = jest.spyOn(db, 'getUsedFileIds').mockReturnValueOnce(slow);

    const response = await request(app)
      .delete('/api/convos')
      .send({ arg: { conversationId, trashFiles: true } })
      .expect(201);

    expect(response.body.filesPending).toBe(true);
    expect(await trashed()).not.toContain(file_id);
    finish([]);
    /** Moves run one after the other, so this one waits for the slow one to end. */
    await deleteChat(await createChat({ files: [{ file_id: await createFile() }] }), {
      trashFiles: true,
    });
    expect(await trashed()).toContain(file_id);
    lookup.mockRestore();
  });

  it('moves the files of every chat when all chats are deleted, except the ones in use', async () => {
    const files = await Promise.all([
      createFile(),
      createFile(),
      createFile(),
      createFile(),
      createFile(),
    ]);
    const [first, second, queued, left, scheduled] = files;
    const library = await createFile();
    await createChat({ files: [{ file_id: first }, { file_id: scheduled }] });
    const chat = await createChat({ attachments: [{ file_id: second }] });
    /** Sent while a reply was running, so only the queue knows this file. */
    await mongoose.models.AgentQueuedTurn.collection.insertOne({
      user: owner,
      conversationId: chat,
      files: [{ file_id: queued }],
    });
    /** An earlier attempt that failed halfway removed this chat but not its messages. */
    const gone = await createChat({ files: [{ file_id: left }] });
    await mongoose.models.Conversation.deleteOne({ conversationId: gone });
    await mongoose.models.Schedule.collection.insertOne({ file_ids: [scheduled] });

    await request(app)
      .delete('/api/convos/all')
      .send({ arg: { trashFiles: true } })
      .expect(201);

    const moved = await trashed();
    expect(moved).toEqual(expect.arrayContaining([first, second, queued, left]));
    expect(moved).not.toContain(scheduled);
    expect(moved).not.toContain(library);
  });
});
