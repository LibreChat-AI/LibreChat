import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import type { IUser } from '@librechat/data-schemas';
import type { ErrorRequestHandler } from 'express';
import type { MCPReinitializeDependencies } from './connect';
import { createOpenIDRefreshOwnershipError } from '~/auth/openid/errors';
import { OboTokenResolutionError, resolveOboToken } from './oauth/obo';
import { createMCPReinitializeHandler } from './connect';
import { ErrorController } from '~/middleware/error';
import { FlowStateManager } from '~/flow/manager';

type TokenProvider = ReturnType<MCPReinitializeDependencies['createOpenIDSessionTokenProvider']>;

function setup(provider: TokenProvider = async () => null) {
  const reinitialize = jest.fn().mockResolvedValue({
    success: true,
    message: 'Connected',
    serverName: 'server',
    oauthRequired: false,
  });
  const invalidate = jest.fn().mockResolvedValue('connect-generation');
  const disconnect = jest.fn().mockResolvedValue(undefined);
  const release = jest.fn();
  const beginRefresh = jest.fn(() => release);
  const flows = new FlowStateManager<null>(new Keyv(), {
    ttl: 600_000,
    ci: true,
    retainedFailureTypes: ['mcp_oauth'],
  });
  const dependencies: MCPReinitializeDependencies = {
    oauthHandlingTimeout: 12345,
    getOAuthFlowId: (userId, serverName) => `injected-${userId}-${serverName}`,
    getMCPManager: () => ({
      disconnectUserConnection: disconnect,
      beginCatalogRefresh: beginRefresh,
    }),
    getMCPServersRegistry: () => ({
      recoverServerConfig: jest.fn(),
      getServerConfig: jest.fn().mockResolvedValue({
        type: 'streamable-http',
        url: 'https://mcp.example.test',
        requiresOAuth: false,
      }),
    }),
    getFlowManager: () => flows,
    resolveConfigServers: async () => undefined,
    invalidateCachedTools: invalidate,
    db: { findPluginAuthsByKeys: jest.fn().mockResolvedValue([]) },
    getTenantId: () => 'tenant',
    createOpenIDSessionTokenProvider: () => provider,
    reinitMCPServer: reinitialize,
  };
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'user', role: 'USER' } });
    next();
  });
  app.post('/:serverName/reinitialize', createMCPReinitializeHandler(dependencies));
  /** The app's error handler, which answers the reauth error with the 401 the client recovers from. */
  const onError: ErrorRequestHandler = (err, req, res, next) => {
    ErrorController(err, req, res, next);
  };
  app.use(onError);
  return { app, dependencies, reinitialize, invalidate, disconnect, beginRefresh, release, flows };
}

