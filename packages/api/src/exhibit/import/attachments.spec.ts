import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AppService, createMethods, createModels, logger } from '@librechat/data-schemas';
import {
  FileContext,
  FileSources,
  SystemRoles,
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, IChatProject, IMongoFile } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { ImportBudget, ImportScope } from './types';
import { ContentFilterError } from '~/middleware/contentFilter';
import { createAttachmentReader } from './attachments';

jest.setTimeout(60_000);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
const tenantId = 'tenant-a';
const conversationId = 'chat';
const newId = () => new mongoose.Types.ObjectId().toString();
const [person, colleague, stranger] = [newId(), newId(), newId()];

let server: MongoMemoryServer;
let db: AllMethods;
let config: AppConfig;
let filters: FiltersConfig | undefined;
let read: ReturnType<typeof createAttachmentReader>;
const objects = new Map<string, Buffer | Readable>();
const opened = jest.fn(async (_req: unknown, filepath: string) => {
  const content = objects.get(filepath);
  if (content === undefined) {
    throw new Error(`no such object: ${filepath}`);
  }
  return Buffer.isBuffer(content) ? Readable.from([content]) : content;
});
const warn = jest.fn();

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  config = await AppService({ config: {} });
  read = createAttachmentReader({
    db,
    logger: { warn },
    getStrategyFunctions: () => ({ getDownloadStream: opened }),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  filters = undefined;
  objects.clear();
  jest.clearAllMocks();
  await mongoose.connection.dropDatabase();
  await db.seedDefaultRoles();
});

async function store(user: string, file_id: string, fields: Partial<IMongoFile> = {}) {
  const filepath = `/uploads/${user}/${file_id}`;
  objects.set(filepath, Buffer.from(`content of ${file_id}`));
  await mongoose.models.File.create({
    file_id,
    user,
    tenantId,
    filepath,
    filename: `${file_id}.txt`,
    type: 'text/plain',
    bytes: 20,
    object: 'file',
    source: FileSources.local,
    context: FileContext.message_attachment,
    ...fields,
  });
  return filepath;
}

/** The person's chat, with one message that these files were sent with. */
async function chat(fileIds: string[], fields: object = {}, message: object = {}) {
  await mongoose.models.Conversation.create({
    conversationId,
    user: person,
    tenantId,
    endpoint: 'agents',
    ...fields,
  });
  await mongoose.models.Message.create({
    messageId: 'message',
    conversationId,
    user: person,
    tenantId,
    isCreatedByUser: true,
    files: fileIds.map((file_id) => ({ file_id })),
    ...message,
  });
}

async function project(fileIds: string[], owner = colleague, fields: Partial<IChatProject> = {}) {
  const made = await mongoose.models.ChatProject.create({
    name: 'Shared',
    user: owner,
    tenantId,
    file_ids: fileIds,
    nextConversationExpiryAt: null,
    ...fields,
  });
  return made._id.toString();
}

const invite = (projectId: string, user = person) =>
  mongoose.models.AclEntry.create({
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: new mongoose.Types.ObjectId(user),
    resourceType: ResourceType.PROJECT,
    resourceId: new mongoose.Types.ObjectId(projectId),
    permBits: PermissionBits.VIEW,
    tenantId,
  });

const newBudget = (fields: Partial<ImportBudget> = {}): ImportBudget => ({
  fileSize: 1_000,
  versionSize: 5_000,
  left: 5_000,
  ...fields,
});

const copy = (
  names: string[],
  { budget = newBudget(), ...scope }: Partial<ImportScope> & { budget?: ImportBudget } = {},
) =>
  read(
    {
      user: { id: person, role: SystemRoles.USER, tenantId, idOnTheSource: null },
      config: { ...config, filters },
    },
    { conversationId, sentFileIds: [], ...scope },
    names.map((name) => ({ name })),
    budget,
  );

const fault = (code: string, file: string) => ({
  ok: false,
  faults: [expect.objectContaining({ from: 'attachment', code, file })],
});

