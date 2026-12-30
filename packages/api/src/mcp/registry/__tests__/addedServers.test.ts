import type * as t from '~/mcp/types';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPServerInspector } from '~/mcp/registry/MCPServerInspector';

jest.mock('~/mcp/registry/MCPServerInspector');
const stored = { get: jest.fn(), getAll: jest.fn(), reset: jest.fn() };
jest.mock('~/mcp/registry/db/ServerConfigsDB', () => ({
  ServerConfigsDB: jest.fn().mockImplementation(() => stored),
}));

const NAME = 'kit-docs-_1a2b3c4d5e6f7a8b';
const docs = {
  type: 'streamable-http' as const,
  url: 'https://docs.example.com/mcp',
  source: 'user' as const,
  pluginId: 'a-plugin',
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('servers a person has beside the stored ones', () => {
  const findAdded = jest.fn<ReturnType<t.FindAddedServers>, Parameters<t.FindAddedServers>>();
  const resolver = jest.fn();
  let inspect: jest.SpyInstance;
  let registry: MCPServersRegistry;

  const create = async (added?: t.FindAddedServers) => {
    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
    registry = MCPServersRegistry.createInstance(
      {} as typeof import('mongoose'),
      undefined,
      undefined,
      resolver,
      undefined,
      false,
      undefined,
      undefined,
      added,
    );
    await registry.reset();
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    stored.get.mockResolvedValue(undefined);
    stored.getAll.mockResolvedValue({});
    resolver.mockResolvedValue({ allowedDomains: ['example.com'], mcpApps: { enabled: false } });
    findAdded.mockImplementation(
      async ({ userId }): ReturnType<t.FindAddedServers> =>
        userId === 'ann' ? { [NAME]: docs } : {},
    );
    inspect = jest
      .spyOn(MCPServerInspector, 'inspect')
      .mockImplementation(async (_name, config) => ({ ...config, requiresOAuth: true }));
    await create(findAdded);
  });
  afterEach(() => jest.restoreAllMocks());

  it('are read by name and in the list, for that person only', async () => {
    const expected = expect.objectContaining({ ...docs, requiresOAuth: true });
    expect(await registry.getServerConfig(NAME, 'ann')).toEqual(expected);
    expect(await registry.getAllServerConfigs('ann')).toEqual({ [NAME]: expected });
    expect(await registry.getServerConfig(NAME, 'bob')).toBeUndefined();
    expect(await registry.getAllServerConfigs('bob')).toEqual({});
    expect(await registry.getServerConfig(NAME)).toBeUndefined();
  });

  it('are inspected once, as a server of a person and with their list of addresses', async () => {
    findAdded.mockResolvedValue({ [NAME]: docs });
    await registry.getAllServerConfigs('ann', undefined, 'USER');
    await registry.getAllServerConfigs('bob', undefined, 'USER');
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0][1]).toMatchObject({ source: 'user' });
    expect(inspect.mock.calls[0][3]).toEqual(['example.com']);
    expect(resolver).toHaveBeenCalledWith({ userId: 'ann', role: 'USER' });
  });

  it('are inspected again for a person who may reach other addresses', async () => {
    findAdded.mockResolvedValue({ [NAME]: docs });
    await registry.getAllServerConfigs('ann');
    resolver.mockResolvedValue({ allowedDomains: [], mcpApps: { enabled: false } });
    await registry.getAllServerConfigs('bob');
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('share one inspection, whoever has them through an agent', async () => {
    const conveyed = { consumeOnly: true, conveyedBy: ['agent_1'] };
    await registry.getServerConfig(NAME, 'ann');
    findAdded.mockImplementation(
      async ({ userId }): ReturnType<t.FindAddedServers> => ({
        [NAME]: userId === 'ann' ? docs : { ...docs, ...conveyed },
      }),
    );
    expect(await registry.getServerConfig(NAME, 'bob')).toMatchObject(conveyed);
    expect((await registry.getAllServerConfigs('bob'))[NAME]).toMatchObject(conveyed);
    expect(await registry.getServerConfig(NAME, 'ann')).not.toHaveProperty('consumeOnly');
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0][1]).not.toHaveProperty('consumeOnly');
  });

  it('are judged by the new addresses at once after these changed', async () => {
    await registry.getServerConfig(NAME, 'ann');
    resolver.mockResolvedValue({ allowedDomains: [], mcpApps: { enabled: false } });
    await registry.invalidateConfigCache();
    await registry.getServerConfig(NAME, 'ann');
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls[1][3]).toEqual([]);
  });

  it('never replace a server the person already has', async () => {
    const own = { type: 'sse' as const, url: 'https://own.example.com', source: 'user' as const };
    stored.get.mockResolvedValue(own);
    stored.getAll.mockResolvedValue({ [NAME]: own });
    expect(await registry.getServerConfig(NAME, 'ann')).toEqual(own);
    expect((await registry.getAllServerConfigs('ann'))[NAME]).toEqual(own);
  });

  it('stay known when they cannot be reached, and are tried again beside the request', async () => {
    inspect.mockRejectedValueOnce(new Error('away'));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    expect((await registry.getAllServerConfigs('ann'))[NAME]).toMatchObject({
      ...docs,
      inspectionFailed: true,
    });
    now.mockReturnValue(1_000 + 10 * 60_000);
    let finish = () => {};
    inspect.mockImplementationOnce(
      (_name, config) => new Promise((resolve) => (finish = () => resolve(config))),
    );
    await registry.invalidateAddedServers();
    /** This does not wait for the second try. */
    const [waiting] = Object.values(await registry.getAllServerConfigs('ann'));
    expect(waiting.inspectionFailed).toBe(true);
    finish();
    await tick();
    await registry.invalidateAddedServers();
    const [found] = Object.values(await registry.getAllServerConfigs('ann'));
    expect(found.inspectionFailed).toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('are tried again when the person asks for it, and by no run', async () => {
    inspect.mockRejectedValueOnce(new Error('away'));
    const [stub] = Object.values(await registry.getAllServerConfigs('ann'));
    expect(stub.inspectionFailed).toBe(true);
    expect(await registry.recoverServerConfig(NAME, stub, 'ann')).toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(1);

    inspect.mockRejectedValueOnce(new Error('still away'));
    const asked = { isAsked: true };
    expect(await registry.recoverServerConfig(NAME, stub, 'ann', asked)).toBeUndefined();
    const both = await Promise.all([
      registry.recoverServerConfig(NAME, stub, 'ann', asked),
      registry.recoverServerConfig(NAME, stub, 'ann', asked),
    ]);
    const working = expect.objectContaining({ ...docs, requiresOAuth: true });
    expect(both).toEqual([working, working]);
    expect(inspect).toHaveBeenCalledTimes(3);
    /** The list knows it at once, and so does a run that still holds the old state. */
    expect(await registry.getAllServerConfigs('ann')).toEqual({ [NAME]: working });
    expect(await registry.recoverServerConfig(NAME, stub, 'ann')).toEqual(working);
    expect(await registry.recoverServerConfig(NAME, stub, 'bob', asked)).toBeUndefined();
  });

  it('show a change at once after it was announced', async () => {
    await registry.getAllServerConfigs('ann');
    await registry.getServerConfig(NAME, 'ann');
    findAdded.mockResolvedValue({});
    await registry.invalidateAddedServers();
    expect(await registry.getAllServerConfigs('ann')).toEqual({});
    expect(await registry.getServerConfig(NAME, 'ann')).toBeUndefined();
  });

  it('are not looked for where nothing finds them', async () => {
    await create();
    expect(await registry.getAllServerConfigs('ann')).toEqual({});
  });
});