const originalSecret = process.env.JWT_SECRET;
beforeAll(() => {
  process.env.JWT_SECRET = 'synthetic-test-secret';
});
afterAll(() => {
  if (originalSecret == null) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

describe('Connect response ownership', () => {
  it('returns the operation outcome and invalidated generation without another shared write', async () => {
    const fixture = setup();
    const response = await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(response.body).toMatchObject({
      success: true,
      message: 'Connected',
      serverName: 'server',
      oauthRequired: false,
      authorizationGeneration: 'connect-generation',
    });
    expect(fixture.invalidate).toHaveBeenCalledTimes(1);
    expect(fixture.disconnect).toHaveBeenCalledWith('user', 'server');
    expect(fixture.reinitialize).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal), forceNew: true }),
    );
  });
  it('holds a catalog refresh from invalidation until the reconnect returns', async () => {
    const fixture = setup();
    fixture.reinitialize.mockImplementationOnce(async () => {
      expect(fixture.release).not.toHaveBeenCalled();
      return { success: true, message: 'Connected', serverName: 'server', oauthRequired: false };
    });
    await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(fixture.beginRefresh).toHaveBeenCalledWith('user', 'server');
    expect(fixture.beginRefresh.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.invalidate.mock.invocationCallOrder[0],
    );
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });
  it('releases the catalog refresh when the reconnect throws', async () => {
    const fixture = setup();
    fixture.reinitialize.mockRejectedValueOnce(new Error('boom'));
    await request(fixture.app).post('/server/reinitialize').expect(500);
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['ends a cancelled', true, 'FAILED'],
    ['keeps a waiting', false, 'PENDING'],
  ])('%s sign-in before the reconnect takes its turn', async (_case, cancelled, status) => {
    const fixture = setup();
    const flowId = 'injected-user-server';
    await fixture.flows.initFlow(flowId, 'mcp_oauth', { state: 'first' });
    if (cancelled) {
      const { createdAt } = (await fixture.flows.getFlowState(flowId, 'mcp_oauth'))!;
      await fixture.flows.cancelFlowIfCurrent(flowId, 'mcp_oauth', createdAt, 'first', {
        at: Date.now() + 10_000,
        error: 'cancelled',
      });
    }
    let seen: string | undefined;
    fixture.reinitialize.mockImplementationOnce(async () => {
      seen = (await fixture.flows.getFlowState(flowId, 'mcp_oauth'))?.status;
      return { success: true, message: 'Connected', serverName: 'server', oauthRequired: false };
    });
    await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(seen).toBe(status);
  });
  it('returns confirmed failure without treating the HTTP 200 as successful Connect', async () => {
    const fixture = setup();
    fixture.reinitialize.mockResolvedValueOnce({
      success: false,
      message: 'Failed',
      serverName: 'server',
      oauthRequired: false,
      failureReason: 'initialization_failed',
    });
    const response = await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(response.body).toMatchObject({ success: false, failureReason: 'initialization_failed' });
  });
  it('preserves OAuth URL, flow identifier, cookie and timeout', async () => {
    const fixture = setup();
    fixture.reinitialize.mockResolvedValueOnce({
      success: true,
      message: 'OAuth',
      serverName: 'server',
      oauthRequired: true,
      oauthUrl: 'https://auth.example.test',
      oauthExpiresAt: Date.now() + 60000,
    });
    const response = await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(response.body).toMatchObject({
      oauthRequired: true,
      oauthUrl: 'https://auth.example.test',
    });
    expect(response.body.flowId).toBe('injected-user-server');
    expect(response.body.oauthTimeout).toBeGreaterThan(0);
    expect(response.headers['set-cookie']).toBeDefined();
  });
  it('closes a connection whose server gave no tool list', async () => {
    const fixture = setup();
    fixture.reinitialize.mockResolvedValueOnce({
      success: false,
      message: 'Failed',
      serverName: 'server',
      oauthRequired: false,
      failureReason: 'credentials_rejected',
      toolListFailed: true,
    });
    const response = await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(response.body).toMatchObject({
      success: false,
      failureReason: 'credentials_rejected',
    });
    expect(response.body).not.toHaveProperty('toolListFailed');
    expect(fixture.disconnect).toHaveBeenCalledTimes(2);
    expect(fixture.disconnect).toHaveBeenLastCalledWith('user', 'server', { reason: 'lifecycle' });
  });
  it('leaves connections alone when connecting itself failed', async () => {
    const fixture = setup();
    fixture.reinitialize.mockResolvedValueOnce({
      success: false,
      message: 'Failed',
      serverName: 'server',
      oauthRequired: false,
      failureReason: 'initialization_failed',
    });
    await request(fixture.app).post('/server/reinitialize').expect(200);
    expect(fixture.disconnect).toHaveBeenCalledTimes(1);
  });
  it('sanitizes unexpected failures at the HTTP boundary', async () => {
    const fixture = setup();
    fixture.reinitialize.mockRejectedValueOnce(new Error('secret-token'));
    const response = await request(fixture.app).post('/server/reinitialize').expect(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
  });
});

