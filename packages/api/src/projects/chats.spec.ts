import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { FileSources, ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { ProjectChatHandlerDeps, ProjectChatHandlers } from './chats';
import { createProjectChatHandlers } from './chats';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const id = () => new Types.ObjectId().toString();
const olga = id();
const ben = id();
const ana = id();
const cem = id();
const SECRET = 'internal-only-phrase';
/** Contains `~`, which cannot appear in generated nanoid, ObjectId, UUID, or ISO date strings. */
const CONVO = 'private~convo~1';
const FIRST = 'private~msg~1';
const SECOND = 'private~msg~2';
const names = { [olga]: 'Olga', [ben]: 'Ben', [ana]: 'Ana', [cem]: 'Cem' };

let server: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;
let projectId: string;
let config: AppConfig | undefined;
const continueChat = jest.fn();
const serveFile = jest.fn();

const model = (name: string) => mongoose.models[name];
const rows = () => model('SharedLink').countDocuments();

/** The routes of `api/server/routes/projects.js`, signed in as the person in the header. */
function app(overrides: Partial<ProjectChatHandlerDeps> = {}) {
  const handlers = createProjectChatHandlers({
    ...db,
    getFiles: (filter: object) => db.getFiles(filter, null, {}),
    continueChat,
    serveFile,
    getAppConfig: async () => undefined,
    ...overrides,
  });
  const server = express();
  server.use(express.json());
  const as =
    (handler: ProjectChatHandlers[keyof ProjectChatHandlers]): RequestHandler =>
    async (req, res) => {
      const user = { id: String(req.headers.user), role: 'USER' };
      await handler(Object.assign(req, { user, config }), res);
    };
  server.get('/conversations/:conversationId/share', as(handlers.getStatus));
  server.get('/:projectId/chats', as(handlers.listChats));
  server.put('/:projectId/chats', as(handlers.shareChat));
  server.get('/:projectId/chats/:chatId', as(handlers.openChat));
  server.delete('/:projectId/chats/:chatId', as(handlers.stopChat));
  server.post('/:projectId/chats/:chatId/continue', as(handlers.continueChat));
  server.get('/:projectId/chats/:chatId/files/:fileId/preview', as(handlers.previewFile));
  server.get('/:projectId/chats/:chatId/files/:fileId/download', as(handlers.downloadFile));
  server.get('/:projectId/chats/:chatId/files/:fileId', as(handlers.openFile));
  return server;
}

const get = (user: string, path: string, on = app()) => request(on).get(path).set('user', user);
const chatPath = (chatId: string) => `/${projectId}/chats/${chatId}`;

async function share(body: object = {}, user = ben): Promise<string> {
  const response = await request(app())
    .put(`/${projectId}/chats`)
    .set('user', user)
    .send({ conversationId: CONVO, ...body });
  expect(response.status).toBe(200);
  return response.body.chatId;
}

const letIn = (user: string) =>
  model('AclEntry').create({
    principalType: PrincipalType.USER,
    principalId: new Types.ObjectId(user),
    principalModel: 'User',
    resourceType: ResourceType.PROJECT,
    resourceId: new Types.ObjectId(projectId),
    permBits: PermissionBits.VIEW,
    grantedBy: new Types.ObjectId(olga),
  });
const letOut = (user: string) =>
  model('AclEntry').deleteMany({ principalId: new Types.ObjectId(user) });

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  config = undefined;
  serveFile.mockImplementation(async (_req, res, file, options) => {
    res.status(200).json({ file: file.file_id, ...options });
  });
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
  await model('User').create(
    Object.entries(names).map(([_id, name]) => ({
      _id,
      name,
      email: `${name}@example.com`,
      provider: 'local',
    })),
  );
  const project = await model('ChatProject').create({ user: olga, name: 'Launch' });
  projectId = String(project._id);
  await Promise.all([letIn(ben), letIn(ana)]);
  await model('Conversation').create({
    conversationId: CONVO,
    user: ben,
    title: 'Plan',
    endpoint: 'openAI',
    chatProjectId: projectId,
  });
  await model('File').create({
    user: ben,
    file_id: 'f-1',
    conversationId: CONVO,
    context: 'message_attachment',
    filename: 'notes.txt',
    filepath: '/private/notes.txt',
    source: FileSources.text,
    text: 'the notes',
    type: 'text/plain',
    bytes: 9,
  });
  await model('Message').create([
    {
      messageId: FIRST,
      conversationId: CONVO,
      user: ben,
      text: 'hello team',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      files: [{ file_id: 'f-1', filepath: '/private/notes.txt', filename: 'notes.txt' }],
    },
    {
      messageId: SECOND,
      conversationId: CONVO,
      user: ben,
      text: 'hello Ben',
      isCreatedByUser: false,
      sender: 'Assistant',
      parentMessageId: FIRST,
      createdAt: new Date('2026-01-01T00:01:00Z'),
    },
  ]);
});

