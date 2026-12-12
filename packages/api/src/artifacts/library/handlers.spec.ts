import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { LibraryDeps } from './handlers';
import type { ServerRequest } from '~/types';
import { createLibraryHandlers } from './handlers';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

const author = new mongoose.Types.ObjectId().toString();
const stranger = new mongoose.Types.ObjectId().toString();

const artifactText = (attributes: string, body: string, close = true) =>
  `Here you go.\n\n:::artifact{${attributes}}\n\`\`\`html\n${body}\n\`\`\`\n${close ? ':::' : ''}`;

const CHART = 'identifier="chart" type="text/html" title="Chart"';
const selector = { identifier: 'chart', type: 'text/html', title: 'Chart' };

async function storeMessage(fields: Record<string, unknown>) {
  await mongoose.models.Message.create({
    messageId: 'msg-1',
    conversationId: 'convo-1',
    user: author,
    isCreatedByUser: false,
    sender: 'Assistant',
    text: artifactText(CHART, '<p>stored</p>'),
    ...fields,
  });
}

function user(id = author, extra: Partial<IUser> = {}): IUser {
  return { id, _id: new mongoose.Types.ObjectId(id), name: 'Ada', role: 'USER', ...extra } as IUser;
}

function request(
  fields: { body?: unknown; params?: Record<string, string>; query?: Record<string, string> },
  requester: IUser | undefined = user(),
  config?: Partial<AppConfig>,
): ServerRequest {
  return {
    user: requester,
    body: fields.body,
    params: fields.params ?? {},
    query: fields.query ?? {},
    config,
  } as unknown as ServerRequest;
}

type MockResponse = Response & { body: unknown };

function response(): MockResponse {
  const res = { statusCode: 200, body: undefined } as unknown as MockResponse;
  res.status = ((code: number) => {
    res.statusCode = code;
    return res;
  }) as unknown as MockResponse['status'];
  res.json = ((body: unknown) => {
    res.body = body;
    return res;
  }) as unknown as MockResponse['json'];
  return res;
}

function setup(overrides: Partial<LibraryDeps> = {}) {
  const grantPermission = jest.fn(async () => undefined);
  const canManage = jest.fn(async () => false);
  const deps: LibraryDeps = {
    getMessage: methods.getMessage,
    createPublishedArtifact: methods.createPublishedArtifact,
    getPublishedArtifact: methods.getPublishedArtifact,
    getPublishedArtifactVersion: methods.getPublishedArtifactVersion,
    listPublishedArtifacts: methods.listPublishedArtifacts,
    deletePublishedArtifact: methods.deletePublishedArtifact,
    grantPermission,
    canManage,
    ...overrides,
  };
  return { handlers: createLibraryHandlers(deps), grantPermission, canManage };
}

const publishBody = (extra: Record<string, unknown> = {}) => ({
  messageId: 'msg-1',
  artifact: selector,
  title: '  Weekly   chart ',
  description: 'Signups\nper day',
  ...extra,
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

afterEach(async () => {
  await mongoose.connection.db?.dropDatabase();
});

describe('publish', () => {
  it('copies the artifact from the stored message, not from the request', async () => {
    await storeMessage({});
    const { handlers, grantPermission } = setup();
    const res = response();

    await handlers.publish(request({ body: publishBody({ content: '<p>forged</p>' }) }), res);

    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Weekly chart',
      description: 'Signups\nper day',
      type: 'text/html',
      content: '<p>stored</p>',
      identifier: 'chart',
      isOwner: true,
      canUnpublish: true,
      source: { conversationId: 'convo-1', messageId: 'msg-1' },
    });
    const { id } = res.body as { id: string };
    expect((await methods.getPublishedArtifactVersion(id))?.content).toBe('<p>stored</p>');
    expect(grantPermission).toHaveBeenCalledWith({
      principalType: PrincipalType.USER,
      principalId: author,
      resourceType: ResourceType.PUBLISHED_ARTIFACT,
      resourceId: id,
      accessRoleId: AccessRoleIds.PUBLISHED_ARTIFACT_OWNER,
      grantedBy: author,
    });
  });

  it.each([
    ['a missing title', publishBody({ title: '  ' }), 400, 'title_required'],
    [
      'a malformed selector',
      publishBody({ artifact: { identifier: 'chart' } }),
      400,
      'invalid_request',
    ],
    ['an over-long title', publishBody({ title: 'x'.repeat(121) }), 400, 'invalid_request'],
    ['another message id', publishBody({ messageId: 'msg-2' }), 404, 'message_not_found'],
    [
      'another artifact',
      publishBody({ artifact: { ...selector, title: 'Other' } }),
      404,
      'artifact_not_found',
    ],
  ])('refuses %s', async (_case, body, status, code) => {
    await storeMessage({});
    const { handlers } = setup();
    const res = response();

    await handlers.publish(request({ body }), res);

    expect(res.statusCode).toBe(status);
    expect(res.body).toMatchObject({ code });
    expect(await methods.listPublishedArtifacts({})).toEqual({ artifacts: [], nextCursor: null });
  });

  it("refuses another person's message", async () => {
    await storeMessage({});
    const { handlers } = setup();
    const res = response();

    await handlers.publish(request({ body: publishBody() }, user(stranger)), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ code: 'message_not_found' });
  });

  it.each([
    ['a temporary chat', { isTemporary: true }, 400, 'temporary_chat'],
    [
      'an artifact the reply cut off',
      { text: artifactText(CHART, '<p>', false) },
      400,
      'artifact_incomplete',
    ],
    ['an empty artifact', { text: artifactText(CHART, '  ') }, 400, 'artifact_empty'],
    [
      'a type the library does not take',
      { text: ':::artifact{identifier="chart" type="text/plain" title="Chart"}\nnotes\n:::' },
      400,
      'unsupported_type',
    ],
  ])('refuses %s', async (_case, fields, status, code) => {
    await storeMessage(fields);
    const { handlers } = setup();
    const res = response();
    const artifact = code === 'unsupported_type' ? { ...selector, type: 'text/plain' } : selector;

    await handlers.publish(request({ body: publishBody({ artifact }) }), res);

    expect(res.statusCode).toBe(status);
    expect(res.body).toMatchObject({ code });
  });

  it('refuses an artifact over interface.artifactLibrary.maxBytes and names the limit', async () => {
    await storeMessage({ text: artifactText(CHART, 'x'.repeat(64)) });
    const { handlers } = setup();
    const res = response();
    const config = { interfaceConfig: { artifactLibrary: { use: true, maxBytes: 32 } } };

    await handlers.publish(request({ body: publishBody() }, user(), config as AppConfig), res);

    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({
      code: 'artifact_too_large',
      error: 'The artifact is too large',
      maxBytes: 32,
    });
  });

  it('takes the item back out when the owner grant fails, without leaking the error', async () => {
    await storeMessage({});
    const { handlers } = setup({
      grantPermission: jest.fn(async () => {
        throw new Error('acl write failed: mongodb://secret-host');
      }),
    });
    const res = response();

    await handlers.publish(request({ body: publishBody() }), res);

    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret-host');
    expect((await methods.listPublishedArtifacts({})).artifacts).toEqual([]);
    expect(await mongoose.models.PublishedArtifactVersion.countDocuments()).toBe(0);
  });
});