describe('Connect with a lapsed OpenID session', () => {
  /** What an OBO server's connection does: resolve the upstream token through the provider. */
  function connectWithObo(provider: TokenProvider) {
    const fixture = setup(provider);
    fixture.reinitialize.mockImplementationOnce(async ({ upstreamTokenProvider }) => {
      await resolveOboToken(
        { id: 'user', provider: 'openid' } as unknown as IUser,
        { scopes: 'api://downstream/.default' },
        jest.fn(),
        upstreamTokenProvider,
      );
      return undefined;
    });
    return fixture;
  }

  it('answers 401 so the client refreshes its session and retries', async () => {
    const fixture = connectWithObo(async () => {
      throw createOpenIDRefreshOwnershipError('OpenID session tokens are no longer available');
    });
    const response = await request(fixture.app).post('/server/reinitialize').expect(401);
    expect(response.body.error).toBe('invalid_token');
    expect(JSON.stringify(response.body)).not.toContain('no longer available');
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });

  it('keeps a temporary session refresh failure a server error', async () => {
    const fixture = setup();
    fixture.reinitialize.mockRejectedValueOnce(
      new OboTokenResolutionError(
        'session_refresh_failed',
        'Temporary sign-in session refresh failure.',
        true,
      ),
    );
    const response = await request(fixture.app).post('/server/reinitialize').expect(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
  });
});

it('uses the injected OAuth timeout independently for each handler', async () => {
  const fixture = setup();
  fixture.reinitialize.mockResolvedValue({
    success: true,
    serverName: 'server',
    oauthRequired: true,
    oauthUrl: 'https://auth.example.test',
  });
  const response = await request(fixture.app).post('/server/reinitialize').expect(200);
  expect(response.body.oauthTimeout).toBe(12345);
});

it('reports the recovered configuration revision actually used by Connect', async () => {
  const fixture = setup();
  const stub = {
    type: 'streamable-http' as const,
    url: 'https://mcp.example.test',
    updatedAt: 100,
    inspectionFailed: true,
  };
  const recovered = { ...stub, updatedAt: 200, inspectionFailed: false };
  fixture.dependencies.getMCPServersRegistry = () => ({
    getServerConfig: jest.fn().mockResolvedValue(stub),
    recoverServerConfig: jest.fn().mockResolvedValue(recovered),
  });
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'user', role: 'USER' } });
    next();
  });
  app.post('/:serverName/reinitialize', createMCPReinitializeHandler(fixture.dependencies));
  const response = await request(app).post('/server/reinitialize').expect(200);
  expect(response.body.configurationUpdatedAt).toBe(200);
  expect(fixture.reinitialize).toHaveBeenCalledWith(
    expect.objectContaining({ serverConfig: recovered }),
  );
});

function ownedResponse() {
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    json: jest.fn(),
    status: jest.fn().mockReturnThis(),
  });
}

async function invokeHandler(
  dependencies: MCPReinitializeDependencies,
  res: ReturnType<typeof ownedResponse>,
) {
  const handler = createMCPReinitializeHandler(dependencies);
  await handler(
    {
      params: { serverName: 'server' },
      user: { id: 'user', role: 'USER' },
    } as unknown as Parameters<typeof handler>[0],
    res as unknown as Parameters<typeof handler>[1],
    jest.fn(),
  );
}

it.each(['destroyed', 'writableEnded'] as const)(
  'does not start work for an already %s response',
  async (state) => {
    const fixture = setup();
    const res = ownedResponse();
    res[state] = true;
    await invokeHandler(fixture.dependencies, res);
    expect(fixture.invalidate).not.toHaveBeenCalled();
    expect(fixture.reinitialize).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  },
);

