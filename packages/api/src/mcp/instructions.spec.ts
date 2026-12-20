import mongoose from 'mongoose';
import { DEFAULT_MCP_APPS_POLICY } from 'librechat-data-provider';
import type { MCPConnection } from '~/mcp/connection';
import type * as t from '~/mcp/types';
import {
  getAccessibleMCPServerNames,
  getHiddenMCPServerNames,
  getMCPServerInstructions,
} from './instructions';
import { getMCPUserConnectionPoolKey, STANDARD_MCP_CAPABILITY_PROFILE } from '~/mcp/capabilities';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ServerConfigsDB } from '~/mcp/registry/db/ServerConfigsDB';
import { getMCPAgentConnectionKey } from '~/mcp/utils';
import { MCPManager } from '~/mcp/MCPManager';

const makeParsedConfig = (
  url: string,
  overrides: { serverInstructions?: string | boolean } = {},
): t.ParsedServerConfig => ({
  type: 'streamable-http',
  url,
  requiresOAuth: false,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

describe('MCP instruction and access readers (real MCPManager and MCPServersRegistry)', () => {
  let registry: MCPServersRegistry;
  let manager: MCPManager;

  beforeEach(async () => {
    jest.spyOn(ServerConfigsDB.prototype, 'getAll').mockResolvedValue({});

    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
    registry = MCPServersRegistry.createInstance(mongoose, null, null, async () => ({
      serverNames: ['public_yaml', 'live_srv'],
      mcpApps: DEFAULT_MCP_APPS_POLICY,
    }));
    await registry.reset();
    registry.setYamlServerOptions({
      public_yaml: { type: 'streamable-http', url: 'https://public.example.com/mcp' },
      hidden_yaml: { type: 'streamable-http', url: 'https://hidden.example.com/mcp' },
      live_srv: { type: 'streamable-http', url: 'https://live.example.com/mcp' },
    });
    manager = new MCPManager();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
  });

  it('reads configured and request-scoped live instructions in sorted order while filtering hidden YAML servers', async () => {
    const liveConfig = makeParsedConfig('https://live.example.com/mcp', {
      serverInstructions: true,
    });
    const configServers: Record<string, t.ParsedServerConfig> = {
      public_yaml: makeParsedConfig('https://public.example.com/mcp', {
        serverInstructions: 'Public rules',
      }),
      hidden_yaml: makeParsedConfig('https://hidden.example.com/mcp', {
        serverInstructions: 'Secret rules',
      }),
      live_srv: liveConfig,
    };
    const user: t.MCPLookupUser = { id: 'u1', role: 'USER' };
    const requestKey = getMCPAgentConnectionKey(
      getMCPUserConnectionPoolKey(user.id!, 'live_srv', STANDARD_MCP_CAPABILITY_PROFILE),
      liveConfig,
      undefined,
    );
    const liveConnection = {
      client: { getInstructions: () => 'Live request rules' },
    } as unknown as MCPConnection;
    const options: t.MCPInstructionsOptions = {
      requestScopedConnections: {
        connections: new Map([[requestKey, liveConnection]]),
        pending: new Map(),
      },
    };

    const result = await getMCPServerInstructions(
      manager,
      ['public_yaml', 'hidden_yaml', 'live_srv'],
      configServers,
      user,
      options,
    );

    expect(Object.keys(result)).toEqual(['live_srv', 'public_yaml']);
    expect(result).toEqual({
      live_srv: 'Live request rules',
      public_yaml: 'Public rules',
    });
  });

  it('resolves hidden YAML servers through MCPServersRegistry and fails closed on read errors', async () => {
    const user: t.MCPLookupUser = { id: 'u1', role: 'USER' };
    expect(await getHiddenMCPServerNames(registry, user)).toEqual(new Set(['hidden_yaml']));
    expect(await getHiddenMCPServerNames(undefined, user)).toEqual(new Set());

    // When the principal config resolver fails, HiddenServers fails closed by hiding all hideable servers.
    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
    const failClosedRegistry = MCPServersRegistry.createInstance(mongoose, null, null, async () => {
      throw new Error('config unreadable');
    });
    failClosedRegistry.setYamlServerOptions({
      public_yaml: { type: 'streamable-http', url: 'https://public.example.com/mcp' },
      hidden_yaml: { type: 'streamable-http', url: 'https://hidden.example.com/mcp' },
    });
    expect(await getHiddenMCPServerNames(failClosedRegistry, user)).toEqual(
      new Set(['public_yaml', 'hidden_yaml']),
    );

    // Direct registry read rejection propagates rather than defaulting to empty.
    jest
      .spyOn(failClosedRegistry, 'getUserHiddenServerNames')
      .mockRejectedValueOnce(new Error('registry broken'));
    await expect(getHiddenMCPServerNames(failClosedRegistry, user)).rejects.toThrow(
      'registry broken',
    );
  });

  it('resolves accessible servers excluding hidden YAML servers and propagates DB read errors', async () => {
    const configServers: Record<string, t.ParsedServerConfig> = {
      public_yaml: makeParsedConfig('https://public.example.com/mcp'),
      hidden_yaml: makeParsedConfig('https://hidden.example.com/mcp'),
      live_srv: makeParsedConfig('https://live.example.com/mcp'),
    };
    const user: t.MCPLookupUser = { id: 'u1', role: 'USER', idOnTheSource: 'ext-1' };

    const accessible = await getAccessibleMCPServerNames(registry, user, configServers);
    expect(accessible).toEqual(new Set(['public_yaml', 'live_srv']));
    expect(await getAccessibleMCPServerNames(undefined, user, configServers)).toBeUndefined();

    jest.spyOn(ServerConfigsDB.prototype, 'getAll').mockRejectedValueOnce(new Error('db down'));
    await expect(
      getAccessibleMCPServerNames(registry, { id: 'u2', role: 'USER' }, configServers),
    ).rejects.toThrow('db down');
  });
});