it('lets a member read what another member shares, and nobody else', async () => {
  const before = await model('AclEntry').countDocuments();
  const chatId = await share();
  expect(await model('AclEntry').countDocuments()).toBe(before);

  const list = await get(ana, `/${projectId}/chats`);
  expect(list.body).toEqual({
    nextCursor: null,
    chats: [expect.objectContaining({ chatId, title: 'Plan', author: 'Ben', mine: false })],
  });
  const opened = await get(ana, chatPath(chatId));
  expect(opened.status).toBe(200);
  expect(opened.headers['cache-control']).toBe('private, no-store');
  expect(opened.body).toMatchObject({ title: 'Plan', author: 'Ben', mine: false });
  expect(opened.body.messages.map(({ text }: { text: string }) => text)).toEqual([
    'hello team',
    'hello Ben',
  ]);
  const sent = JSON.stringify([list.body, opened.body]);
  const row = await model('SharedLink').findById(chatId).lean<{ shareId: string }>();
  for (const hidden of [ben, CONVO, FIRST, '/private/', row?.shareId]) {
    expect(sent).not.toContain(hidden);
  }

  for (const path of [
    `/${projectId}/chats`,
    chatPath(chatId),
    `${chatPath(chatId)}/files/f-1`,
    `${chatPath(chatId)}/files/f-1/download`,
    `${chatPath(chatId)}/files/f-1/preview`,
  ]) {
    expect((await get(cem, path)).status).toBe(404);
  }
  expect(serveFile).not.toHaveBeenCalled();
});

it('answers alike for a chat that is hidden, gone or never was', async () => {
  const chatId = await share();
  const answers = await Promise.all([
    get(cem, chatPath(chatId)),
    get(ana, chatPath(id())),
    get(ana, chatPath('not-an-id')),
    get(ana, `/not-an-id/chats/${chatId}`),
  ]);
  for (const { status, body } of answers) {
    expect({ status, body }).toEqual({ status: 404, body: { error: 'Shared chat not found' } });
  }
});

