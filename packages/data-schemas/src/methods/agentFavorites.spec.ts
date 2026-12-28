import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IAgent, IUser } from '~/types';
import { adjustAgentFavoriteCounts } from '~/utils/favorites';
import { tenantStorage } from '~/config/tenantContext';
import { createAgentMethods } from './agent';
import { createUserMethods } from './user';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let Agent: mongoose.Model<IAgent>;
let User: mongoose.Model<IUser>;
let users: ReturnType<typeof createUserMethods>;
let agents: ReturnType<typeof createAgentMethods>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createModels(mongoose);
  Agent = mongoose.models.Agent as mongoose.Model<IAgent>;
  User = mongoose.models.User as mongoose.Model<IUser>;
  users = createUserMethods(mongoose);
  agents = createAgentMethods(mongoose, {
    removeAllPermissions: async () => undefined,
    getActions: async () => [],
    getSoleOwnedResourceIds: async () => [],
    getUserPrincipals: async () => [],
    findAccessibleResources: async () => [],
  });
  await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

async function agentWith(options: { tenantId?: string; id?: string } = {}): Promise<IAgent> {
  return agents.createAgent({
    id: options.id ?? `agent_${uuidv4().slice(0, 12)}`,
    name: 'Counted',
    provider: 'openai',
    model: 'gpt-4',
    author: new mongoose.Types.ObjectId(),
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
  });
}

async function userIn(tenantId?: string): Promise<string> {
  const user = await User.create({
    name: `Fan ${uuidv4().slice(0, 8)}`,
    email: `fan-${uuidv4()}@example.com`,
    provider: 'local',
    ...(tenantId ? { tenantId } : {}),
  });
  return String(user._id);
}

/** What the counter says, read past its unselected default. */
async function stored(agent: IAgent): Promise<number | undefined> {
  const doc = await Agent.findOne({ _id: agent._id }, { favoriteCount: 1 }).lean();
  return doc?.favoriteCount;
}

async function editedAt(agent: IAgent): Promise<Date | undefined> {
  const doc = (await Agent.findById(agent._id).lean()) as (IAgent & { updatedAt?: Date }) | null;
  return doc?.updatedAt;
}

/** When the counter last rose, read past its unselected default. */
async function raisedAt(agent: IAgent): Promise<Date | undefined> {
  const doc = await Agent.findOne({ _id: agent._id }, { favoriteRaisedAt: 1 }).lean();
  return doc?.favoriteRaisedAt;
}

/** What the counter should say: the users whose favourites name the agent. */
async function holders(agent: IAgent): Promise<number> {
  return User.countDocuments({ tenantId: agent.tenantId ?? null, 'favorites.agentId': agent.id });
}

const favorite = (...ids: string[]) => ids.map((agentId) => ({ agentId }));

