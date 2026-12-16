import mongoose from 'mongoose';
import { Readable, Writable } from 'stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import {
  FileContext,
  FileSources,
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
} from 'librechat-data-provider';
import type { AllMethods, IChatProject, IMongoFile } from '@librechat/data-schemas';
import { createFileResponder } from '../files/serve';
import { createProjectHandlers } from './handlers';

jest.setTimeout(60_000);

const tenantId = 'tenant-a';
const id = () => new mongoose.Types.ObjectId().toString();
const [owner, editor, viewer, stranger] = [id(), id(), id(), id()];

let server: MongoMemoryServer;
let File: mongoose.Model<IMongoFile>;
let ChatProject: mongoose.Model<IChatProject>;
let db: AllMethods;
let handlers: ReturnType<typeof createProjectHandlers>;
const stored = jest.fn((_req: unknown, filepath: string) =>
  Promise.resolve(Readable.from([`bytes of ${filepath}`])),
);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  File = mongoose.models.File;
  ChatProject = mongoose.models.ChatProject;
  db = createMethods(mongoose);
  await mongoose.connect(server.getUri());
  handlers = createProjectHandlers({
    ...db,
    serveFile: createFileResponder({
      cleanFileName: (name) => name,
      getContentDisposition: (name, disposition) => `${disposition}; filename="${name}"`,
      getStrategyFunctions: () => ({ getDownloadStream: stored }),
    }),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  stored.mockClear();
  await Promise.all([
    File.deleteMany({}),
    ChatProject.deleteMany({}),
    mongoose.models.AclEntry.deleteMany({}),
  ]);
});

/** Collects what a handler answers, streamed or not. */
class Answer extends Writable {
  statusCode = 200;
  body: unknown;
  headers: Record<string, string> = {};
  headersSent = false;
  private chunks: Buffer[] = [];

  _write(chunk: Buffer, _encoding: string, done: () => void) {
    this.headersSent = true;
    this.chunks.push(Buffer.from(chunk));
    done();
  }

  get text() {
    return Buffer.concat(this.chunks).toString();
  }

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  json(body: unknown) {
    this.body = JSON.parse(JSON.stringify(body));
    return this;
  }

  send(body: string) {
    this.end(body);
    return this;
  }

  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  removeHeader(name: string) {
    delete this.headers[name];
  }
}

async function call(
  handler: keyof typeof handlers,
  user: string,
  request: Record<string, unknown>,
): Promise<Answer> {
  const answer = new Answer();
  const req = { query: {}, body: {}, headers: {}, ...request, user: { id: user, tenantId } };
  await handlers[handler](req as never, answer as never);
  return answer;
}

async function upload(user: string, file_id: string, overrides: Partial<IMongoFile> = {}) {
  return File.create({
    file_id,
    user,
    tenantId,
    filename: `${file_id}.txt`,
    filepath: `/uploads/${user}/${file_id}`,
    type: 'text/plain',
    bytes: 12,
    embedded: true,
    source: FileSources.local,
    context: FileContext.message_attachment,
    ...overrides,
  });
}

async function share(projectId: string, user: string, permBits: number) {
  await mongoose.models.AclEntry.create({
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: new mongoose.Types.ObjectId(user),
    resourceType: ResourceType.PROJECT,
    resourceId: new mongoose.Types.ObjectId(projectId),
    permBits,
    tenantId,
  });
}

async function sharedProject(fields: Partial<IChatProject> = {}) {
  const project = await ChatProject.create({ name: 'Shared', user: owner, tenantId, ...fields });
  const projectId = project._id.toString();
  await share(projectId, editor, PermissionBits.VIEW | PermissionBits.EDIT);
  await share(projectId, viewer, PermissionBits.VIEW);
  return projectId;
}

const open = (user: string, projectId: string, fileId: string, request = {}) =>
  call('openProjectFile', user, { params: { projectId, fileId }, ...request });

