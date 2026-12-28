import type { AppConfig } from '@librechat/data-schemas';
import type { MCPOAuthFlowServer, MCPOAuthTargetDeps } from './target';
import type * as t from '~/mcp/types';
import { getMCPServerGeneration } from './cleanup';
import { resolveMCPOAuthTarget } from './target';
import { getIssuerPolicy } from './issuer';

const URL = 'https://mcp.example.com/mcp';
const principal: t.MCPPrincipal = { userId: 'user-1', role: 'USER', idOnTheSource: null };

function createDeps({
  configs = {},
  appConfig = {},
  registryConfig,
}: {
  configs?: Record<string, t.ParsedServerConfig>;
  appConfig?: Partial<AppConfig>;
  registryConfig?: t.ParsedServerConfig;
} = {}) {
  return {
    getAppConfig: jest.fn(async () => appConfig as AppConfig),
    getServerConfigs: jest.fn(async () => configs),
    registry: {
      getServerConfig: jest.fn(async () => registryConfig),
      markStoredProxy: jest.fn((_name: string, config: t.MCPOptions) => ({
        ...config,
        ...('proxy' in config && { storedProxy: true }),
      })),
    },
  } satisfies MCPOAuthTargetDeps;
}

function resolve(deps: MCPOAuthTargetDeps, flow: MCPOAuthFlowServer, serverName = 'docs') {
  return resolveMCPOAuthTarget({ serverName, flow, principal }, deps);
}

