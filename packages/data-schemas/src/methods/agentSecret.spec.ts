import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AgentSecretMethods } from './agentSecret';
import { createAgentSecretMethods } from './agentSecret';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';

let server: MongoMemoryServer;
let methods: AgentSecretMethods;

const key = { agentId: 'agent_1', name: 'SHOP_TOKEN' };
const settings = { hosts: ['api.example.com', 'eu.example.com'], uses: { coding: true } };
const input = { ...key, ...settings, value: 'sealed-one', setBy: 'editor-1' };
const mine = { ...key, userId: 'person-1', value: 'sealed-own', hosts: ['api.example.com'] };
const valueOf = async (agentId = key.agentId) => {
  const { secrets } = await methods.findCodingSecrets({ agentId, userId: 'person-1' });
  return secrets.map(({ value }) => value);
};

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.AgentSecret.syncIndexes();
  await mongoose.models.OwnAgentSecret.syncIndexes();
  methods = createAgentSecretMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await mongoose.models.AgentSecret.deleteMany({});
  await mongoose.models.OwnAgentSecret.deleteMany({});
});

describe('the secrets of an agent', () => {
  it('are read with their value only by the lookup that uses them', async () => {
    const saved = await methods.createAgentSecret({ ...input, note: 'From the shop' });
    expect(saved).toMatchObject({ ...key, ...settings, note: 'From the shop', setBy: 'editor-1' });
    const listed = await methods.listAgentSecrets([key.agentId]);
    expect(listed).toEqual([expect.objectContaining({ ...key, note: 'From the shop' })]);
    expect(JSON.stringify([saved, listed])).not.toContain('sealed-one');
    expect(JSON.stringify([saved, listed])).not.toContain('_id');
    await expect(valueOf()).resolves.toEqual(['sealed-one']);
    await expect(valueOf('agent_2')).resolves.toEqual([]);
  });

  it('have one row for each name, also when two editors add it at the same time', async () => {
    const values = Array.from({ length: 8 }, (_, index) => `sealed-${index}`);
    const saved = await Promise.all(
      values.map((value) => methods.createAgentSecret({ ...input, value })),
    );
    expect(saved.filter((row) => row != null)).toHaveLength(1);
    await expect(mongoose.models.AgentSecret.countDocuments(key)).resolves.toBe(1);
  });

  it('are found for a command only where coding tools may use them', async () => {
    await methods.createAgentSecret({ ...input, uses: { coding: false } });
    await expect(valueOf()).resolves.toEqual([]);
    const all = await methods.findSecretValues({ agentId: key.agentId, userId: 'person-1' });
    expect(all.secrets).toMatchObject([{ name: key.name, value: 'sealed-one' }]);
    await expect(methods.listAgentSecrets([key.agentId])).resolves.toHaveLength(1);
  });

  it('take a new value with its settings, and only where there is such a secret', async () => {
    const next = { ...input, hosts: ['new.example.com'], value: 'sealed-two', setBy: 'editor-2' };
    await expect(methods.replaceAgentSecret(next)).resolves.toBeNull();
    await methods.createAgentSecret({ ...input, note: 'Old' });
    const replaced = await methods.replaceAgentSecret(next);
    expect(replaced).toMatchObject({ hosts: ['new.example.com'], setBy: 'editor-2' });
    expect(replaced).not.toHaveProperty('note');
    await expect(valueOf()).resolves.toEqual(['sealed-two']);
  });

  it.each([
    ['another host', { hosts: [...settings.hosts, 'other.example.com'] }],
    ['another host in place of one', { hosts: ['api.example.com', 'other.example.com'] }],
  ])('go to %s without the value only for the one who saved it', async (_name, change) => {
    await methods.createAgentSecret(input);
    const wider = { ...key, ...settings, ...change };
    await expect(methods.changeAgentSecret({ ...wider, actor: 'editor-2' })).resolves.toBeNull();
    const [row] = await methods.listAgentSecrets([key.agentId]);
    expect(row.hosts).toEqual(settings.hosts);
    await expect(methods.changeAgentSecret({ ...wider, actor: 'editor-1' })).resolves.toMatchObject(
      change,
    );
    await expect(valueOf()).resolves.toEqual(['sealed-one']);
  });

  it('are limited further by every editor, and turned on again only by the one who saved', async () => {
    await methods.createAgentSecret(input);
    const other = { ...key, actor: 'editor-2' };
    const fewer = { hosts: ['api.example.com'], uses: { coding: true }, note: 'Mine' };
    await expect(methods.changeAgentSecret({ ...other, ...fewer })).resolves.toMatchObject(fewer);
    const off = { hosts: [], uses: { coding: false } };
    await expect(methods.changeAgentSecret({ ...other, ...off })).resolves.toMatchObject(off);
    const on = { hosts: [], uses: { coding: true } };
    await expect(methods.changeAgentSecret({ ...other, ...on })).resolves.toBeNull();
    await expect(
      methods.changeAgentSecret({ ...key, ...settings, actor: 'editor-1' }),
    ).resolves.toMatchObject(settings);
  });

  it('are removed with what people saved for them, and only as they were saved', async () => {
    await methods.createAgentSecret(input);
    await methods.saveOwnAgentSecret(mine);
    await expect(methods.deleteAgentSecret({ ...key, value: 'sealed-0' })).resolves.toBe(false);
    await expect(methods.listOwnAgentSecrets({ userId: 'person-1' })).resolves.toHaveLength(1);
    await expect(methods.deleteAgentSecret({ ...key, value: 'sealed-one' })).resolves.toBe(true);
    await expect(methods.deleteAgentSecret(key)).resolves.toBe(false);
    await expect(methods.listOwnAgentSecrets({ userId: 'person-1' })).resolves.toEqual([]);
  });

  it('are copied without their value', async () => {
    await methods.createAgentSecret({ ...input, note: 'From the shop' });
    await methods.saveOwnAgentSecret(mine);
    await expect(methods.copyAgentSecrets('agent_1', 'agent_2', new Set())).resolves.toEqual([]);
    await expect(methods.copyAgentSecrets('agent_3', 'agent_4', new Set())).resolves.toEqual([]);
    const [copy] = await methods.listAgentSecrets(['agent_2']);
    expect(copy).toMatchObject({ name: key.name, ...settings, note: 'From the shop' });
    expect(copy).not.toHaveProperty('setBy');
    await expect(valueOf('agent_2')).resolves.toEqual([undefined]);
    await expect(
      methods.listOwnAgentSecrets({ userId: 'person-1', agentId: 'agent_2' }),
    ).resolves.toEqual([]);
    const change = { agentId: 'agent_2', name: key.name, ...settings, actor: 'e' };
    await expect(methods.changeAgentSecret(change)).resolves.toMatchObject(settings);
    await expect(
      methods.changeAgentSecret({ ...change, hosts: [...settings.hosts, 'other.example.com'] }),
    ).resolves.toBeNull();
  });

  it('lose the value with the account that saved it, and the row says so', async () => {
    await methods.createAgentSecret(input);
    await methods.createAgentSecret({ ...input, name: 'OTHER', setBy: 'editor-2' });
    await methods.saveOwnAgentSecret({ ...mine, userId: 'editor-1' });
    await methods.saveOwnAgentSecret(mine);
    await expect(methods.loseAgentSecretsOfUser('editor-1')).resolves.toBe(1);

    const raw = await mongoose.models.AgentSecret.findOne(key).select('+value').lean();
    expect(raw).toMatchObject({ lost: 'account_deleted', ...settings });
    expect(raw).not.toHaveProperty('value');
    expect(raw).not.toHaveProperty('setBy');
    await expect(methods.listOwnAgentSecrets({ userId: 'editor-1' })).resolves.toEqual([]);
    await expect(methods.listOwnAgentSecrets({ userId: 'person-1' })).resolves.toHaveLength(1);

    const again = await methods.replaceAgentSecret({ ...input, setBy: 'editor-2' });
    expect(again).not.toHaveProperty('lost');
  });

  it('are kept apart for two tenants with the same agent id', async () => {
    const within = <T>(tenantId: string, work: () => Promise<T>) =>
      tenantStorage.run({ tenantId }, work);
    await within('a', () => methods.createAgentSecret({ ...input, value: 'sealed-a' }));
    await within('b', () => methods.createAgentSecret({ ...input, value: 'sealed-b' }));
    await within('a', () => methods.saveOwnAgentSecret(mine));
    await within('b', () => methods.saveOwnAgentSecret(mine));
    await expect(within('a', () => valueOf())).resolves.toEqual(['sealed-a']);
    await expect(within('b', () => methods.deleteAgentSecret(key))).resolves.toBe(true);
    await expect(within('b', () => valueOf())).resolves.toEqual([]);
    await expect(within('a', () => valueOf())).resolves.toEqual(['sealed-a']);
    await expect(
      within('a', () => methods.listOwnAgentSecrets({ userId: 'person-1' })),
    ).resolves.toHaveLength(1);
  });
});