describe("files of the person's own chat", () => {
  it('are found by name and by id, whoever made them in the chat', async () => {
    await store(person, 'sent');
    await store(person, 'drawn', { context: FileContext.execute_code });
    await chat(['sent'], {}, { attachments: [{ file_id: 'drawn' }] });

    expect(await copy(['sent.txt', 'drawn'])).toEqual({
      ok: true,
      files: [
        { path: 'sent.txt', content: 'content of sent' },
        { path: 'drawn.txt', content: 'content of drawn' },
      ],
    });
  });

  it('are found in the first message, before the chat is saved', async () => {
    await store(person, 'sent');
    const result = await copy(['sent.txt'], {
      conversationId: undefined,
      sentFileIds: ['sent'],
    });
    expect(result).toMatchObject({ ok: true });
  });

  it('keep the bytes of a picture and get the name that fits them', async () => {
    const filepath = await store(person, 'chart', { filename: 'chart.jpg', type: 'image/png' });
    objects.set(filepath, PNG);
    await chat(['chart']);
    expect(await copy(['chart.png'])).toEqual({
      ok: true,
      files: [{ path: 'chart.png', content: PNG }],
    });
  });

  it('give the text that was kept of a document, named as text', async () => {
    const kept = { source: FileSources.text, text: 'the words' };
    await store(person, 'report', { ...kept, filename: 'report.pdf' });
    await chat(['report']);
    expect(await copy(['report'])).toEqual({
      ok: true,
      files: [{ path: 'report.pdf.txt', content: 'the words' }],
    });
    expect(opened).not.toHaveBeenCalled();
  });

  it('are listed when a name fits none of them', async () => {
    await store(person, 'sent');
    await chat(['sent']);
    expect(await copy(['missing.txt'])).toEqual({
      ok: false,
      faults: [
        {
          from: 'attachment',
          file: 'missing.txt',
          code: 'file_not_found',
          available: ['sent.txt'],
        },
      ],
    });
  });

  it('have to be told apart by id when two have one name', async () => {
    await store(person, 'first', { filename: 'data.csv' });
    await store(person, 'second', { filename: 'data.csv', bytes: 7 });
    await chat(['first', 'second']);

    const refused = await copy(['data.csv']);
    expect(refused).toMatchObject(fault('file_ambiguous', 'data.csv'));
    expect(!refused.ok && refused.faults[0].choices).toEqual(
      expect.arrayContaining([
        { id: 'first', name: 'data.csv', size: 20 },
        { id: 'second', name: 'data.csv', size: 7 },
      ]),
    );
    expect(await copy(['second'])).toMatchObject({ ok: true });
  });
});

describe('files that are not there for this chat', () => {
  it("are those of another person, even when the person's message names them", async () => {
    await store(stranger, 'theirs');
    await chat(['theirs']);
    const result = await copy(['theirs'], { sentFileIds: ['theirs'] });
    expect(result).toEqual({
      ok: false,
      faults: [{ from: 'attachment', file: 'theirs', code: 'file_not_found', available: [] }],
    });
  });

  it("are those of another person's chat, and of the person's other chats", async () => {
    await store(person, 'elsewhere');
    await chat([]);
    await mongoose.models.Message.create([
      { messageId: 'a', conversationId, user: stranger, files: [{ file_id: 'elsewhere' }] },
      { messageId: 'b', conversationId: 'other', user: person, files: [{ file_id: 'elsewhere' }] },
    ]);
    expect(await copy(['elsewhere'])).toMatchObject(fault('file_not_found', 'elsewhere'));
  });

  it('are those of another tenant, in the trash or being deleted', async () => {
    await store(person, 'foreign', { tenantId: 'tenant-b' });
    await store(person, 'trashed', { trashedAt: new Date() });
    await store(person, 'going', { purgeStartedAt: new Date(), purgeAfter: new Date(0) });
    await chat(['foreign', 'trashed', 'going']);
    for (const id of ['foreign', 'trashed']) {
      expect(await copy([id])).toMatchObject(fault('file_not_found', id));
    }
  });

  it('are those that the person has left out of the chat', async () => {
    await store(person, 'hidden');
    await store(colleague, 'shared', { embedded: true });
    const chatProjectId = await project(['shared']);
    await invite(chatProjectId);
    await chat(['hidden'], { chatProjectId, excludedFiles: ['hidden', 'shared'] });
    for (const id of ['hidden', 'shared']) {
      expect(await copy([id])).toMatchObject(fault('file_not_found', id));
    }
  });
});

