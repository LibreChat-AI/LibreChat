import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CacheKeys, AUTH_USER_DOC_BY_ID_PREFIX } from 'librechat-data-provider';
import type { CacheStore, IUser } from '~/types';
import { buildAuthUserDocEvictionFenceKey } from '~/utils/eviction';
import { runAsSystem } from '~/config/tenantContext';
import { createModels } from '~/models';
import { createMethods } from './index';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
const values = new Map<string, unknown>();
const cache: CacheStore = {
  get: async (key) => values.get(key),
  set: async (key, value) => values.set(key, value),
  delete: async (key) => values.delete(key),
};
const originalMode = process.env.AUTH_USER_CACHE_MODE;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose, {
    getCache: (key) => (key === CacheKeys.AUTH_USER_DOC ? cache : undefined),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
  if (originalMode === undefined) {
    delete process.env.AUTH_USER_CACHE_MODE;
  } else {
    process.env.AUTH_USER_CACHE_MODE = originalMode;
  }
});

beforeEach(async () => {
  process.env.AUTH_USER_CACHE_MODE = 'on';
  values.clear();
  await mongoose.connection.dropDatabase();
});

/** Seeds a cached auth document for the user, named by its reverse index. */
function cacheUser(user: IUser): string {
  const userId = String(user._id);
  const docKey = `auth-user-doc:v2:${userId}`;
  values.set(`${AUTH_USER_DOC_BY_ID_PREFIX}:${userId}`, [docKey]);
  values.set(docKey, { version: 2, user: { _id: userId, favorites: user.favorites } });
  return docKey;
}

function expectEvicted(user: IUser, docKey: string) {
  expect(values.has(docKey)).toBe(false);
  expect(values.has(buildAuthUserDocEvictionFenceKey(String(user._id)))).toBe(true);
}

function expectCached(user: IUser, docKey: string) {
  expect(values.has(docKey)).toBe(true);
  expect(values.has(buildAuthUserDocEvictionFenceKey(String(user._id)))).toBe(false);
}

async function createAgent(id: string, author: mongoose.Types.ObjectId) {
  return methods.createAgent({ id, name: id, provider: 'test', model: 'test-model', author });
}

async function createUser(email: string, agentIds: string[]): Promise<IUser> {
  const user = await mongoose.models.User.create({
    email,
    provider: 'local',
    favorites: agentIds.map((agentId) => ({ agentId })),
  });
  return user.toObject() as IUser;
}

describe('agent favorite cleanup evicts cached auth users', () => {
  it('evicts every user that favorited an agent when the agent is deleted', async () => {
    await createAgent('agent_deleted', new mongoose.Types.ObjectId());
    const holder = await createUser('holder@example.com', ['agent_deleted']);
    const bystander = await createUser('bystander@example.com', ['agent_other']);
    const holderKey = cacheUser(holder);
    const bystanderKey = cacheUser(bystander);

    await methods.deleteAgent({ id: 'agent_deleted' });

    const stored = await mongoose.models.User.findById(holder._id).lean<IUser>();
    expect(stored?.favorites).toEqual([]);
    expectEvicted(holder, holderKey);
    expectCached(bystander, bystanderKey);
  });

  it("evicts the favorite holders of a deleted user's agents", async () => {
    const author = new mongoose.Types.ObjectId();
    await createAgent('agent_owned', author);
    const holder = await createUser('owned-holder@example.com', ['agent_owned']);
    const bystander = await createUser('owned-bystander@example.com', []);
    const holderKey = cacheUser(holder);
    const bystanderKey = cacheUser(bystander);

    await methods.deleteUserAgents(author.toString());

    const stored = await mongoose.models.User.findById(holder._id).lean<IUser>();
    expect(stored?.favorites).toEqual([]);
    expectEvicted(holder, holderKey);
    expectCached(bystander, bystanderKey);
  });

  it('evicts the users an agent is removed from after losing access', async () => {
    const agent = await createAgent('agent_revoked', new mongoose.Types.ObjectId());
    const revoked = await createUser('revoked@example.com', ['agent_revoked']);
    const kept = await createUser('kept@example.com', ['agent_revoked']);
    const revokedKey = cacheUser(revoked);
    const keptKey = cacheUser(kept);

    await methods.removeAgentFromUserFavorites(String(agent._id), [String(revoked._id)]);

    const stored = await mongoose.models.User.findById(revoked._id).lean<IUser>();
    expect(stored?.favorites).toEqual([]);
    expectEvicted(revoked, revokedKey);
    expectCached(kept, keptKey);
  });

  it('does not read favorite holders when the auth user cache is off', async () => {
    delete process.env.AUTH_USER_CACHE_MODE;
    await createAgent('agent_uncached', new mongoose.Types.ObjectId());
    const holder = await createUser('uncached@example.com', ['agent_uncached']);
    const holderKey = cacheUser(holder);
    const distinct = jest.spyOn(mongoose.models.User, 'distinct');

    await methods.deleteAgent({ id: 'agent_uncached' });

    expect(distinct).not.toHaveBeenCalled();
    distinct.mockRestore();
    expectCached(holder, holderKey);
  });
});