describe('list', () => {
  async function publishAs(id: string, title: string) {
    return methods.createPublishedArtifact({
      title,
      type: 'text/html',
      author: id,
      authorName: id === author ? 'Ada' : 'Bo',
      content: '<p>x</p>',
      contentHash: 'h',
      size: 8,
      artifactTitle: title,
      conversationId: 'c',
      messageId: 'm',
    });
  }

  it("lists the requester's own items unless they may list every item", async () => {
    await publishAs(author, 'Mine');
    await publishAs(stranger, 'Theirs');
    const { handlers, canManage } = setup();

    const mine = response();
    await handlers.list(request({}), mine);
    expect(mine.body).toMatchObject({
      artifacts: [{ title: 'Mine', isOwner: true, authorName: 'Ada' }],
      nextCursor: null,
      canListAll: false,
    });
    expect((mine.body as { artifacts: unknown[] }).artifacts).toHaveLength(1);

    const refused = response();
    await handlers.list(request({ query: { scope: 'all' } }), refused);
    expect(refused.statusCode).toBe(403);

    canManage.mockResolvedValue(true);
    const all = response();
    await handlers.list(request({ query: { scope: 'all' } }), all);
    const titles = (all.body as { artifacts: Array<{ title: string; isOwner: boolean }> })
      .artifacts;
    expect(titles.map((a) => [a.title, a.isOwner])).toEqual([
      ['Theirs', false],
      ['Mine', true],
    ]);
    expect(all.body).toMatchObject({ canListAll: true });
  });

  it('refuses a type filter the library does not know', async () => {
    const { handlers } = setup();
    const res = response();
    await handlers.list(request({ query: { type: 'application/zip' } }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_request' });
  });
});

describe('get and remove', () => {
  async function published() {
    await storeMessage({});
    const { handlers } = setup();
    const res = response();
    await handlers.publish(request({ body: publishBody() }), res);
    return (res.body as { id: string }).id;
  }

  it('shows the source only to the author, and unpublish to a manager', async () => {
    const id = await published();
    const { handlers, canManage } = setup();

    const own = response();
    await handlers.get(request({ params: { id } }), own);
    expect(own.body).toMatchObject({ isOwner: true, canUnpublish: true, content: '<p>stored</p>' });
    expect((own.body as { source?: unknown }).source).toEqual({
      conversationId: 'convo-1',
      messageId: 'msg-1',
    });

    canManage.mockResolvedValue(true);
    const admin = response();
    await handlers.get(request({ params: { id } }, user(stranger)), admin);
    expect(admin.body).toMatchObject({ isOwner: false, canUnpublish: true });
    expect((admin.body as { source?: unknown }).source).toBeUndefined();
  });

  it('removes an item and answers 404 for one that is gone', async () => {
    const id = await published();
    const { handlers } = setup();

    const removed = response();
    await handlers.remove(request({ params: { id } }), removed);
    expect(removed.body).toEqual({ id });

    const again = response();
    await handlers.remove(request({ params: { id } }), again);
    expect(again.statusCode).toBe(404);

    const missing = response();
    await handlers.get(request({ params: { id } }), missing);
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toMatchObject({ code: 'item_not_found' });
  });
});
