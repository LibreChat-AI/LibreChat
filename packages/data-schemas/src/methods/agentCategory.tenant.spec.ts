import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IAgentCategory } from '..';
import { createAgentCategoryMethods, defaultAgentCategories } from './agentCategory';
import { runAsSystem, tenantStorage } from '../config/tenantContext';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT_A = 'tenant-aaaaaaaaaaaaaaaaaaaa';
const TENANT_B = 'tenant-bbbbbbbbbbbbbbbbbbbb';

let mongoServer: MongoMemoryServer;
let AgentCategory: mongoose.Model<IAgentCategory>;
let methods: ReturnType<typeof createAgentCategoryMethods>;

function runAs<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ tenantId }, fn);
}

async function seedCategory(tenantId: string, value: string): Promise<void> {
  await runAs(tenantId, async () => {
    await new AgentCategory({ value, label: value, isActive: true }).save();
  });
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  AgentCategory = mongoose.models.AgentCategory as mongoose.Model<IAgentCategory>;
  methods = createAgentCategoryMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await AgentCategory.deleteMany({});
});

describe('getActiveCategories is scoped to the active tenant', () => {
  it('returns only the current tenant category values', async () => {
    await seedCategory(TENANT_A, 'alpha');
    await seedCategory(TENANT_B, 'beta');

    const aCategories = await runAs(TENANT_A, () => methods.getActiveCategories());
    expect(aCategories.map((category) => category.value)).toEqual(['alpha']);

    const bCategories = await runAs(TENANT_B, () => methods.getActiveCategories());
    expect(bCategories.map((category) => category.value)).toEqual(['beta']);
  });
});

describe('built-in categories in a tenant', () => {
  const builtIns = defaultAgentCategories.map(({ value }) => value);
  const listed = async (tenantId: string) =>
    (await runAs(tenantId, () => methods.getCategoriesWithCounts())).map(({ value }) => value);

  beforeEach(async () => {
    await runAsSystem(() => methods.ensureDefaultCategories());
  });

  it('lists them for a tenant that holds no category, without writing any', async () => {
    const stored = await runAsSystem(async () => await AgentCategory.countDocuments({}));

    expect(await listed(TENANT_A)).toEqual(builtIns);
    expect(await runAsSystem(async () => await AgentCategory.countDocuments({}))).toBe(stored);
  });

  it('keeps what a tenant changed, hid or added, and shows it to that tenant alone', async () => {
    await runAs(TENANT_A, async () => {
      await AgentCategory.create([
        { value: 'hr', label: 'hr', isActive: false },
        { value: 'it', label: 'Helpdesk', order: 4 },
        { value: 'legal', label: 'Legal', order: 10, custom: true },
      ]);
    });

    const categories = await runAs(TENANT_A, () => methods.getCategoriesWithCounts());

    expect(categories.map(({ value }) => value)).toEqual([
      ...builtIns.filter((value) => value !== 'hr'),
      'legal',
    ]);
    expect(categories.find(({ value }) => value === 'it')?.label).toBe('Helpdesk');
    expect(await listed(TENANT_B)).toEqual(builtIns);
  });

  it('leaves a tenant row as it is when the built-in categories are seeded', async () => {
    await runAsSystem(async () => await AgentCategory.deleteMany({}));
    await seedCategory(TENANT_A, 'hr');

    await runAsSystem(() => methods.ensureDefaultCategories());

    const categories = await runAs(TENANT_A, () => methods.getCategoriesWithCounts());
    expect(categories.find(({ value }) => value === 'hr')?.label).toBe('hr');
    expect(
      await runAsSystem(
        async () => await AgentCategory.countDocuments({ tenantId: { $exists: false } }),
      ),
    ).toBe(builtIns.length);
  });
});
