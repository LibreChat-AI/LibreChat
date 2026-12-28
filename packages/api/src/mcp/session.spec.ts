import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { AppService, createModels, tenantStorage } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { MCPOAuthTokens } from './oauth';
import { createAuthIdentityContext } from '~/utils/identity';
import { FlowStateManager } from '~/flow/manager';
import { createMCPSession } from './session';

const scope = { userId: 'ana', serverName: 'crm' };

function setUp() {
  const registry = {
    ensureConfigServers: jest.fn(async () => ({})),
    getServerConfig: jest.fn(async () => undefined),
    recoverServerConfig: jest.fn(async () => undefined),
    isAppServerConfig: jest.fn(async () => true),
  };
  const manager = { clearCatalogRecoveryState: jest.fn() };
  const provider = async () => null;
  const flows = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), { ttl: 1000, ci: true });
  const deps = {
    getRegistry: () => registry,
    getManager: () => manager,
    getFlowManager: () => flows,
    tokenMethods: {
      findToken: jest.fn(),
      createToken: jest.fn(),
      updateToken: jest.fn(),
      deleteTokens: jest.fn(),
      replaceTokenIfCurrent: jest.fn(),
    },
    clearPublicationRetry: jest.fn(async () => undefined),
    persistPublicationRetry: jest.fn(async () => 'intent'),
    invalidateRecoveryGeneration: jest.fn(async (): Promise<unknown> => 'next'),
    createOpenIDSessionTokenProvider: jest.fn(() => provider),
  };
  return { deps, manager, provider, registry, session: createMCPSession(deps) };
}

describe('what a request needs to use the MCP servers of its person', () => {
  it('asks the registry of the moment', async () => {
    const { registry, session } = setUp();
    const config = { type: 'sse', url: 'https://crm.example.com' } as const;
    await session.ensureConfigServers({ crm: config });
    await session.getServerConfig('crm', 'ana', {}, 'USER');
    await session.recoverServerConfig('crm', config, 'ana');
    expect(await session.isAppServerConfig('crm', config)).toBe(true);
    expect(registry.ensureConfigServers).toHaveBeenCalledWith({ crm: config });
    expect(registry.getServerConfig).toHaveBeenCalledWith('crm', 'ana', {}, 'USER');
    expect(registry.recoverServerConfig).toHaveBeenCalledWith('crm', config, 'ana');
    expect(registry.isAppServerConfig).toHaveBeenCalledWith('crm', config);
  });

  it('writes down that credentials change before they do, and tells everybody after', async () => {
    const { deps, manager, session } = setUp();
    const publish = await session.createOAuthCredentialsChanging({})(scope);
    expect(deps.persistPublicationRetry).toHaveBeenCalledWith(scope);
    expect(deps.invalidateRecoveryGeneration).not.toHaveBeenCalled();
    await publish();
    expect(deps.invalidateRecoveryGeneration).toHaveBeenCalledWith(scope);
    expect(deps.clearPublicationRetry).toHaveBeenCalledWith(scope, 'intent');
    expect(manager.clearCatalogRecoveryState.mock.calls[0].slice(0, 2)).toEqual(['ana', 'crm']);
  });

  it('tries again as often as the settings of the request say', async () => {
    const { deps, session } = setUp();
    deps.invalidateRecoveryGeneration.mockRejectedValue(new Error('down'));
    const mcpSettings = { catalogRecovery: { authorizationFenceRetryMs: [0, 1, 1] } };
    const config = { ...(await AppService({ config: {} })), mcpSettings };
    const publish = await session.createOAuthCredentialsChanging({ config })(scope);
    await publish().catch(() => undefined);
    expect(deps.invalidateRecoveryGeneration).toHaveBeenCalledTimes(3);
  });

  it('takes the sign-in of this request, for this person in this tenant', async () => {
    const { deps, provider, session } = setUp();
    const user: IUser = new (createModels(mongoose).User)({ provider: 'openid', openidId: 'sub' });
    const made: unknown[] = [];
    const app = express().get('/', (req, res) => {
      made.push(
        tenantStorage.run({ tenantId: 'one' }, () =>
          session.createUpstreamTokenProvider(req, res, user),
        ),
      );
      res.end();
    });
    await request(app).get('/').expect(200);
    expect(made).toEqual([provider]);
    expect(deps.createOpenIDSessionTokenProvider).toHaveBeenCalledWith({
      req: expect.objectContaining({ url: '/' }),
      res: expect.anything(),
      user,
      identityContext: createAuthIdentityContext({ user, tenantId: 'one' }),
      tokenPreference: 'access_token',
    });
  });
});