describe('sharing', () => {
  const put = (user: string, body: object, on = app()) =>
    request(on).put(`/${projectId}/chats`).set('user', user).send(body);

  it.each([
    ['somebody without the project', cem, { conversationId: CONVO }, 404],
    ['a chat of somebody else', ana, { conversationId: CONVO }, 404],
    ['no chat', ben, {}, 400],
    ['a target that is no text', ben, { conversationId: CONVO, targetMessageId: 1 }, 400],
    [
      'a target that is gone',
      ben,
      { conversationId: CONVO, targetMessageId: 'private~msg~9' },
      400,
    ],
    ['files that are no switch', ben, { conversationId: CONVO, files: 'yes' }, 400],
  ])('refuses %s', async (_name, user, body, status) => {
    expect((await put(user, body)).status).toBe(status);
    expect(await rows()).toBe(0);
  });

  it('refuses a chat that is in no project, or in another', async () => {
    await model('Conversation').updateOne({}, { $unset: { chatProjectId: 1 } });
    expect((await put(ben, { conversationId: CONVO })).body.code).toBe('not_found');
    await model('Conversation').updateOne({}, { $set: { chatProjectId: id() } });
    expect((await put(ben, { conversationId: CONVO })).status).toBe(404);
  });

  it('refuses a temporary and an expired chat', async () => {
    await model('Conversation').updateOne({}, { $set: { isTemporary: true } });
    expect((await put(ben, { conversationId: CONVO })).body).toMatchObject({ code: 'temporary' });
    await model('Conversation').updateOne({}, { $set: { expiredAt: new Date(1) } });
    expect((await put(ben, { conversationId: CONVO })).status).toBe(404);
  });

  it('tells its author what goes along and how far it is behind', async () => {
    const status = () => get(ben, `/conversations/${CONVO}/share?targetMessageId=${SECOND}`);
    expect((await status()).body).toEqual({
      projectId,
      temporary: false,
      messages: 2,
      files: 1,
      tools: [],
      canIncludeFiles: true,
      shared: null,
    });
    const chatId = await share({ targetMessageId: FIRST, files: false });
    const { body } = await status();
    expect(body.shared).toMatchObject({ chatId, projectId, files: false, newer: 1 });
    expect(JSON.stringify(body)).not.toContain(ben);
    expect((await get(ana, `/conversations/${CONVO}/share`)).status).toBe(404);
  });

  it('answers an outage with 500, never as a refusal', async () => {
    const down = async () => {
      throw new Error('mongo down');
    };
    const chatId = await share();
    for (const on of [app({ getChatProjectGrant: down }), app({ getProjectChat: down })]) {
      const response = await get(ana, chatPath(chatId), on);
      expect(response.status).toBe(500);
      expect(JSON.stringify(response.body)).not.toContain('mongo');
    }
    const response = await put(ben, { conversationId: CONVO }, app({ shareProjectChat: down }));
    expect(response.status).toBe(500);
  });

  it('opens without the name when that cannot be read', async () => {
    const chatId = await share();
    const on = app({ getUserNames: jest.fn().mockRejectedValue(new Error('down')) });
    expect((await get(ana, chatPath(chatId), on)).body).toMatchObject({
      title: 'Plan',
      author: '',
    });
  });
});

describe('the content policy', () => {
  const pattern = { id: 'phrase', label: 'Phrase', regex: SECRET };
  const guarded = {
    messageFilter: { pii: { customPatterns: [pattern] } },
  } as unknown as AppConfig;

  it.each([
    ['in the text', { text: `say ${SECRET}` }],
    ['in a part', { content: [{ type: 'text', text: `say ${SECRET}` }] }],
  ])('keeps a chat from being shared, and a shared one from opening: %s', async (_name, change) => {
    const chatId = await share();
    await model('Message').updateOne({ messageId: FIRST }, { $set: change });
    config = guarded;
    const opened = await get(ana, chatPath(chatId));
    expect(opened.status).toBe(400);
    expect(JSON.stringify(opened.body)).not.toContain(SECRET);
    await model('SharedLink').deleteMany({});
    const shared = await request(app())
      .put(`/${projectId}/chats`)
      .set('user', ben)
      .send({ conversationId: CONVO });
    expect(shared.status).toBe(400);
    expect(await rows()).toBe(0);
  });

  it('lets a chat without it pass', async () => {
    config = guarded;
    const chatId = await share();
    expect((await get(ana, chatPath(chatId))).status).toBe(200);
  });
});