describe('the value of a person for a secret of an agent', () => {
  it('is replaced as a whole and found only for that person', async () => {
    await methods.createAgentSecret(input);
    const saves = ['sealed-a', 'sealed-b', 'sealed-c'].map((value) =>
      methods.saveOwnAgentSecret({ ...mine, value }),
    );
    for (const row of await Promise.all(saves)) expect(row).not.toHaveProperty('value');
    await expect(mongoose.models.OwnAgentSecret.countDocuments()).resolves.toBe(1);
    await methods.saveOwnAgentSecret({ ...mine, hosts: ['eu.example.com'] });
    const { own } = await methods.findCodingSecrets({ agentId: 'agent_1', userId: 'person-1' });
    expect(own).toEqual([{ name: key.name, value: 'sealed-own', hosts: ['eu.example.com'] }]);
    const others = await methods.findCodingSecrets({ agentId: 'agent_1', userId: 'editor-1' });
    expect(others.own).toEqual([]);
  });

  it('is removed by that person, or taken back while it is still the one saved', async () => {
    await methods.saveOwnAgentSecret(mine);
    const own = { ...key, userId: 'person-1' };
    await expect(methods.deleteOwnAgentSecret({ ...own, userId: 'x' })).resolves.toBe(false);
    await expect(methods.deleteOwnAgentSecret({ ...own, value: 'other' })).resolves.toBe(false);
    await expect(methods.deleteOwnAgentSecret(own)).resolves.toBe(true);
  });
});