describe('opening a project file', () => {
  it('serves the files of the owner and of an editor to every member', async () => {
    await upload(owner, 'of-owner');
    await upload(editor, 'of-editor');
    const projectId = await sharedProject({
      file_ids: ['of-owner', 'of-editor'],
      contributed: [{ file_id: 'of-editor', user: editor }],
    });

    for (const user of [owner, editor, viewer]) {
      expect((await open(user, projectId, 'of-owner')).text).toBe(
        `bytes of /uploads/${owner}/of-owner`,
      );
      expect((await open(user, projectId, 'of-editor')).text).toBe(
        `bytes of /uploads/${editor}/of-editor`,
      );
    }
  });

  it('refuses a file that is not on the project, whoever owns it', async () => {
    await upload(owner, 'private-of-owner');
    await upload(editor, 'private-of-editor');
    await upload(viewer, 'own');
    const projectId = await sharedProject();

    for (const fileId of ['private-of-owner', 'private-of-editor', 'own', 'unknown']) {
      expect((await open(viewer, projectId, fileId)).statusCode).toBe(404);
    }
    expect(stored).not.toHaveBeenCalled();
  });

  it('serves the file of the person who added it when another has the same id', async () => {
    await upload(owner, 'same-id');
    await upload(editor, 'same-id');
    const contributed = [{ file_id: 'same-id', user: editor }];
    const projectId = await sharedProject({ file_ids: ['same-id'], contributed });

    expect((await open(viewer, projectId, 'same-id')).text).toBe(
      `bytes of /uploads/${editor}/same-id`,
    );
  });

  it('ignores a name left behind for a file that is no longer on the project', async () => {
    await upload(editor, 'taken-out');
    const projectId = await sharedProject({
      contributed: [{ file_id: 'taken-out', user: editor }],
    });
    expect((await open(viewer, projectId, 'taken-out')).statusCode).toBe(404);
  });

  it('refuses a file that its owner deleted, let expire or has in another tenant', async () => {
    await upload(owner, 'trashed', { trashedAt: new Date() });
    await upload(owner, 'expired', { expiredAt: new Date(Date.now() - 1) });
    await upload(owner, 'away', { tenantId: 'tenant-b' });
    const file_ids = ['trashed', 'expired', 'away', 'gone'];
    const projectId = await sharedProject({ file_ids });

    for (const fileId of file_ids) {
      expect((await open(owner, projectId, fileId)).statusCode).toBe(404);
    }
    expect(stored).not.toHaveBeenCalled();
  });

  it('answers a person without access as if the project did not exist', async () => {
    await upload(owner, 'of-owner');
    const projectId = await sharedProject({ file_ids: ['of-owner'] });

    const refused = await open(stranger, projectId, 'of-owner');
    const missing = await open(stranger, id(), 'of-owner');
    expect([refused.statusCode, refused.body]).toEqual([404, missing.body]);
    expect(stored).not.toHaveBeenCalled();
  });

  it('checks access again before it confirms a cached copy', async () => {
    await upload(owner, 'of-owner');
    const projectId = await sharedProject({ file_ids: ['of-owner'] });

    const first = await open(viewer, projectId, 'of-owner');
    expect(first.headers['Cache-Control']).toBe('private, no-cache');
    const headers = { 'if-none-match': first.headers.ETag };
    expect((await open(viewer, projectId, 'of-owner', { headers })).statusCode).toBe(304);

    await mongoose.models.AclEntry.deleteMany({});
    expect((await open(viewer, projectId, 'of-owner', { headers })).statusCode).toBe(404);
    expect((await open(owner, projectId, 'of-owner', { headers })).statusCode).toBe(304);
  });

  it('keeps an editor file working after that editor lost access', async () => {
    await upload(editor, 'of-editor');
    const projectId = await sharedProject({
      file_ids: ['of-editor'],
      contributed: [{ file_id: 'of-editor', user: editor }],
    });
    await mongoose.models.AclEntry.deleteMany({
      principalId: new mongoose.Types.ObjectId(editor),
    });

    expect((await open(viewer, projectId, 'of-editor')).statusCode).toBe(200);
    expect((await open(editor, projectId, 'of-editor')).statusCode).toBe(404);
  });

  it('answers 500, not 404, when a lookup fails', async () => {
    await upload(owner, 'of-owner');
    const projectId = await sharedProject({ file_ids: ['of-owner'] });
    jest.spyOn(File, 'find').mockImplementationOnce(() => {
      throw new Error('mongodb://secret');
    });

    const failed = await open(viewer, projectId, 'of-owner');
    expect(failed.statusCode).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('secret');
  });
});