it.each(['configuration', 'recovery', 'credentials'] as const)(
  'does not initialize after the owner disconnects during %s lookup',
  async (stage) => {
    const fixture = setup();
    const res = ownedResponse();
    const closeOwner = () => {
      res.destroyed = true;
      res.emit('close');
    };
    if (stage === 'configuration') {
      fixture.dependencies.resolveConfigServers = async () => {
        closeOwner();
        return undefined;
      };
    } else if (stage === 'recovery') {
      fixture.dependencies.getMCPServersRegistry = () => ({
        getServerConfig: jest.fn().mockResolvedValue({
          type: 'streamable-http',
          url: 'https://mcp.example.test',
          inspectionFailed: true,
        }),
        recoverServerConfig: jest.fn().mockImplementation(async () => {
          closeOwner();
          return { type: 'streamable-http', url: 'https://mcp.example.test' };
        }),
      });
    } else {
      fixture.dependencies.getMCPServersRegistry = () => ({
        recoverServerConfig: jest.fn(),
        getServerConfig: jest.fn().mockResolvedValue({
          type: 'streamable-http',
          url: 'https://mcp.example.test',
          customUserVars: { API_KEY: { title: 'Key' } },
        }),
      });
      fixture.dependencies.db.findPluginAuthsByKeys = jest.fn().mockImplementation(async () => {
        closeOwner();
        return [];
      });
    }
    await invokeHandler(fixture.dependencies, res);
    expect(fixture.reinitialize).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  },
);

it('aborts initialization on owner close and removes its listener', async () => {
  const fixture = setup();
  const res = ownedResponse();
  fixture.reinitialize.mockImplementationOnce(async ({ signal }) => {
    expect(signal.aborted).toBe(false);
    res.destroyed = true;
    res.emit('close');
    expect(signal.aborted).toBe(true);
    return { success: true, serverName: 'server' };
  });
  await invokeHandler(fixture.dependencies, res);
  expect(fixture.reinitialize).toHaveBeenCalledTimes(1);
  expect(res.json).not.toHaveBeenCalled();
  expect(res.listenerCount('close')).toBe(0);
});

it('does not initialize with credentials whose storage lookup failed', async () => {
  const fixture = setup();
  const res = ownedResponse();
  fixture.dependencies.getMCPServersRegistry = () => ({
    recoverServerConfig: jest.fn(),
    getServerConfig: jest.fn().mockResolvedValue({
      type: 'streamable-http',
      url: 'https://mcp.example.test',
      customUserVars: { API_KEY: { title: 'Key' } },
    }),
  });
  fixture.dependencies.db.findPluginAuthsByKeys = jest
    .fn()
    .mockRejectedValue(new Error('synthetic storage failure'));
  await invokeHandler(fixture.dependencies, res);
  expect(fixture.reinitialize).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
  expect(res.listenerCount('close')).toBe(0);
});

it('does not write an error after the response owner disconnects', async () => {
  const fixture = setup();
  const res = ownedResponse();
  fixture.dependencies.resolveConfigServers = async () => {
    res.destroyed = true;
    res.emit('close');
    throw new Error('synthetic storage failure');
  };
  await invokeHandler(fixture.dependencies, res);
  expect(fixture.reinitialize).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
  expect(res.json).not.toHaveBeenCalled();
  expect(res.listenerCount('close')).toBe(0);
});

it('removes the response listener after a normal successful operation', async () => {
  const fixture = setup();
  const res = ownedResponse();
  await invokeHandler(fixture.dependencies, res);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  expect(res.listenerCount('close')).toBe(0);
});

it('does not read credential storage for an empty custom-variable map', async () => {
  const fixture = setup();
  const res = ownedResponse();
  fixture.dependencies.getMCPServersRegistry = () => ({
    recoverServerConfig: jest.fn(),
    getServerConfig: jest.fn().mockResolvedValue({
      type: 'streamable-http',
      url: 'https://mcp.example.test',
      customUserVars: {},
    }),
  });
  fixture.dependencies.db.findPluginAuthsByKeys = jest
    .fn()
    .mockRejectedValue(new Error('synthetic storage failure'));
  await invokeHandler(fixture.dependencies, res);
  expect(fixture.dependencies.db.findPluginAuthsByKeys).not.toHaveBeenCalled();
  expect(fixture.reinitialize).toHaveBeenCalledWith(
    expect.objectContaining({ userMCPAuthMap: undefined }),
  );
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});
