import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  CacheKeys,
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { CacheStore, IAclEntry, IAgent, IUser } from '~/types';
import { createAgentMethods, AgentSortCursorError } from './agent';
import { createModels } from '~/models';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let Agent: mongoose.Model<IAgent>;
let User: mongoose.Model<IUser>;
let AclEntry: mongoose.Model<IAclEntry>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createModels(mongoose);
  Agent = mongoose.models.Agent as mongoose.Model<IAgent>;
  User = mongoose.models.User as mongoose.Model<IUser>;
  AclEntry = mongoose.models.AclEntry as mongoose.Model<IAclEntry>;
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  jest.clearAllMocks();
});

/** A cache namespace that stores what Keyv would: JSON, so nothing is shared by reference. */
function memoryStore() {
  const entries = new Map<string, string>();
  return {
    entries,
    get: jest.fn(async (key: string) => {
      const raw = entries.get(key);
      return raw === undefined ? undefined : JSON.parse(raw);
    }),
    set: jest.fn(async (key: string, value: unknown) => {
      entries.set(key, JSON.stringify(value));
      return true;
    }),
    delete: jest.fn(async (key: string) => entries.delete(key)),
  };
}

function methodsWith(store?: CacheStore, authorOrder?: { maxIds?: number }) {
  return createAgentMethods(mongoose, {
    removeAllPermissions: async () => undefined,
    getActions: async () => [],
    getSoleOwnedResourceIds: async () => [],
    getUserPrincipals: async () => [],
    findAccessibleResources: async () => [],
    ...(store
      ? {
          getCache: (key: string) => (key === CacheKeys.AGENT_AUTHOR_ORDER ? store : undefined),
        }
      : {}),
    ...(authorOrder ? { authorOrder } : {}),
  });
}

const plain = methodsWith();

async function agentBy(name: string, contact?: string): Promise<IAgent> {
  return plain.createAgent({
    id: `agent_${uuidv4().slice(0, 12)}`,
    name,
    provider: 'openai',
    model: 'gpt-4',
    author: new mongoose.Types.ObjectId(),
    ...(contact === undefined ? {} : { support_contact: { name: contact, email: '' } }),
  });
}

/** An agent without a support contact, owned by a user the author sort resolves through the ACL. */
async function agentOwnedBy(name: string, owner: string, grantOwnership = true): Promise<IAgent> {
  const user = await User.create({
    name: owner,
    email: `${uuidv4()}@example.com`,
    provider: 'local',
  });
  const agent = await plain.createAgent({
    id: `agent_${uuidv4().slice(0, 12)}`,
    name,
    provider: 'openai',
    model: 'gpt-4',
    author: user._id,
  });
  if (grantOwnership) {
    await AclEntry.create({
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId: user._id,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      permBits:
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
      grantedBy: user._id,
    });
  }
  return agent;
}

/** A marketplace with every way an author name is resolved, ties and non-ASCII names included. */
async function seedMarketplace(): Promise<IAgent[]> {
  return [
    await agentBy('Carol agent', 'Carol'),
    await agentBy('Alice agent', 'alice'),
    await agentBy('Bob agent', 'Bob'),
    await agentBy('Second bob agent', 'bob'),
    await agentBy('Emile upper', 'Émile'),
    await agentBy('Emile lower', 'émile'),
    await agentBy('Emoji agent', '😀 Smile'),
    await agentOwnedBy('Dave agent', 'Dave'),
    await agentOwnedBy('Erin agent', 'Erin', false),
    await agentBy('Orphan agent'),
  ];
}

type Methods = ReturnType<typeof methodsWith>;
type Page = Awaited<ReturnType<Methods['getListAgentsByAccess']>>;

const idsOf = (agents: IAgent[]) => agents.map((agent) => agent._id as mongoose.Types.ObjectId);

async function walk(
  methods: Methods,
  accessibleIds: mongoose.Types.ObjectId[],
  limit: number,
  otherParams: Record<string, unknown> = {},
): Promise<Page[]> {
  const pages: Page[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 50; guard++) {
    const page: Page = await methods.getListAgentsByAccess({
      accessibleIds,
      otherParams,
      sort: 'author',
      limit,
      after,
    });
    pages.push(page);
    if (!page.has_more) {
      break;
    }
    after = page.after;
  }
  return pages;
}

