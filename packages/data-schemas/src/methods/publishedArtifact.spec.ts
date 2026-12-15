import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { CreatePublishedArtifactInput, PublishedArtifactMethods } from './publishedArtifact';
import { createPublishedArtifactMethods } from './publishedArtifact';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let methods: PublishedArtifactMethods;
let modelsToCleanup: string[] = [];

const author = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();

function input(
  overrides: Partial<CreatePublishedArtifactInput> = {},
): CreatePublishedArtifactInput {
  return {
    title: 'Weekly signups',
    description: 'Signups per day',
    type: 'text/html',
    author,
    authorName: 'Ada',
    content: '<p>chart</p>',
    contentHash: 'hash',
    size: 12,
    artifactTitle: 'signups.html',
    identifier: 'signups',
    conversationId: 'convo-1',
    messageId: 'msg-1',
    ...overrides,
  };
}

const models = () => ({
  item: mongoose.models.PublishedArtifact,
  version: mongoose.models.PublishedArtifactVersion,
  acl: mongoose.models.AclEntry,
});

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const created = createModels(mongoose);
  modelsToCleanup = Object.keys(created);
  Object.assign(mongoose.models, created);
  methods = createPublishedArtifactMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
  for (const name of modelsToCleanup) {
    delete mongoose.models[name];
  }
});

afterEach(async () => {
  const { item, version, acl } = models();
  await Promise.all([item.deleteMany({}), version.deleteMany({}), acl.deleteMany({})]);
});

describe('createPublishedArtifact', () => {
  it('stores the item with version 1 holding the content', async () => {
    const created = await methods.createPublishedArtifact(input());

    expect(created).toMatchObject({
      title: 'Weekly signups',
      description: 'Signups per day',
      type: 'text/html',
      author,
      authorName: 'Ada',
      latestVersion: 1,
      size: 12,
      source: { conversationId: 'convo-1', messageId: 'msg-1', identifier: 'signups' },
    });
    expect(typeof created.id).toBe('string');

    const version = await methods.getPublishedArtifactVersion(created.id);
    expect(version).toMatchObject({
      artifact: created.id,
      version: 1,
      title: 'signups.html',
      content: '<p>chart</p>',
      contentHash: 'hash',
      sourceConversationId: 'convo-1',
      sourceMessageId: 'msg-1',
      publishedBy: author,
    });
  });

  it('leaves no version behind when the item cannot be written', async () => {
    await expect(methods.createPublishedArtifact(input({ title: '' }))).rejects.toThrow();
    expect(await models().item.countDocuments()).toBe(0);
    expect(await models().version.countDocuments()).toBe(0);
  });
});

describe('getPublishedArtifact', () => {
  it('returns null for an unknown or malformed id', async () => {
    expect(await methods.getPublishedArtifact(new mongoose.Types.ObjectId().toString())).toBeNull();
    expect(await methods.getPublishedArtifact('not-an-id')).toBeNull();
    expect(await methods.getPublishedArtifactVersion('not-an-id')).toBeNull();
  });

  it('reads a named version and null for one that does not exist', async () => {
    const created = await methods.createPublishedArtifact(input());
    expect((await methods.getPublishedArtifactVersion(created.id, 1))?.version).toBe(1);
    expect(await methods.getPublishedArtifactVersion(created.id, 2)).toBeNull();
  });
});