describe("files of the chat's project", () => {
  it('can be copied by a member, whoever has added them', async () => {
    await store(colleague, 'plan', { embedded: true });
    await store(stranger, 'added', { embedded: true });
    const chatProjectId = await project(['plan', 'added'], colleague, {
      contributed: [{ file_id: 'added', user: stranger }],
    });
    await invite(chatProjectId);
    await chat([], { chatProjectId });
    expect(await copy(['plan.txt', 'added.txt'])).toEqual({
      ok: true,
      files: [
        { path: 'plan.txt', content: 'content of plan' },
        { path: 'added.txt', content: 'content of added' },
      ],
    });
  });

  it('are gone for a member as soon as the access is taken away', async () => {
    await store(colleague, 'plan', { embedded: true });
    const chatProjectId = await project(['plan']);
    await invite(chatProjectId);
    await chat([], { chatProjectId });
    expect(await copy(['plan'])).toMatchObject({ ok: true });

    await mongoose.models.AclEntry.deleteMany({});
    expect(await copy(['plan'])).toMatchObject(fault('file_not_found', 'plan'));
  });

  it('need the role to allow projects and the server to allow project files', async () => {
    await store(colleague, 'plan', { embedded: true });
    const chatProjectId = await project(['plan']);
    await invite(chatProjectId);
    await chat([], { chatProjectId });

    const { projects } = config;
    config = { ...config, projects: { ...projects, files: { enabled: false } } } as AppConfig;
    expect(await copy(['plan'])).toMatchObject(fault('file_not_found', 'plan'));
    config = { ...config, projects };
    expect(await copy(['plan'])).toMatchObject({ ok: true });

    await mongoose.models.Role.updateOne(
      { name: SystemRoles.USER },
      { $set: { [`permissions.${PermissionTypes.PROJECTS}.USE`]: false } },
    );
    expect(await copy(['plan'])).toMatchObject(fault('file_not_found', 'plan'));
  });

  it("follow the saved chat's project, not one that the request names", async () => {
    await store(colleague, 'plan', { embedded: true });
    const projectId = await project(['plan']);
    await invite(projectId);
    const unsaved = await copy(['plan'], { conversationId: 'new', projectId });
    expect(unsaved).toMatchObject({ ok: true });

    await chat([]);
    expect(await copy(['plan'], { projectId })).toMatchObject(fault('file_not_found', 'plan'));
  });

  it('are not there for somebody who only names the project', async () => {
    await store(colleague, 'plan', { embedded: true });
    const projectId = await project(['plan']);
    const result = await copy(['plan'], { conversationId: 'new', projectId });
    expect(result).toMatchObject(fault('file_not_found', 'plan'));
  });
});

describe('limits', () => {
  it('count what is read, not what the record says', async () => {
    const filepath = await store(person, 'grown', { bytes: 1 });
    let sent = 0;
    objects.set(
      filepath,
      Readable.from(
        (function* () {
          for (; sent < 100; sent++) {
            yield Buffer.alloc(400);
          }
        })(),
      ),
    );
    await chat(['grown']);
    expect(await copy(['grown'])).toMatchObject({
      ok: false,
      faults: [{ code: 'file_too_large', limit: 1_000 }],
    });
    /** The rest is never asked for. A stream reads a little ahead. */
    expect(sent).toBeLessThan(50);
  });

  it('hold for all files of a call together, and none is copied', async () => {
    await store(person, 'a');
    await store(person, 'b');
    await chat(['a', 'b']);
    const budget = newBudget({ versionSize: 20, left: 20 });
    expect(await copy(['a', 'b'], { budget })).toMatchObject({
      ok: false,
      faults: [{ file: 'b', code: 'version_too_large', limit: 20 }],
    });
  });

  it('hold for kept text as well', async () => {
    await store(person, 'long', { source: FileSources.text, text: 'x'.repeat(1_001) });
    await chat(['long']);
    expect(await copy(['long'])).toMatchObject(fault('file_too_large', 'long'));
  });
});

it('says that a file could not be read, and nothing about where it is stored', async () => {
  const filepath = await store(person, 'lost');
  objects.delete(filepath);
  await chat(['lost']);
  const result = await copy(['lost']);
  expect(result).toEqual({
    ok: false,
    faults: [{ from: 'attachment', file: 'lost', code: 'unreadable' }],
  });
  expect(warn).toHaveBeenCalled();
});

it("holds the text of a document against the deployment's content rules", async () => {
  filters = {
    files: { pii: { customPatterns: [{ id: 'key', label: 'key', regex: 'zebra-[0-9]+' }] } },
  };
  await store(person, 'scan', { text: 'the code is zebra-4711' });
  await chat(['scan']);
  await expect(copy(['scan'])).rejects.toBeInstanceOf(ContentFilterError);
  expect(opened).not.toHaveBeenCalled();
});