const shape = (pages: Page[]) =>
  pages.map((page) => ({
    has_more: page.has_more,
    rows: page.data.map((row) => ({
      id: row.id,
      owner_contact: row.owner_contact,
      resolved: row._ownerContactResolved,
    })),
  }));

describe('author sort over a cached order', () => {
  it('serves every page exactly as the pipeline that resolves everything would', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();

    const cached = await walk(methodsWith(store), idsOf(agents), 3);
    const plainWalk = await walk(plain, idsOf(agents), 3);

    // The cursors resume at the same boundary; the cached ones also name the order that served them.
    const boundaryOf = (cursor: string | null) =>
      cursor == null ? null : JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')).boundary;

    expect(cached).toHaveLength(4);
    expect(shape(cached)).toEqual(shape(plainWalk));
    expect(cached.flatMap((page) => page.data.map((row) => row.id))).toHaveLength(agents.length);
    expect(cached.map((page) => [page.first_id, page.last_id, boundaryOf(page.after)])).toEqual(
      plainWalk.map((page) => [page.first_id, page.last_id, boundaryOf(page.after)]),
    );
  });

  it('builds the order once per walk and only resolves one page of authors afterwards', async () => {
    const agents = await seedMarketplace();
    const aggregate = jest.spyOn(Agent, 'aggregate');
    const methods = methodsWith(memoryStore());
    const callsPerPage: number[] = [];
    const pageSizes: number[] = [];

    let after: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      aggregate.mockClear();
      const page: Page = await methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 3,
        after,
      });
      callsPerPage.push(aggregate.mock.calls.length);
      const [match] = aggregate.mock.calls[aggregate.mock.calls.length - 1][0] as unknown as Array<{
        $match: { $and: Array<{ _id?: { $in: unknown[] } }> };
      }>;
      pageSizes.push(match.$match.$and[1]._id?.$in.length ?? Number.POSITIVE_INFINITY);
      if (!page.has_more) {
        break;
      }
      after = page.after;
    }
    aggregate.mockRestore();

    // The first page builds the order and reads its own page; the rest read one page each.
    expect(callsPerPage).toEqual([2, 1, 1, 1]);
    expect(Math.max(...pageSizes)).toBeLessThanOrEqual(3);
  });

  it('starts every walk from the database, so a rename shows in the next walk', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const before = await walk(methods, idsOf(agents), 4);
    const orphan = agents[agents.length - 1];

    await Agent.updateOne({ _id: orphan._id }, { $set: { support_contact: { name: 'Aaron' } } });
    const after = await walk(methods, idsOf(agents), 4);

    expect(before.flatMap((page) => page.data.map((row) => row.id)).pop()).toBe(orphan.id);
    expect(after.flatMap((page) => page.data.map((row) => row.id))[0]).toBe(orphan.id);
    expect(store.set).toHaveBeenCalledTimes(2);
  });

  it('keeps a walk that is under way in the order it began with', async () => {
    const agents = await seedMarketplace();
    const methods = methodsWith(memoryStore());
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const served = new Set(first.data.map((row) => row.id));
    const unserved = agents.filter((agent) => !served.has(agent.id));
    const mover = unserved[unserved.length - 1];

    // Renamed so that it now sorts before everything already served.
    await Agent.updateOne({ _id: mover._id }, { $set: { support_contact: { name: '0 first' } } });
    const rest: string[] = [];
    let after = first.after;
    while (after) {
      const page: Page = await methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 3,
        after,
      });
      rest.push(...page.data.map((row) => row.id as string));
      after = page.has_more ? page.after : null;
    }

    expect([...served, ...rest].sort()).toEqual(agents.map((agent) => agent.id).sort());
    expect(rest.filter((id) => id === mover.id)).toHaveLength(1);
  });

  it('resumes by the cursor when the store has lost the order, without building another', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    store.entries.clear();

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
    expect(store.entries.size).toBe(0);
    expect(store.set).toHaveBeenCalledTimes(1);
  });

  it('serves a boundary agent that was renamed after the order was lost from the cursor', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const boundary = first.data[first.data.length - 1];
    if (typeof boundary.id !== 'string') throw new Error('Expected a boundary agent ID');
    // Renamed so that a rebuilt order would place it near the end and resume past everyone else.
    await Agent.updateOne({ id: boundary.id }, { $set: { support_contact: { name: 'zzz last' } } });
    store.entries.clear();

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
    expect(second.data).toHaveLength(3);
  });

  it('keeps a walk in its own order while another walk builds a different one', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const original = (await walk(plain, idsOf(agents), 3)).flatMap((page) =>
      page.data.map((row) => row.id as string),
    );
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    // Renamed so that it now sorts before everyone, though the walk has not served it yet.
    await Agent.updateOne(
      { _id: agents[0]._id },
      { $set: { support_contact: { name: '0 first' } } },
    );
    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    // Another viewer starts the same list from the renamed data, which builds a different order.
    const other = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });

    const aggregate = jest.spyOn(Agent, 'aggregate');
    const rest: string[] = [];
    let pages = 0;
    let after = second.has_more ? second.after : null;
    while (after) {
      const page: Page = await methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 3,
        after,
      });
      pages++;
      rest.push(...page.data.map((row) => row.id as string));
      after = page.has_more ? page.after : null;
    }
    const calls = aggregate.mock.calls.length;
    aggregate.mockRestore();

    const served = [...first.data, ...second.data].map((row) => row.id as string);
    // Each agent once and in the order the walk began with, none served again.
    expect([...served, ...rest]).toEqual(original);
    expect(other.data[0].id).toBe(agents[0].id);
    expect(calls).toBe(pages);
    const [stored] = [...store.entries.values()].map((raw) => JSON.parse(raw));
    expect(stored.orders).toHaveLength(2);
  });

  it('resumes by the cursor once newer orders have pushed its own out', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    // Three walks that each begin from different data hold three newer orders than the first.
    for (const name of ['0 first', 'b0', 'dz']) {
      await Agent.updateOne({ _id: agents[0]._id }, { $set: { support_contact: { name } } });
      await methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 3,
      });
    }
    const [stored] = [...store.entries.values()].map((raw) => JSON.parse(raw));

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(stored.orders).toHaveLength(3);
    expect(shape([second])).toEqual(shape([expected]));
    expect(second.data).toHaveLength(3);
  });

  it('holds one order for walks that read the same data', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    await methods.getListAgentsByAccess({ accessibleIds: idsOf(agents), sort: 'author', limit: 3 });
    const aggregate = jest.spyOn(Agent, 'aggregate');

    await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const calls = aggregate.mock.calls.length;
    aggregate.mockRestore();

    const [stored] = [...store.entries.values()].map((raw) => JSON.parse(raw));
    expect(calls).toBe(1);
    expect(store.entries.size).toBe(1);
    expect(stored.orders).toHaveLength(1);
    expect(store.set).toHaveBeenCalledTimes(2);
  });

  it('names the order that served a page in its cursor, and only then', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const decode = (cursor: string | null) =>
      JSON.parse(Buffer.from(cursor ?? '', 'base64').toString('utf8'));

    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const [held] = [...store.entries.values()].map((stored) => JSON.parse(stored).orders[0]);
    const stateless = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    store.entries.clear();
    const resumed = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(held.id).toMatch(/^[0-9a-f]{16}$/);
    expect(decode(first.after).order).toBe(held.id);
    expect(decode(stateless.after).order).toBeUndefined();
    expect(decode(resumed.after).order).toBeUndefined();
  });

  it('continues a walk the uncached pipeline began without reading the store', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const first = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });

    const second = await methodsWith(store).getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it.each([
    ['an order that is not held', 'f'.repeat(16)],
    ['a value that is not a fingerprint', 'not-a-fingerprint'],
    ['a value of another type', 42],
  ])('serves a cursor naming %s from the cursor itself', async (_label, order) => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(first.after ?? '', 'base64').toString('utf8')),
        order,
      }),
    ).toString('base64');

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: forged,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
    expect(store.set).toHaveBeenCalledTimes(1);
  });

  it('falls back to resolving authors when the store fails', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    store.get.mockRejectedValue(new Error('cache unavailable'));
    store.set.mockRejectedValue(new Error('cache unavailable'));

    const cached = await walk(methodsWith(store), idsOf(agents), 4);
    const plainWalk = await walk(plain, idsOf(agents), 4);

    expect(shape(cached)).toEqual(shape(plainWalk));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Author order cache'),
      expect.any(Error),
    );
  });

  it.each([
    ['a record of another version', (id: string) => ({ v: 2, orders: [{ id, ids: '' }] })],
    ['ids that are not whole', (id: string) => ({ v: 1, orders: [{ id, ids: 'abc' }] })],
    ['an order without a fingerprint', () => ({ v: 1, orders: [{ ids: '' }] })],
    [
      'an order with another fingerprint',
      () => ({ v: 1, orders: [{ id: 'f'.repeat(16), ids: '' }] }),
    ],
    ['orders that are not a list', () => ({ v: 1, orders: 'oops' })],
    ['a value that is not a record', () => 'oops'],
  ])('treats %s as a miss', async (_label, stored) => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const [key] = [...store.entries.keys()];
    const { orders } = JSON.parse(store.entries.get(key) ?? '{}');
    store.entries.set(key, JSON.stringify(stored(orders[0].id)));

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
  });

  it('resumes by the cursor when its agent has left the scope', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const boundary = first.data[first.data.length - 1].id;
    if (typeof boundary !== 'string') throw new Error('Expected a boundary agent ID');
    await Agent.deleteOne({ id: boundary });
    store.entries.clear();

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect(shape([second])).toEqual(shape([expected]));
    expect(second.data.length).toBeGreaterThan(0);
  });

  it('leaves out agents that were deleted since the order was built', async () => {
    const agents = await seedMarketplace();
    const methods = methodsWith(memoryStore());
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    const served = new Set(first.data.map((row) => row.id));
    const gone = agents.filter((agent) => !served.has(agent.id)).slice(0, 2);
    await Agent.deleteMany({ _id: { $in: gone.map((agent) => agent._id) } });

    const seen = [...served];
    let after = first.after;
    while (after) {
      const page: Page = await methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 3,
        after,
      });
      seen.push(...page.data.map((row) => row.id as string));
      after = page.has_more ? page.after : null;
    }

    expect(seen.sort()).toEqual(
      agents
        .filter((agent) => !gone.includes(agent))
        .map((agent) => agent.id)
        .sort(),
    );
  });

  it('moves past a window in which everything has gone', async () => {
    const agents = await seedMarketplace();
    const methods = methodsWith(memoryStore());
    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 2,
    });
    const served = new Set(first.data.map((row) => row.id));
    const unserved = agents.filter((agent) => !served.has(agent.id));
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 2,
      after: first.after,
    });
    // Delete the two agents the next page would have returned, and the two after them.
    const doomed = new Set(
      [...expected.data.map((row) => row.id as string), ...unserved.map((a) => a.id)].slice(0, 2),
    );
    await Agent.deleteMany({ id: { $in: [...doomed] } });

    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 2,
      after: first.after,
    });
    const stateless = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 2,
      after: first.after,
    });

    expect(second.data.map((row) => row.id)).toEqual(stateless.data.map((row) => row.id));
    expect(second.data.length).toBeGreaterThan(0);
  });

  it('gives each scope its own order and never lists an agent outside the viewer scope', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const mine = agents.slice(0, 6);
    const theirs = agents.slice(4);

    const first = await walk(methods, idsOf(mine), 2);
    const second = await walk(methods, idsOf(theirs), 2);
    const reordered = await walk(methods, idsOf(mine).reverse(), 2);

    const idsFor = (pages: Page[]) => pages.flatMap((page) => page.data.map((row) => row.id));
    expect(new Set(idsFor(first))).toEqual(new Set(mine.map((agent) => agent.id)));
    expect(new Set(idsFor(second))).toEqual(new Set(theirs.map((agent) => agent.id)));
    expect(idsFor(reordered)).toEqual(idsFor(first));
    // Two scopes, and the same accessible ids in another order share one.
    expect(store.entries.size).toBe(2);
    for (const stored of store.entries.values()) {
      const { orders } = JSON.parse(stored);
      expect(orders).toHaveLength(1);
      expect(orders[0].ids.length / 24).toBeLessThanOrEqual(6);
    }
  });

  it('keys the order by the filter as well as by the agents', async () => {
    const agents = await seedMarketplace();
    await Agent.updateOne({ _id: agents[0]._id }, { $set: { category: 'featured' } });
    const store = memoryStore();
    const methods = methodsWith(store);

    const featured = await walk(methods, idsOf(agents), 5, { category: 'featured' });
    const general = await walk(methods, idsOf(agents), 5, { category: 'general' });
    const searched = await walk(methods, idsOf(agents), 5, {
      $or: [{ name: /e/i }, { description: /e/i }],
    });

    expect(featured.flatMap((page) => page.data)).toHaveLength(1);
    expect(general.flatMap((page) => page.data)).toHaveLength(agents.length - 1);
    expect(searched.flatMap((page) => page.data)).toHaveLength(agents.length);
    expect(store.entries.size).toBe(3);
  });

  it('keys the order by tenant when a manager lists a whole tenant', async () => {
    await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);

    await methods.getListAgentsByAccess({
      accessibleIds: null,
      tenantId: 'tenant-a',
      sort: 'author',
      limit: 3,
    });
    await methods.getListAgentsByAccess({
      accessibleIds: null,
      tenantId: 'tenant-b',
      sort: 'author',
      limit: 3,
    });

    expect(store.entries.size).toBe(2);
  });

  it('does not touch the store for an unpaginated list', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();

    const all = await methodsWith(store).getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: null,
    });

    expect(all.data).toHaveLength(agents.length);
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('leaves a scope too large to hold uncached and walks it as it always did', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store, { maxIds: 3 });
    const aggregate = jest.spyOn(Agent, 'aggregate');

    const first = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
    });
    aggregate.mockClear();
    const second = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });
    const callsForSecondPage = aggregate.mock.calls.length;
    aggregate.mockClear();
    await methods.getListAgentsByAccess({ accessibleIds: idsOf(agents), sort: 'author', limit: 3 });
    const callsForNextWalk = aggregate.mock.calls.length;
    aggregate.mockRestore();
    const expected = await plain.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 3,
      after: first.after,
    });

    expect([...store.entries.values()].map((stored) => JSON.parse(stored))).toEqual([
      { v: 1, oversize: true },
    ]);
    expect(callsForSecondPage).toBe(1);
    // The mark holds until it expires, so a new walk does not build the order again to find out.
    expect(callsForNextWalk).toBe(1);
    expect(shape([second])).toEqual(shape([expected]));
  });

  it('still refuses a cursor that names another ordering', async () => {
    const agents = await seedMarketplace();
    const store = memoryStore();
    const methods = methodsWith(store);
    const popular = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'popular',
      limit: 2,
    });

    await expect(
      methods.getListAgentsByAccess({
        accessibleIds: idsOf(agents),
        sort: 'author',
        limit: 2,
        after: popular.after,
      }),
    ).rejects.toBeInstanceOf(AgentSortCursorError);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('returns an empty page, not an error, once the walk is past the last agent', async () => {
    const agents = await seedMarketplace();
    const methods = methodsWith(memoryStore());
    const pages = await walk(methods, idsOf(agents), 4);
    const last = pages[pages.length - 1];
    const lastRow = last.data[last.data.length - 1];
    const cursor = Buffer.from(
      JSON.stringify({
        sort: 'author',
        version: 2,
        boundary: { primary: '\u{10ffff}', secondary: String(lastRow._id) },
      }),
    ).toString('base64');

    const past = await methods.getListAgentsByAccess({
      accessibleIds: idsOf(agents),
      sort: 'author',
      limit: 4,
      after: cursor,
    });

    expect(past.data).toEqual([]);
    expect(past.has_more).toBe(false);
    expect(past.after).toBeNull();
  });
});
