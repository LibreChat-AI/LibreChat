import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage, runAsSystem } from '@librechat/data-schemas';
import type { TAgentCategoriesConfig } from 'librechat-data-provider';
import { listAgentCategories } from './categories';

const BUILT_IN = ['general', 'hr', 'rd', 'finance', 'it', 'sales', 'aftersales'];

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
/** The agents each user can open. */
let access: Record<string, string[]>;

async function addAgent(owner: string, category: string) {
  const agent = await mongoose.models.Agent.create({
    id: `agent_${category}_${owner}`,
    name: category,
    provider: 'openAI',
    model: 'gpt-4o',
    author: new mongoose.Types.ObjectId(),
    category,
  });
  access[owner] = [...(access[owner] ?? []), String(agent._id)];
}

const list = (user: string, config?: TAgentCategoriesConfig) =>
  listAgentCategories({ id: user }, config, {
    hasCapability: async ({ id }) => id === 'manager',
    findAccessibleResources: async ({ userId }) => access[userId] ?? [],
    getCategoriesWithCounts: methods.getCategoriesWithCounts,
    countAgentCategories: methods.countAgentCategories,
    countPromotedAgents: methods.countPromotedAgents,
  });

const values = async (user: string, config?: TAgentCategoriesConfig) =>
  (await list(user, config)).map(({ value }) => value);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  access = {};
  await Promise.all([
    mongoose.models.Agent.deleteMany({}),
    mongoose.models.AgentCategory.deleteMany({}),
  ]);
  await runAsSystem(() => methods.ensureDefaultCategories());
});

describe('listAgentCategories', () => {
  it('returns the stored categories alone without a config', async () => {
    await addAgent('ann', 'Education');

    expect(await values('ann')).toEqual([...BUILT_IN, 'all']);
  });

  it('adds configured categories after the built-in ones and changes a built-in in place', async () => {
    const result = await list('ann', {
      list: [
        { value: 'Education', description: 'Teaching agents' },
        { value: 'education', label: 'Duplicate' },
        { value: 'HR', label: 'People' },
        { value: 'legal', label: 'com_custom_legal' },
      ],
    });

    expect(result.map(({ value }) => value)).toEqual([...BUILT_IN, 'Education', 'legal', 'all']);
    expect(result).toEqual(
      expect.arrayContaining([
        { value: 'Education', label: 'Education', description: 'Teaching agents', count: 0 },
        {
          value: 'hr',
          label: 'People',
          description: 'com_agents_category_hr_description',
          count: 0,
        },
        { value: 'legal', label: 'com_custom_legal', description: '', count: 0 },
      ]),
    );
  });

  it('keeps an unlisted category only for users who can open an agent that uses it', async () => {
    await addAgent('ann', 'Education');
    await addAgent('ann', 'hr');
    await addAgent('bob', 'sales');
    const config = { enableDefaultCategories: false, list: [{ value: 'legal' }] };

    expect(await values('ann', config)).toEqual(['general', 'legal', 'Education', 'hr', 'all']);
    expect(await values('bob', config)).toEqual(['general', 'legal', 'sales', 'all']);
    expect(await values('stranger', config)).toEqual(['general', 'legal', 'all']);
    expect(await mongoose.models.Agent.countDocuments({ category: 'Education' })).toBe(1);
  });

  it('keeps an unlisted category for a user who may manage all agents', async () => {
    await addAgent('ann', 'Education');
    const config = { enableDefaultCategories: false, list: [{ value: 'legal' }] };

    expect(await values('manager', config)).toEqual(['general', 'legal', 'Education', 'all']);
    expect(await values('stranger', config)).toEqual(['general', 'legal', 'all']);
  });

  it('offers a tenant the built-in categories and still hides them when turned off', async () => {
    const inTenant = (config?: TAgentCategoriesConfig) =>
      tenantStorage.run({ tenantId: 'tenant-a' }, () => values('ann', config));

    expect(await inTenant()).toEqual([...BUILT_IN, 'all']);
    expect(await inTenant({ list: [{ value: 'legal' }] })).toEqual([...BUILT_IN, 'legal', 'all']);
    expect(await inTenant({ enableDefaultCategories: false, list: [{ value: 'legal' }] })).toEqual([
      'general',
      'legal',
      'all',
    ]);
  });
});