describe('agent favourite counts follow the favourites write paths', () => {
  describe('updateUser', () => {
    it('moves the count of each agent a favourites write adds or removes', async () => {
      const [a, b, c] = [await agentWith(), await agentWith(), await agentWith()];
      const user = await userIn();

      await users.updateUser(user, { favorites: favorite(a.id, b.id) });
      expect([await stored(a), await stored(b), await stored(c)]).toEqual([1, 1, 0]);

      await users.updateUser(user, { favorites: favorite(b.id, c.id) });
      expect([await stored(a), await stored(b), await stored(c)]).toEqual([0, 1, 1]);

      await users.updateUser(user, { favorites: [] });
      expect([await stored(a), await stored(b), await stored(c)]).toEqual([0, 0, 0]);
    });

    it('counts a user once however many times, and in whatever shape, they list an agent', async () => {
      const agent = await agentWith();
      const user = await userIn();

      await users.updateUser(user, {
        favorites: [
          { agentId: agent.id },
          { agentId: agent.id },
          { model: 'gpt-4', endpoint: 'openAI' },
          { spec: 'a-spec' },
        ],
      });

      expect(await stored(agent)).toBe(1);
      await users.updateUser(user, { favorites: favorite(agent.id) });
      expect(await stored(agent)).toBe(1);
    });

    it('moves nothing when a write repeats the favourites already held', async () => {
      const agent = await agentWith();
      const user = await userIn();
      await users.updateUser(user, { favorites: favorite(agent.id) });

      await users.updateUser(user, { favorites: favorite(agent.id) });
      await users.updateUser(user, { favorites: favorite(agent.id) });

      expect(await stored(agent)).toBe(1);
    });

    it('returns the updated user, and nothing for one that is not there', async () => {
      const agent = await agentWith();
      const user = await userIn();

      const updated = await users.updateUser(user, { favorites: favorite(agent.id) });
      expect(updated?.favorites).toEqual(favorite(agent.id));

      const missing = String(new mongoose.Types.ObjectId());
      expect(await users.updateUser(missing, { favorites: favorite(agent.id) })).toBeNull();
      expect(await stored(agent)).toBe(1);
    });

    it('moves nothing when the expected state no longer holds', async () => {
      const agent = await agentWith();
      const user = await userIn();

      const result = await users.updateUser(
        user,
        { favorites: favorite(agent.id) },
        { provider: 'google' },
      );

      expect(result).toBeNull();
      expect(await stored(agent)).toBe(0);
      expect((await User.findById(user).lean())?.favorites).toEqual([]);
    });

    it('does not touch updatedAt, so the recently edited order keeps its meaning', async () => {
      const agent = await agentWith();
      const before = await editedAt(agent);
      const user = await userIn();

      await users.updateUser(user, { favorites: favorite(agent.id) });
      await users.updateUser(user, { favorites: [] });

      expect(await editedAt(agent)).toEqual(before);
    });

    it('keeps the count of an agent with no counter absent rather than inventing one', async () => {
      const agent = await agentWith();
      await Agent.collection.updateOne({ _id: agent._id }, { $unset: { favoriteCount: '' } });
      const user = await userIn();

      await users.updateUser(user, { favorites: favorite(agent.id) });

      expect(await stored(agent)).toBeUndefined();
    });

    it('sums an add and a remove that finish out of order to the right total', async () => {
      const agent = await agentWith();

      // The removal's counter update lands before the add's, as two concurrent writes can.
      await adjustAgentFavoriteCounts(Agent, undefined, {
        before: new Set([agent.id]),
        after: new Set(),
      });
      expect(await stored(agent)).toBe(-1);
      await adjustAgentFavoriteCounts(Agent, undefined, {
        before: new Set(),
        after: new Set([agent.id]),
      });

      expect(await stored(agent)).toBe(0);
    });

    it('stamps when a count rises, and leaves the stamp alone when it falls', async () => {
      const agent = await agentWith();
      const [one, two] = [await userIn(), await userIn()];
      expect(await raisedAt(agent)).toBeUndefined();

      const before = Date.now();
      await users.updateUser(one, { favorites: favorite(agent.id) });
      const stamp = await raisedAt(agent);
      expect(stamp?.getTime()).toBeGreaterThanOrEqual(before);

      await users.updateUser(two, { favorites: favorite(agent.id) });
      const second = await raisedAt(agent);
      expect(second?.getTime()).toBeGreaterThanOrEqual(stamp!.getTime());

      await users.updateUser(one, { favorites: [] });
      await users.deleteUserById(two);
      expect(await stored(agent)).toBe(0);
      expect(await raisedAt(agent)).toEqual(second);
    });

    it('stamps nothing on an agent that has no counter', async () => {
      const agent = await agentWith();
      await Agent.collection.updateOne({ _id: agent._id }, { $unset: { favoriteCount: '' } });
      const fan = await userIn();

      await users.updateUser(fan, { favorites: favorite(agent.id) });

      expect(await raisedAt(agent)).toBeUndefined();
    });

    it('counts per tenant when agent ids repeat across tenants', async () => {
      const shared = `agent_shared_${uuidv4().slice(0, 8)}`;
      const inA = await agentWith({ id: shared, tenantId: 'tenant-a' });
      const inB = await agentWith({ id: shared, tenantId: 'tenant-b' });
      const fanA = await userIn('tenant-a');
      const fanB = await userIn('tenant-b');

      await users.updateUser(fanA, { favorites: favorite(shared) });
      expect([await stored(inA), await stored(inB)]).toEqual([1, 0]);

      await users.updateUser(fanB, { favorites: favorite(shared) });
      await users.updateUser(fanA, { favorites: [] });
      expect([await stored(inA), await stored(inB)]).toEqual([0, 1]);
    });

    it('counts a tenantless agent however it records having no tenant', async () => {
      const shapes = [{}, { tenantId: null }, { tenantId: '' }];
      const tenantless = [];
      for (const shape of shapes) {
        const agent = await agentWith();
        await Agent.collection.updateOne({ _id: agent._id }, { $set: shape });
        tenantless.push(agent);
      }
      const tenanted = await agentWith({ id: tenantless[0].id, tenantId: 'tenant-a' });
      const fan = await userIn();

      await users.updateUser(fan, {
        favorites: favorite(...tenantless.map((agent) => agent.id), tenanted.id),
      });

      for (const agent of [...tenantless, tenanted]) {
        expect(await stored(agent)).toBe(agent === tenanted ? 0 : 1);
      }
    });

    it('counts an agent that has no tenant for a user that has none', async () => {
      const tenantless = await agentWith();
      const tenanted = await agentWith({ id: tenantless.id, tenantId: 'tenant-a' });
      const fan = await userIn();

      await users.updateUser(fan, { favorites: favorite(tenantless.id) });

      expect([await stored(tenantless), await stored(tenanted)]).toEqual([1, 0]);
    });

    it('stays exact when many users favourite the same agent at once', async () => {
      const agent = await agentWith();
      const fans = await Promise.all(Array.from({ length: 25 }, () => userIn()));

      await Promise.all(
        fans.map((fan) => users.updateUser(fan, { favorites: favorite(agent.id) })),
      );
      expect(await stored(agent)).toBe(25);

      await Promise.all(fans.slice(0, 10).map((fan) => users.updateUser(fan, { favorites: [] })));
      expect(await stored(agent)).toBe(15);
      expect(await holders(agent)).toBe(15);
    });

    it('stays exact when one user writes their favourites several times at once', async () => {
      const [a, b] = [await agentWith(), await agentWith()];
      const fan = await userIn();
      const writes = [
        favorite(a.id),
        favorite(a.id, b.id),
        favorite(b.id),
        [],
        favorite(a.id),
        favorite(b.id, a.id),
        favorite(b.id),
        favorite(a.id),
      ];

      await Promise.all(writes.map((favorites) => users.updateUser(fan, { favorites })));

      expect(await stored(a)).toBe(await holders(a));
      expect(await stored(b)).toBe(await holders(b));
    });

    it('runs under the tenant of the request without leaving it', async () => {
      const agent = await agentWith({ tenantId: 'tenant-a' });
      const fan = await userIn('tenant-a');

      await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
        users.updateUser(fan, { favorites: favorite(agent.id) }),
      );

      expect(await stored(agent)).toBe(1);
    });
  });

  describe('when a counter update fails', () => {
    it('takes the agents out of the stored ranking so the sort counts from the users', async () => {
      const [a, b] = [await agentWith(), await agentWith()];
      const fan = await userIn();
      const failure = jest
        .spyOn(Agent, 'updateMany')
        .mockRejectedValueOnce(new Error('counter write failed'));

      await expect(users.updateUser(fan, { favorites: favorite(a.id) })).resolves.toMatchObject({
        favorites: favorite(a.id),
      });
      failure.mockRestore();

      expect(await stored(a)).toBeUndefined();
      expect(await stored(b)).toBe(0);
      const aggregate = jest.spyOn(User, 'aggregate');
      const page = await agents.getListAgentsByAccess({
        accessibleIds: [a._id, b._id] as mongoose.Types.ObjectId[],
        sort: 'popular',
      });
      expect(page.data.map((agent) => agent.id)).toEqual([a.id, b.id]);
      expect(aggregate).toHaveBeenCalled();
      aggregate.mockRestore();
    });

    it('fails the request when the counters cannot be taken out of the ranking either', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      const failure = new Error('database unavailable');
      const spy = jest.spyOn(Agent, 'updateMany').mockRejectedValue(failure);

      await expect(users.updateUser(fan, { favorites: favorite(agent.id) })).rejects.toBe(failure);
      spy.mockRestore();

      expect((await User.findById(fan).lean())?.favorites).toEqual(favorite(agent.id));
    });

    it('recovers the revoke path the same way', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });
      const failure = jest
        .spyOn(Agent, 'updateOne')
        .mockRejectedValueOnce(new Error('counter write failed'));

      await agents.removeAgentFromUserFavorites(String(agent._id), [fan]);
      failure.mockRestore();

      expect(await stored(agent)).toBeUndefined();
    });
  });

  describe('deleteUserById', () => {
    it('takes the deleted account off every agent it favourited', async () => {
      const [a, b] = [await agentWith(), await agentWith()];
      const leaver = await userIn();
      const stayer = await userIn();
      await users.updateUser(leaver, { favorites: favorite(a.id, b.id) });
      await users.updateUser(stayer, { favorites: favorite(a.id) });

      await users.deleteUserById(leaver);

      expect([await stored(a), await stored(b)]).toEqual([1, 0]);
    });

    it('subtracts what the account held when it was deleted, not when cleanup began', async () => {
      const [a, b] = [await agentWith(), await agentWith()];
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(a.id) });
      const grants = mongoose.models.ToolApprovalGrant;
      const original = grants.deleteMany.bind(grants);
      const cleanup = jest
        .spyOn(grants, 'deleteMany')
        .mockImplementationOnce(((...args: Parameters<typeof original>) =>
          users
            .updateUser(fan, { favorites: favorite(b.id) })
            .then(() => original(...args))) as unknown as typeof grants.deleteMany);

      await users.deleteUserById(fan);
      cleanup.mockRestore();

      expect([await stored(a), await stored(b)]).toEqual([0, 0]);
    });

    it('reports the account deleted when the favorite counts cannot be updated', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });
      jest.spyOn(mongoose.models.Agent, 'updateMany').mockRejectedValue(new Error('unavailable'));

      await expect(users.deleteUserById(fan)).resolves.toMatchObject({ deletedCount: 1 });
      expect(await mongoose.models.User.findById(fan)).toBeNull();
    });

    it('moves nothing for an account that does not exist', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });

      await users.deleteUserById(String(new mongoose.Types.ObjectId()));

      expect(await stored(agent)).toBe(1);
    });

    it('moves nothing when the deletion fence refuses the delete', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });

      const result = await users.deleteUserById(fan, {
        startedAt: new Date(),
        attemptId: uuidv4(),
      });

      expect(result.deletedCount).toBe(0);
      expect(await stored(agent)).toBe(1);
    });
  });

  describe('removeAgentFromUserFavorites', () => {
    it('lowers the count by the users the cleanup actually unpinned it from', async () => {
      const agent = await agentWith();
      const [one, two, three] = [await userIn(), await userIn(), await userIn()];
      for (const fan of [one, two, three]) {
        await users.updateUser(fan, { favorites: favorite(agent.id) });
      }
      const bystander = await userIn();

      await agents.removeAgentFromUserFavorites(String(agent._id), [one, two, bystander]);

      expect(await stored(agent)).toBe(1);
      expect(await holders(agent)).toBe(1);
    });

    it('lets a counter that was already short go negative, which the popular sort will not rank by', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });
      await Agent.collection.updateOne({ _id: agent._id }, { $set: { favoriteCount: 0 } });

      await agents.removeAgentFromUserFavorites(String(agent._id), [fan]);

      expect(await stored(agent)).toBe(-1);
      const aggregate = jest.spyOn(User, 'aggregate');
      await agents.getListAgentsByAccess({
        accessibleIds: [agent._id as mongoose.Types.ObjectId],
        sort: 'popular',
      });
      expect(aggregate).toHaveBeenCalled();
      aggregate.mockRestore();
    });
  });

  describe('the counter stays internal', () => {
    it('is stored on a new agent but absent from what creating, reading and updating return', async () => {
      const created = await agentWith();
      expect(created).not.toHaveProperty('favoriteCount');
      expect(await stored(created)).toBe(0);

      const read = await agents.getAgent({ id: created.id });
      const updated = await agents.updateAgent({ id: created.id }, { name: 'Renamed' });
      for (const agent of [read, updated]) {
        expect(agent).not.toHaveProperty('favoriteCount');
        expect(agent).not.toHaveProperty('favoriteRaisedAt');
      }
      expect(await stored(created)).toBe(0);
    });

    it('is not given to an agent that lacks it by writing a whole replacement document', async () => {
      const agent = await agentWith();
      await Agent.collection.updateOne({ _id: agent._id }, { $unset: { favoriteCount: '' } });

      await Agent.replaceOne(
        { _id: agent._id },
        {
          id: agent.id,
          name: 'Replaced',
          provider: 'openai',
          model: 'gpt-4',
          author: agent.author,
        },
        { timestamps: false },
      );

      expect(await stored(agent)).toBeUndefined();
    });

    it('keeps the count and its rise stamp when an update is rolled back after its code environment is lost', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await users.updateUser(fan, { favorites: favorite(agent.id) });
      const count = await stored(agent);
      const stamp = await raisedAt(agent);
      expect(stamp).toBeDefined();
      const environmentId = `environment_${uuidv4()}`;
      const CodeEnvironment = mongoose.models.CodeEnvironment;
      await CodeEnvironment.create({
        environmentId,
        name: 'Rollback environment',
        type: 'attached',
        baseURL: 'https://code.example.com',
        controlPlaneId: 'shared-code-api',
        createdBy: new mongoose.Types.ObjectId(),
      });
      /** Only the lease renewal timer is faked, so the loss is reached without waiting 40 s. */
      jest.useFakeTimers({
        doNotFake: [
          'Date',
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setTimeout',
          'clearTimeout',
        ],
      });
      const original = Agent.findOneAndUpdate.bind(Agent);
      const write = jest.spyOn(Agent, 'findOneAndUpdate').mockImplementationOnce(((
        ...args: Parameters<typeof original>
      ) => ({
        lean: async () => {
          await CodeEnvironment.updateOne(
            { environmentId },
            { $set: { deletionStartedAt: new Date() } },
          );
          jest.advanceTimersByTime(60_000);
          await new Promise((resolve) => setImmediate(resolve));
          return original(...args).lean();
        },
      })) as never);

      try {
        await expect(
          agents.updateAgent(
            { id: agent.id },
            { name: 'Changed', code_environment_id: environmentId },
          ),
        ).rejects.toMatchObject({ name: 'CodeEnvironmentReferenceError' });
      } finally {
        write.mockRestore();
        jest.useRealTimers();
      }

      expect((await Agent.findOne({ id: agent.id }).lean())?.name).toBe('Counted');
      expect(await stored(agent)).toBe(count);
      expect(await raisedAt(agent)).toEqual(stamp);
    });

    it('is left out of version snapshots, so reverting an agent never rewinds it', async () => {
      const agent = await agentWith();
      const fan = await userIn();
      await agents.updateAgent({ id: agent.id }, { name: 'Second' });
      await users.updateUser(fan, { favorites: favorite(agent.id) });
      await agents.updateAgent({ id: agent.id }, { name: 'Third' });

      const versions = (await agents.getAgentVersions({ id: agent.id })) ?? [];
      for (const version of versions) {
        expect(version).not.toHaveProperty('favoriteCount');
      }
      await agents.revertAgentVersion({ id: agent.id }, 0);

      expect(await stored(agent)).toBe(1);
    });
  });
});
