import { resolveMCPConfigSnapshot } from './configs';

const config = { mcpConfig: {}, interfaceConfig: { mcpServers: { contacts: true } } };

function setup() {
  return {
    load: jest.fn().mockResolvedValue(config),
    registry: {
      ensureConfigServers: jest.fn().mockResolvedValue({}),
      getAllServerConfigs: jest.fn().mockResolvedValue({}),
    },
    logger: { warn: jest.fn() },
  };
}

it('uses a single scoped config for the MCP server list and the contact flag', async () => {
  const deps = setup();
  const user = { role: 'USER', idOnTheSource: 'directory-id' };

  const snapshot = await resolveMCPConfigSnapshot('user', user, deps);

  expect(deps.load).toHaveBeenCalledTimes(1);
  expect(deps.registry.ensureConfigServers).toHaveBeenCalledWith(config.mcpConfig);
  expect(deps.registry.getAllServerConfigs).toHaveBeenCalledWith('user', {}, 'USER', {
    idOnTheSource: 'directory-id',
  });
  expect(snapshot.config).toBe(config);
});

it('still loads accessible servers when config-tier initialization fails', async () => {
  const deps = setup();
  deps.registry.ensureConfigServers.mockRejectedValueOnce(new Error('unavailable'));

  await expect(resolveMCPConfigSnapshot('user', undefined, deps)).resolves.toEqual({
    servers: {},
    config,
  });
  expect(deps.registry.getAllServerConfigs).toHaveBeenCalledWith('user', {}, undefined, {
    idOnTheSource: undefined,
  });
  expect(deps.logger.warn).toHaveBeenCalledTimes(1);
});