describe('resolveMCPOAuthTarget', () => {
  it("reads the principal's config strictly, with the identity the caller loaded", async () => {
    const deps = createDeps({ configs: { docs: { type: 'streamable-http', url: URL } } });

    await resolve(deps, { serverName: 'docs', serverUrl: URL });

    expect(deps.getServerConfigs).toHaveBeenCalledWith(principal);
    expect(deps.getAppConfig).toHaveBeenCalledWith({
      userId: 'user-1',
      role: 'USER',
      idOnTheSource: null,
      failClosed: true,
    });
  });

  it('rejects instead of falling back when the principal config cannot be read', async () => {
    const deps = createDeps({ configs: { docs: { type: 'streamable-http', url: URL } } });
    deps.getAppConfig.mockRejectedValue(new Error('principal read failed'));

    await expect(resolve(deps, { serverName: 'docs', serverUrl: URL })).rejects.toThrow(
      'principal read failed',
    );
  });

  it('refuses a flow admitted for another server before reading anything', async () => {
    const deps = createDeps({ configs: { docs: { type: 'streamable-http', url: URL } } });

    await expect(resolve(deps, { serverName: 'github', serverUrl: URL })).resolves.toEqual({
      ok: false,
      error: { code: 'flow_mismatch' },
    });
    expect(deps.getAppConfig).not.toHaveBeenCalled();
  });

  it('answers server_not_found when no principal-scoped read has the server', async () => {
    const deps = createDeps();

    await expect(resolve(deps, { serverName: 'docs', serverUrl: URL })).resolves.toEqual({
      ok: false,
      error: { code: 'server_not_found' },
    });
    expect(deps.registry.getServerConfig).toHaveBeenCalledWith(
      'docs',
      'user-1',
      undefined,
      'USER',
      { idOnTheSource: null },
    );
  });

  it('finds a config-tier server the resolved catalog omits in the merged config', async () => {
    const merged = { type: 'streamable-http', url: URL } as const;
    const deps = createDeps({ appConfig: { mcpConfig: { docs: merged } } });

    const result = await resolve(deps, {
      serverName: 'docs',
      serverGeneration: getMCPServerGeneration(merged),
    });

    const config = { ...merged, source: 'config' };
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ config }) });
    expect(deps.registry.getServerConfig).not.toHaveBeenCalled();
  });

  it('counts a configured server as set up by the operator, also if its startup check failed', async () => {
    const docs = { type: 'streamable-http', url: URL } as const;
    const flow = { serverName: 'docs', serverUrl: URL };
    const policyOf = async (deps: MCPOAuthTargetDeps) => {
      const target = await resolve(deps, flow);
      return target.ok && getIssuerPolicy(target.value.config);
    };
    const mcpConfig = { docs };

    const passed = createDeps({
      configs: { docs: { ...docs, source: 'yaml' } },
      appConfig: { mcpConfig },
    });
    await expect(policyOf(passed)).resolves.toBe('warn');
    await expect(policyOf(createDeps({ appConfig: { mcpConfig } }))).resolves.toBe('warn');

    const ofPlugin: t.ParsedServerConfig = { ...docs, source: 'plugin' };
    const plugin = createDeps({ appConfig: { mcpConfig: { docs: ofPlugin } } });
    await expect(policyOf(plugin)).resolves.toBe('evidence');
    const ofPerson: t.ParsedServerConfig = { ...docs, source: 'user', dbId: 'db-1' };
    await expect(policyOf(createDeps({ registryConfig: ofPerson }))).resolves.toBe('evidence');
  });

  it('gives the proxy of the config, checked when only the merged config has it', async () => {
    process.env.TARGET_SPEC_PROXY = 'http://proxy.example.com:8080';
    const docs = { type: 'streamable-http', url: URL, proxy: '${TARGET_SPEC_PROXY}' } as const;
    const flow = { serverName: 'docs', serverUrl: URL };
    const listed = await resolve(createDeps({ configs: { docs } }), flow);
    const merged = await resolve(createDeps({ appConfig: { mcpConfig: { docs } } }), flow);
    delete process.env.TARGET_SPEC_PROXY;

    const proxyUrl = 'http://proxy.example.com:8080';
    expect(listed.ok && listed.value.proxy).toEqual({ proxyUrl });
    expect(merged.ok && merged.value.proxy).toEqual({ proxyUrl, checked: true });
  });

  it('answers server_changed for a redefined server, by generation or, for older flows, by URL', async () => {
    const admitted: t.ParsedServerConfig = {
      type: 'streamable-http',
      url: URL,
      oauth_headers: { 'X-Key': 'a' },
    };
    const current: t.ParsedServerConfig = { type: 'streamable-http', url: URL };
    const deps = createDeps({ configs: { docs: current } });

    await expect(
      resolve(deps, { serverName: 'docs', serverGeneration: getMCPServerGeneration(admitted) }),
    ).resolves.toEqual({ ok: false, error: { code: 'server_changed' } });
    await expect(
      resolve(deps, { serverName: 'docs', serverUrl: 'https://old.example.com/mcp' }),
    ).resolves.toEqual({ ok: false, error: { code: 'server_changed' } });
  });

  describe('the headers the flow sends', () => {
    const config: t.ParsedServerConfig = {
      type: 'streamable-http',
      url: URL,
      oauth_headers: { 'X-Team': 'principal' },
    };

    it('are the snapshot initiation took, an empty one included', async () => {
      const deps = createDeps({ configs: { docs: config } });

      const snapshot = await resolve(deps, {
        serverUrl: URL,
        oauthHeaders: { 'X-Team': 'resolved' },
      });
      const empty = await resolve(deps, { serverUrl: URL, oauthHeaders: {} });

      expect(snapshot.ok && snapshot.value.oauthHeaders).toEqual({ 'X-Team': 'resolved' });
      expect(empty.ok && empty.value.oauthHeaders).toEqual({});
    });

    it("are the principal's config for a flow that took no snapshot", async () => {
      const deps = createDeps({
        configs: { docs: config },
        appConfig: {
          mcpSettings: { catalogRecovery: { authorizationFenceTimeoutMs: 250 } },
        } as Partial<AppConfig>,
      });

      const result = await resolve(deps, { serverUrl: URL });

      expect(result).toEqual({
        ok: true,
        value: {
          config,
          oauthHeaders: { 'X-Team': 'principal' },
          recoveryPolicy: { authorizationFenceTimeoutMs: 250 },
        },
      });
    });
  });
});