describe('agent action credential cleanup', () => {
  async function seed(id: string, actionId: string, author: mongoose.Types.ObjectId) {
    await createAgent(id, author);
    await mongoose.models.Action.create({
      agent_id: id,
      action_id: actionId,
      user: author,
      metadata: { domain: 'https://example.test' },
    });
    for (const type of ['oauth', 'oauth_refresh']) {
      await methods.createToken({
        userId: author,
        type,
        identifier: `${author}:${actionId}${type === 'oauth_refresh' ? ':refresh' : ''}`,
        token: 'fixture',
        expiresIn: 3600,
      });
    }
  }

  it('clears action documents and tokens when deleting an agent', async () => {
    const author = new mongoose.Types.ObjectId();
    await seed('agent_deleted', 'action_deleted', author);
    await seed('agent_kept', 'action_kept', author);
    await methods.deleteAgent({ id: 'agent_deleted' });
    expect(await mongoose.models.Action.countDocuments({ agent_id: 'agent_deleted' })).toBe(0);
    expect(await mongoose.models.Token.countDocuments({ identifier: /action_deleted/ })).toBe(0);
    expect(await mongoose.models.Token.countDocuments({ identifier: /action_kept/ })).toBe(2);
  });

  it("keeps another tenant's actions and tokens when deleting a same-ID agent", async () => {
    const author = new mongoose.Types.ObjectId();
    const shared = 'agent_shared';
    for (const tenantId of ['tenant-a', 'tenant-b']) {
      await mongoose.models.Agent.create({
        id: shared,
        tenantId,
        name: shared,
        author,
        provider: 'test',
        model: 'test-model',
      });
      await mongoose.models.Action.create({
        agent_id: shared,
        action_id: 'action_shared',
        tenantId,
        user: author,
        metadata: { domain: 'https://example.test' },
      });
      await mongoose.models.Token.create({
        userId: author,
        tenantId,
        type: 'oauth',
        identifier: `${author}:action_shared`,
        token: 'fixture',
        expiresAt: new Date(Date.now() + 3600000),
      });
    }
    await runAsSystem(() => methods.deleteAgent({ id: shared, tenantId: 'tenant-a' }));
    expect(
      await mongoose.models.Action.countDocuments({ agent_id: shared, tenantId: 'tenant-a' }),
    ).toBe(0);
    expect(
      await mongoose.models.Action.countDocuments({ agent_id: shared, tenantId: 'tenant-b' }),
    ).toBe(1);
    expect(
      await mongoose.models.Token.countDocuments({ tenantId: 'tenant-b', type: 'oauth' }),
    ).toBe(1);
  });

  it("keeps another tenant's actions during bulk owner erasure in system context", async () => {
    const owner = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    await mongoose.models.Agent.create([
      {
        id: 'agent_shared',
        tenantId: 'tenant-a',
        name: 'A',
        author: owner,
        provider: 'test',
        model: 'test-model',
      },
      {
        id: 'agent_shared',
        tenantId: 'tenant-b',
        name: 'B',
        author: other,
        provider: 'test',
        model: 'test-model',
      },
    ]);
    for (const tenantId of ['tenant-a', 'tenant-b']) {
      await mongoose.models.Action.create({
        agent_id: 'agent_shared',
        action_id: 'action_shared',
        tenantId,
        user: tenantId === 'tenant-a' ? owner : other,
        metadata: { domain: 'https://example.test' },
      });
      await mongoose.models.Token.create({
        userId: tenantId === 'tenant-a' ? owner : other,
        tenantId,
        type: 'oauth',
        identifier: `${owner}:action_shared`,
        token: 'fixture',
        expiresAt: new Date(Date.now() + 3600000),
      });
    }
    await runAsSystem(() => methods.deleteUserAgents(owner.toString()));
    expect(await mongoose.models.Action.countDocuments({ tenantId: 'tenant-a' })).toBe(0);
    expect(await mongoose.models.Action.countDocuments({ tenantId: 'tenant-b' })).toBe(1);
    expect(await mongoose.models.Token.countDocuments({ tenantId: 'tenant-a' })).toBe(0);
    expect(await mongoose.models.Token.countDocuments({ tenantId: 'tenant-b' })).toBe(1);
  });

  it('clears actions and tokens on bulk owner deletion', async () => {
    const author = new mongoose.Types.ObjectId();
    await seed('agent_owned', 'action_owned', author);
    await methods.deleteUserAgents(author.toString());
    expect(await mongoose.models.Action.countDocuments({ agent_id: 'agent_owned' })).toBe(0);
    expect(await mongoose.models.Token.countDocuments({ identifier: /action_owned/ })).toBe(0);
  });
});

describe('the secrets of an agent', () => {
  const secret = (agentId: string) => ({
    agentId,
    name: 'SHOP_TOKEN',
    value: 'sealed',
    hosts: ['api.example.com'],
  });
  const save = async (agentId: string) => {
    await methods.createAgentSecret({
      ...secret(agentId),
      uses: { coding: true },
      setBy: 'editor-1',
    });
    await methods.saveOwnAgentSecret({ ...secret(agentId), userId: 'person-1' });
  };
  const left = async () => {
    const { AgentSecret, OwnAgentSecret } = mongoose.models;
    return [await AgentSecret.distinct('agentId'), await OwnAgentSecret.distinct('agentId')];
  };

  it.each([
    ['the agent', () => methods.deleteAgent({ id: 'agent_kept_secrets' })],
    ['its author', (author: string) => methods.deleteUserAgents(author)],
  ])('go with %s, also what people saved for themselves', async (_, remove) => {
    const author = new mongoose.Types.ObjectId();
    await createAgent('agent_kept_secrets', author);
    await createAgent('agent_other', new mongoose.Types.ObjectId());
    await save('agent_kept_secrets');
    await save('agent_other');

    await remove(author.toString());

    await expect(left()).resolves.toEqual([['agent_other'], ['agent_other']]);
    await methods.deleteAgent({ id: 'agent_other' });
    await expect(left()).resolves.toEqual([[], []]);
  });
});