describe('stopping', () => {
  const stop = (user: string, chatId: string) =>
    request(app()).delete(chatPath(chatId)).set('user', user);

  it.each([
    ['its author', ben, 200, 0],
    ['the owner of the project', olga, 200, 0],
    ['another member', ana, 403, 1],
    ['somebody without the project', cem, 404, 1],
  ])('by %s', async (_name, user, status, left) => {
    const chatId = await share();
    expect((await stop(user, chatId)).status).toBe(status);
    expect(await rows()).toBe(left);
    expect(await model('Conversation').countDocuments({ chatProjectId: projectId })).toBe(1);
  });

  it('by its author after losing the project', async () => {
    const chatId = await share();
    await letOut(ben);
    await db.releaseLostChats(ben);
    expect((await get(ana, chatPath(chatId))).status).toBe(200);
    expect((await get(ben, chatPath(chatId))).status).toBe(404);
    expect((await stop(ben, chatId)).status).toBe(200);
    expect((await get(ana, chatPath(chatId))).status).toBe(404);
  });

  it('closes a chat for a member who loses access', async () => {
    const chatId = await share();
    await letOut(ana);
    expect((await get(ana, chatPath(chatId))).status).toBe(404);
  });
});

describe('files', () => {
  const file = (chatId: string, rest = '') => `${chatPath(chatId)}/files/f-1${rest}`;

  it('opens, downloads and previews one that went along', async () => {
    const chatId = await share();
    expect((await get(ana, file(chatId))).body).toMatchObject({
      file: 'f-1',
      disposition: 'inline',
    });
    expect((await get(ana, file(chatId, '/download'))).body).toMatchObject({
      disposition: 'attachment',
      text: 'the notes',
    });
    expect((await get(ana, file(chatId, '/preview'))).body).toEqual({
      file_id: 'f-1',
      status: 'ready',
      text: 'the notes',
      textFormat: null,
    });
  });

  it('gives none without "Include files", and none that changed since', async () => {
    const without = await share({ files: false });
    expect((await get(ana, file(without))).status).toBe(404);
    const chatId = await share();
    await model('File').updateOne({ file_id: 'f-1' }, { $set: { bytes: 10 } });
    expect((await get(ana, file(chatId))).status).toBe(404);
    expect(serveFile).not.toHaveBeenCalled();
  });

  it('ends a preview that never finished', async () => {
    const chatId = await share();
    await model('File').updateOne({ file_id: 'f-1' }, { $set: { status: 'pending' } });
    expect((await get(ana, file(chatId, '/preview'))).body.status).toBe('pending');
    await model('File').collection.updateOne(
      { file_id: 'f-1' },
      { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 1000) } },
    );
    expect((await get(ana, file(chatId, '/preview'))).body).toMatchObject({ status: 'failed' });
  });
});

describe('continuing', () => {
  const go = (user: string, chatId: string, body: object = {}) =>
    request(app())
      .post(`${chatPath(chatId)}/continue`)
      .set('user', user)
      .send(body);

  it('makes a copy for the reader in the same project', async () => {
    const chatId = await share();
    continueChat.mockImplementation(async ({ loadSnapshot, sharedContentPreflight }) => ({
      messages: (await loadSnapshot({ preflight: sharedContentPreflight })).share.messages,
    }));
    const response = await go(ana, chatId, { targetMessageIndex: 1 });
    expect(response.status).toBe(201);
    expect(response.body.messages).toHaveLength(2);
    expect(continueChat).toHaveBeenCalledWith(
      expect.objectContaining({ requestUserId: ana, projectId, targetMessageIndex: 1 }),
    );
  });

  it('refuses without the project and when the chat was updated', async () => {
    const chatId = await share();
    expect((await go(cem, chatId)).status).toBe(404);
    expect(continueChat).not.toHaveBeenCalled();
    continueChat.mockRejectedValue(
      Object.assign(new Error('updated'), { code: 'SHARE_REVISION_MISMATCH' }),
    );
    expect((await go(ana, chatId)).body).toMatchObject({ code: 'changing' });
  });
});

it('refuses a cursor that is none', async () => {
  expect((await get(ana, `/${projectId}/chats?cursor=x`)).status).toBe(400);
});