describe('changing the files of a shared project', () => {
  const add = (user: string, projectId: string, file_id: string) =>
    call('addProjectFile', user, { params: { projectId }, body: { file_id } });
  const remove = (user: string, projectId: string, fileId: string) =>
    call('removeProjectFile', user, { params: { projectId, fileId } });

  it('lets an editor add and remove, and answers without the chats of the owner', async () => {
    await upload(owner, 'of-owner');
    await upload(editor, 'of-editor');
    const projectId = await sharedProject({ file_ids: ['of-owner'], conversationCount: 7 });

    const added = await add(editor, projectId, 'of-editor');
    expect(added.statusCode).toBe(200);
    expect(added.body).toMatchObject({
      file_ids: ['of-owner', 'of-editor'],
      contributed: [{ file_id: 'of-editor', user: editor }],
    });
    expect(added.body).not.toHaveProperty('conversationCount');

    const removed = await remove(editor, projectId, 'of-owner');
    expect(removed.body).toMatchObject({ file_ids: ['of-editor'] });
    expect(removed.body).not.toHaveProperty('conversationCount');
    expect(await File.countDocuments({ file_id: 'of-owner', user: owner })).toBe(1);

    expect((await remove(owner, projectId, 'of-editor')).body).toMatchObject({
      file_ids: [],
      conversationCount: 7,
    });
    expect(await File.countDocuments({ file_id: 'of-editor', user: editor })).toBe(1);
  });

  it('lets nobody add a file of somebody else', async () => {
    await upload(owner, 'of-owner');
    await upload(viewer, 'of-viewer');
    const projectId = await sharedProject();

    expect((await add(editor, projectId, 'of-owner')).statusCode).toBe(400);
    expect((await add(owner, projectId, 'of-viewer')).statusCode).toBe(400);
    expect((await ChatProject.findById(projectId).lean())?.file_ids).toEqual([]);
  });

  it('refuses a viewer, and tells a stranger nothing', async () => {
    await upload(owner, 'of-owner');
    await upload(viewer, 'of-viewer');
    await upload(stranger, 'of-stranger');
    const projectId = await sharedProject({ file_ids: ['of-owner'] });

    expect((await add(viewer, projectId, 'of-viewer')).statusCode).toBe(403);
    expect((await remove(viewer, projectId, 'of-owner')).statusCode).toBe(403);
    expect((await add(stranger, projectId, 'of-stranger')).statusCode).toBe(404);
    expect((await remove(stranger, projectId, 'of-owner')).statusCode).toBe(404);
    expect((await ChatProject.findById(projectId).lean())?.file_ids).toEqual(['of-owner']);
  });

  it('lists the files to a viewer, and to an editor their own candidates only', async () => {
    await upload(owner, 'of-owner');
    await upload(owner, 'private-of-owner');
    await upload(editor, 'of-editor');
    const projectId = await sharedProject({ file_ids: ['of-owner'] });
    const params = { projectId };

    expect((await call('listProjectFiles', viewer, { params })).body).toMatchObject([
      { file_id: 'of-owner', availability: 'ready' },
    ]);
    expect((await call('listAvailableProjectFiles', editor, { params })).body).toMatchObject({
      files: [{ file_id: 'of-editor' }],
    });
    const refused = await call('listAvailableProjectFiles', viewer, { params });
    expect(refused.statusCode).toBe(403);
    expect((await call('listProjectFiles', stranger, { params })).statusCode).toBe(404);
  });
});