describe('listPublishedArtifacts', () => {
  it("lists one author's items, newest first, and every item without an author", async () => {
    const first = await methods.createPublishedArtifact(input({ title: 'First' }));
    const second = await methods.createPublishedArtifact(input({ title: 'Second' }));
    const theirs = await methods.createPublishedArtifact(input({ title: 'Theirs', author: other }));

    const mine = await methods.listPublishedArtifacts({ author });
    expect(mine.artifacts.map((a) => a.id)).toEqual([second.id, first.id]);
    expect(mine.nextCursor).toBeNull();

    const all = await methods.listPublishedArtifacts({});
    expect(all.artifacts.map((a) => a.id)).toEqual([theirs.id, second.id, first.id]);
  });

  it('filters by type and by a search in the title or description', async () => {
    await methods.createPublishedArtifact(input({ title: 'Revenue chart' }));
    await methods.createPublishedArtifact(
      input({ title: 'Flow', description: 'Login sequence', type: 'application/vnd.mermaid' }),
    );

    const diagrams = await methods.listPublishedArtifacts({ type: 'application/vnd.mermaid' });
    expect(diagrams.artifacts.map((a) => a.title)).toEqual(['Flow']);

    const byTitle = await methods.listPublishedArtifacts({ search: 'revenue' });
    expect(byTitle.artifacts.map((a) => a.title)).toEqual(['Revenue chart']);

    const byDescription = await methods.listPublishedArtifacts({ search: 'LOGIN' });
    expect(byDescription.artifacts.map((a) => a.title)).toEqual(['Flow']);

    const literal = await methods.listPublishedArtifacts({ search: '.*' });
    expect(literal.artifacts).toEqual([]);
  });

  it('pages with a cursor without repeating or skipping an item', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await methods.createPublishedArtifact(input({ title: `Item ${i}` }))).id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await methods.listPublishedArtifacts({ author, limit: 2, cursor });
      seen.push(...page.artifacts.map((a) => a.id));
      cursor = page.nextCursor;
    } while (cursor != null);
    expect(seen).toEqual([...ids].reverse());
  });

  it('treats a malformed cursor as the first page', async () => {
    await methods.createPublishedArtifact(input());
    const page = await methods.listPublishedArtifacts({ cursor: 'garbage' });
    expect(page.artifacts).toHaveLength(1);
  });
});

describe('deletePublishedArtifact', () => {
  it('removes the item, its versions and its access entries only', async () => {
    const removed = await methods.createPublishedArtifact(input());
    const kept = await methods.createPublishedArtifact(input({ title: 'Kept' }));
    const entry = (resourceId: string) => ({
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(author),
      principalModel: 'User',
      resourceType: ResourceType.PUBLISHED_ARTIFACT,
      resourceId: new mongoose.Types.ObjectId(resourceId),
      permBits: 15,
      grantedBy: new mongoose.Types.ObjectId(author),
    });
    await models().acl.create([entry(removed.id), entry(kept.id)]);

    expect(await methods.deletePublishedArtifact(removed.id)).toBe(true);
    expect(await methods.getPublishedArtifact(removed.id)).toBeNull();
    expect(await models().version.countDocuments({ artifact: removed.id })).toBe(0);
    expect(await models().acl.countDocuments({ resourceId: removed.id })).toBe(0);

    expect(await methods.getPublishedArtifact(kept.id)).not.toBeNull();
    expect(await models().acl.countDocuments({ resourceId: kept.id })).toBe(1);
    expect(await methods.deletePublishedArtifact(removed.id)).toBe(false);
  });

  it("removes every item of one user and nobody else's", async () => {
    await methods.createPublishedArtifact(input());
    await methods.createPublishedArtifact(input({ title: 'Second' }));
    const theirs = await methods.createPublishedArtifact(input({ author: other }));

    expect(await methods.deleteUserPublishedArtifacts(author)).toBe(2);
    expect(await models().item.countDocuments()).toBe(1);
    expect(await models().version.countDocuments()).toBe(1);
    expect(await methods.getPublishedArtifact(theirs.id)).not.toBeNull();
    expect(await methods.deleteUserPublishedArtifacts('not-an-id')).toBe(0);
  });
});

describe('tenant isolation', () => {
  it('keeps items and their versions inside their tenant', async () => {
    const created = await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
      methods.createPublishedArtifact(input({ tenantId: 'tenant-a' })),
    );

    await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
      expect(await methods.getPublishedArtifact(created.id)).toBeNull();
      expect(await methods.getPublishedArtifactVersion(created.id)).toBeNull();
      expect((await methods.listPublishedArtifacts({})).artifacts).toEqual([]);
      expect(await methods.deletePublishedArtifact(created.id)).toBe(false);
    });

    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      expect((await methods.getPublishedArtifact(created.id))?.tenantId).toBe('tenant-a');
      expect((await methods.getPublishedArtifactVersion(created.id))?.version).toBe(1);
    });
  });
});