describe('secrets that fill the fields of tools', () => {
  const files = { tool: 'mcp_files', field: 'KEY', target: 'files-1' };
  const search = { tool: 'tavily_search_results_json', field: 'TAVILY_API_KEY' };
  const using = (...fields: { tool: string; field: string; target?: string }[]) => ({
    hosts: [],
    uses: { coding: false, fields },
  });
  const named = async (id = key.agentId) => {
    const agent = await mongoose.models.Agent.findOne({ id }).lean<{ secret_tools?: string[] }>();
    return (agent?.secret_tools ?? []).sort();
  };
  const find = (tool: string) => methods.findToolSecrets({ agentId: key.agentId, tool });

  beforeEach(async () => {
    await mongoose.models.Agent.deleteMany({});
    for (const id of ['agent_1', 'agent_2']) {
      const author = new mongoose.Types.ObjectId();
      await mongoose.models.Agent.create({ id, provider: 'p', model: 'm', author });
    }
  });

  it('are found by tool, and the agent names each tool as long as one is used', async () => {
    await methods.createAgentSecret({ ...input, ...using(files, search) });
    await expect(named()).resolves.toEqual(['mcp_files', 'tavily_search_results_json']);
    await expect(find('mcp_files')).resolves.toEqual([
      expect.objectContaining({
        name: key.name,
        field: 'KEY',
        target: 'files-1',
        value: 'sealed-one',
      }),
    ]);
    await expect(find('mcp_other')).resolves.toEqual([]);

    await methods.changeAgentSecret({ ...key, ...using(search), actor: 'editor-2' });
    await expect(named()).resolves.toEqual(['tavily_search_results_json']);
    await methods.deleteAgentSecret(key);
    await expect(named()).resolves.toEqual([]);
  });

  it('are sent to a new place only by the one who saved, or with a new value', async () => {
    await methods.createAgentSecret({ ...input, ...using(files) });
    const moved = { ...files, target: 'files-2' };
    for (const fields of [[files, search], [moved], [{ tool: files.tool, field: files.field }]]) {
      await expect(
        methods.changeAgentSecret({ ...key, ...using(...fields), actor: 'editor-2' }),
      ).resolves.toBeNull();
    }
    await expect(named()).resolves.toEqual(['mcp_files']);
    await expect(
      methods.changeAgentSecret({ ...key, ...using(files), actor: 'editor-2' }),
    ).resolves.not.toBeNull();
    await expect(
      methods.changeAgentSecret({ ...key, ...using(moved), actor: 'editor-1' }),
    ).resolves.not.toBeNull();
    await expect(
      methods.replaceAgentSecret({ ...input, ...using(files, search), setBy: 'editor-2' }),
    ).resolves.toMatchObject({ setBy: 'editor-2', uses: { fields: [files, search] } });
  });

  it('take a field from the secret that filled it before', async () => {
    await methods.createAgentSecret({ ...input, ...using(files, search) });
    await methods.createAgentSecret({ ...input, name: 'OTHER', ...using(files) });
    await expect(find('mcp_files')).resolves.toEqual([expect.objectContaining({ name: 'OTHER' })]);
    const [other, first] = await methods.listAgentSecrets([key.agentId]);
    expect(other.uses.fields).toEqual([expect.objectContaining(files)]);
    expect(first.uses.fields).toEqual([expect.objectContaining(search)]);
  });

  it('are one for each field, whoever chose at the same time', async () => {
    const names = ['FIRST', 'SECOND', 'THIRD'];
    for (const name of names) await methods.createAgentSecret({ ...input, name, ...using() });
    for (let round = 0; round < 20; round += 1) {
      const answers = await Promise.all(
        names.map((name) =>
          methods.changeAgentSecret({ ...key, name, ...using(files, search), actor: 'editor-1' }),
        ),
      );
      expect(answers).not.toContain(null);
      for (const { tool } of [files, search]) await expect(find(tool)).resolves.toHaveLength(1);
      const rows = await methods.listAgentSecrets([key.agentId]);
      expect(rows.flatMap(({ uses }) => uses.fields ?? [])).toHaveLength(2);
      await expect(named()).resolves.toEqual(['mcp_files', 'tavily_search_results_json']);
      const off = names[round % names.length];
      await methods.changeAgentSecret({ ...key, name: off, ...using(), actor: 'editor-1' });
    }
  });

  it('do not take a field back with a save that only kept it', async () => {
    const first = await methods.createAgentSecret({ ...input, ...using(files) });
    await methods.createAgentSecret({ ...input, name: 'OTHER', ...using(files) });
    const kept = await methods.changeAgentSecret({
      ...key,
      hosts: [],
      uses: { coding: false, fields: first?.uses.fields },
      actor: 'editor-1',
    });
    expect(kept?.uses.fields).toEqual([]);
    await expect(find('mcp_files')).resolves.toEqual([expect.objectContaining({ name: 'OTHER' })]);
  });

  it('fill a field with the later choice while the earlier one is still there', async () => {
    for (const [name, rank] of [
      ['OTHER', 2],
      [key.name, 1],
    ] as const) {
      const uses = { coding: false, fields: [{ ...files, rank }] };
      await mongoose.models.AgentSecret.create({ ...input, name, hosts: [], uses });
    }
    await expect(find('mcp_files')).resolves.toEqual([expect.objectContaining({ name: 'OTHER' })]);
    await methods.copyAgentSecrets('agent_1', 'agent_2', new Set(['mcp_files']));
    await expect(methods.listAgentSecrets(['agent_2'])).resolves.toMatchObject([{ name: 'OTHER' }]);
  });

  it('keep naming the tool where the value is lost or was not copied', async () => {
    await methods.createAgentSecret({ ...input, ...using(files) });
    await expect(
      methods.copyAgentSecrets('agent_1', 'agent_2', new Set(['mcp_files'])),
    ).resolves.toEqual(['mcp_files']);
    await methods.loseAgentSecretsOfUser('editor-1');
    await expect(named()).resolves.toEqual(['mcp_files']);
    const [lost] = await find('mcp_files');
    expect(lost).toMatchObject({ lost: 'account_deleted' });
    expect(lost.value).toBeUndefined();
  });

  it('name the tool also when it is switched on and off at the same time', async () => {
    await methods.createAgentSecret({ ...input, ...using(files) });
    await methods.createAgentSecret({ ...input, name: 'OTHER', ...using() });
    await Promise.all([
      methods.changeAgentSecret({ ...key, ...using(), actor: 'editor-1' }),
      methods.changeAgentSecret({ ...key, name: 'OTHER', ...using(files), actor: 'editor-1' }),
    ]);
    const used = (await find('mcp_files')).length > 0;
    await expect(named()).resolves.toEqual(used ? ['mcp_files'] : []);
  });

  it('do not make a new revision of the agent', async () => {
    const read = () =>
      mongoose.models.Agent.findOne({ id: key.agentId }).lean<{ updatedAt: Date }>();
    const before = await read();
    await methods.createAgentSecret({ ...input, ...using(files) });
    expect((await read())?.updatedAt).toEqual(before?.updatedAt);
  });
});
