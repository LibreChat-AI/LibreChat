import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AgentSecretMethods } from './agentSecret';
import { createAgentSecretMethods } from './agentSecret';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

let server: MongoMemoryServer;
let methods: AgentSecretMethods;

const key = { agentId: 'agent_1', slot: 'flux' };
const input = { ...key, fields: ['FLUX_API_KEY'], value: 'sealed-one', setBy: 'editor-1' };

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.AgentSecret.syncIndexes();
  methods = createAgentSecretMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => mongoose.models.AgentSecret.deleteMany({}));

describe('the keys saved for an agent', () => {
  it('are read with their value only by the lookup that uses one', async () => {
    const saved = await methods.saveAgentSecret(input);
    expect(saved).toMatchObject({ ...key, fields: ['FLUX_API_KEY'], setBy: 'editor-1' });
    const listed = await methods.listAgentSecrets(key.agentId);
    expect(JSON.stringify([saved, listed])).not.toContain('sealed-one');
    await expect(methods.findAgentSecretValue(key)).resolves.toBe('sealed-one');
  });

  it('belong to one agent and one tool', async () => {
    await methods.saveAgentSecret(input);
    await expect(methods.findAgentSecretValue({ ...key, agentId: 'agent_2' })).resolves.toBeNull();
    await expect(methods.findAgentSecretValue({ ...key, slot: 'google' })).resolves.toBeNull();
  });

  it('are replaced as a whole', async () => {
    await methods.saveAgentSecret({ ...input, fields: ['A', 'B'] });
    await methods.saveAgentSecret({ ...input, fields: ['C'], value: 'sealed-two', setBy: 'e2' });
    const [row, ...rest] = await methods.listAgentSecrets(key.agentId);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ fields: ['C'], setBy: 'e2' });
    await expect(methods.findAgentSecretValue(key)).resolves.toBe('sealed-two');
  });

  it('stay one row when two editors save the first key at the same time', async () => {
    const values = Array.from({ length: 8 }, (_, index) => `sealed-${index}`);
    await Promise.all(values.map((value) => methods.saveAgentSecret({ ...input, value })));
    await expect(mongoose.models.AgentSecret.countDocuments(key)).resolves.toBe(1);
    expect(values).toContain(await methods.findAgentSecretValue(key));
  });

  it('are deleted with the account that saved them, and the row says so', async () => {
    await methods.saveAgentSecret(input);
    await methods.saveAgentSecret({ ...input, slot: 'google', setBy: 'editor-2' });
    await expect(methods.loseAgentSecretsOfUser('editor-1')).resolves.toBe(1);

    const raw = await mongoose.models.AgentSecret.findOne(key).select('+value').lean();
    expect(raw).toMatchObject({ lost: 'account_deleted', fields: [] });
    expect(raw).not.toHaveProperty('value');
    expect(raw).not.toHaveProperty('setBy');
    await expect(methods.findAgentSecretValue(key)).resolves.toBeNull();
    await expect(methods.findAgentSecretValue({ ...key, slot: 'google' })).resolves.toBe(
      'sealed-one',
    );

    const again = await methods.saveAgentSecret({ ...input, setBy: 'editor-2' });
    expect(again).not.toHaveProperty('lost');
  });

  it('say whether there was one to remove', async () => {
    await methods.saveAgentSecret(input);
    await expect(methods.deleteAgentSecret(key)).resolves.toBe(true);
    await expect(methods.deleteAgentSecret(key)).resolves.toBe(false);
  });

  it('are taken back only while they are still the ones that were saved', async () => {
    await methods.saveAgentSecret({ ...input, value: 'sealed-two' });
    await expect(methods.deleteAgentSecret({ ...key, value: 'sealed-one' })).resolves.toBe(false);
    await expect(methods.findAgentSecretValue(key)).resolves.toBe('sealed-two');
    await expect(methods.deleteAgentSecret({ ...key, value: 'sealed-two' })).resolves.toBe(true);
  });

  it('are kept apart for two tenants with the same agent id', async () => {
    const within = <T>(tenantId: string, work: () => Promise<T>) =>
      tenantStorage.run({ tenantId }, work);
    await within('a', () => methods.saveAgentSecret({ ...input, value: 'sealed-a' }));
    await within('b', () => methods.saveAgentSecret({ ...input, value: 'sealed-b' }));
    await expect(within('a', () => methods.findAgentSecretValue(key))).resolves.toBe('sealed-a');
    await expect(within('b', () => methods.deleteAgentSecret(key))).resolves.toBe(true);
    await expect(within('b', () => methods.findAgentSecretValue(key))).resolves.toBeNull();
    await expect(within('a', () => methods.findAgentSecretValue(key))).resolves.toBe('sealed-a');
  });
});
