import type { MCPStatusDependencies, StatusConnection } from './readiness';
import type { ParsedServerConfig } from './types';
import { resolveMCPConnectionStatus } from './readiness';

const config: ParsedServerConfig = {
  type: 'streamable-http',
  url: 'https://mcp.example.test',
  startup: false,
  requiresOAuth: false,
};
const dependencies: MCPStatusDependencies = {
  getConfigurationState: async () => undefined,
  isReconnecting: () => false,
  getOAuthFlowStatus: async () => ({ hasActiveFlow: false, hasFailedFlow: false }),
  hasAuthorization: async () => ({ authorized: false, signInEnded: false }),
};
const connection = (
  connectionState: ReturnType<StatusConnection['getConnectionState']>,
): StatusConnection => ({
  isStale: () => false,
  usesOAuth: () => false,
  getConnectionState: () => connectionState,
});
const resolve = (connections: Map<string, StatusConnection>, deps = dependencies, oauth = false) =>
  resolveMCPConnectionStatus(
    'user',
    'server',
    config,
    new Map(),
    connections,
    new Set(oauth ? ['server'] : []),
    deps,
  );

describe('MCP status observations', () => {
  it('distinguishes a connected A from an unobserved cold B without inferring a failure', async () => {
    expect(await resolve(new Map([['server', connection('connected')]]))).toMatchObject({
      connectionState: 'connected',
      connectionStateSource: 'transport',
    });
    expect(await resolve(new Map())).toMatchObject({
      connectionState: 'disconnected',
      connectionStateSource: 'unobserved',
      authorizationState: 'not_required',
    });
  });
  it.each(['error', 'connecting', 'disconnected'] as const)(
    'keeps an explicit %s observable',
    async (state) => {
      expect(await resolve(new Map([['server', connection(state)]]))).toMatchObject({
        connectionState: state,
        connectionStateSource: 'transport',
      });
    },
  );
  it('evaluates required variables for ordinary servers as well as request-scoped servers', async () => {
    expect(
      await resolve(new Map(), {
        ...dependencies,
        getConfigurationState: async () => 'needs_configuration',
      }),
    ).toMatchObject({ configurationState: 'needs_configuration' });
  });
  it('preserves durable OAuth readiness on cold B', async () => {
    expect(
      await resolve(
        new Map(),
        {
          ...dependencies,
          hasAuthorization: async () => ({ authorized: true, signInEnded: false }),
        },
        true,
      ),
    ).toMatchObject({
      connectionState: 'connected',
      authorizationState: 'authorized',
      connectionStateSource: 'authorization',
    });
  });
  it.each(['error', 'disconnected'] as const)(
    'reports a confirmed ended sign-in when the transport is %s',
    async (state) => {
      const status = await resolve(
        new Map([['server', connection(state)]]),
        {
          ...dependencies,
          getOAuthFlowStatus: async () => ({
            hasActiveFlow: false,
            hasFailedFlow: state === 'disconnected',
          }),
          hasAuthorization: async () => ({ authorized: false, signInEnded: true }),
        },
        true,
      );
      expect(status).toMatchObject({
        connectionState: 'disconnected',
        authorizationState: 'needs_authorization',
        signInEnded: true,
      });
    },
  );
  it('keeps a new sign-in in progress after a transport error', async () => {
    const status = await resolve(
      new Map([['server', connection('error')]]),
      {
        ...dependencies,
        getOAuthFlowStatus: async () => ({ hasActiveFlow: true, hasFailedFlow: false }),
        hasAuthorization: async () => ({ authorized: false, signInEnded: true }),
      },
      true,
    );
    expect(status.authorizationState).toBe('authorizing');
    expect(status.signInEnded).toBeUndefined();
  });
  it('reports an ended sign-in only with needs_authorization', async () => {
    const ended = await resolve(
      new Map(),
      {
        ...dependencies,
        hasAuthorization: async () => ({ authorized: false, signInEnded: true }),
      },
      true,
    );
    expect(ended).toMatchObject({
      authorizationState: 'needs_authorization',
      signInEnded: true,
    });
    const fresh = await resolve(
      new Map(),
      {
        ...dependencies,
        hasAuthorization: async () => ({ authorized: false, signInEnded: false }),
      },
      true,
    );
    expect(fresh).toMatchObject({ authorizationState: 'needs_authorization' });
    expect(fresh).not.toHaveProperty('signInEnded');
    const usable = await resolve(
      new Map(),
      {
        ...dependencies,
        hasAuthorization: async () => ({ authorized: true, signInEnded: false }),
      },
      true,
    );
    expect(usable).toMatchObject({ authorizationState: 'authorized' });
    expect(usable).not.toHaveProperty('signInEnded');
  });
  it('asks for the sign-in again on a server that was only found to need one at runtime', async () => {
    const runtime: ParsedServerConfig = {
      type: 'streamable-http',
      url: 'https://mcp.example.test/{{LIBRECHAT_USER_ID}}',
      startup: false,
    };
    const read = (signInEnded: boolean) =>
      resolveMCPConnectionStatus('user', 'server', runtime, new Map(), new Map(), new Set(), {
        ...dependencies,
        hasAuthorization: async () => ({ authorized: false, signInEnded }),
      });
    expect(await read(true)).toMatchObject({
      requiresOAuth: true,
      authorizationState: 'needs_authorization',
      signInEnded: true,
    });
    expect(await read(false)).toMatchObject({
      requiresOAuth: false,
      authorizationState: 'not_required',
    });
  });
  it('asks nobody to sign in while nothing can tell if they are', async () => {
    const status = await resolve(
      new Map(),
      {
        ...dependencies,
        getConfigurationState: async () => 'configured',
        hasAuthorization: async () => undefined,
      },
      true,
    );
    expect(status).toEqual({
      requiresOAuth: true,
      configurationState: 'configured',
      connectionState: 'error',
      connectionStateSource: 'unavailable',
    });
  });
  it.each(['pending', 'failed'] as const)('preserves the %s OAuth transition', async (flow) => {
    expect(
      await resolve(
        new Map(),
        {
          ...dependencies,
          getOAuthFlowStatus: async () => ({
            hasActiveFlow: flow === 'pending',
            hasFailedFlow: flow === 'failed',
          }),
        },
        true,
      ),
    ).toMatchObject({
      connectionState: flow === 'pending' ? 'connecting' : 'error',
      authorizationState: flow === 'pending' ? 'authorizing' : 'error',
      connectionStateSource: 'authorization',
    });
  });
});

it('keeps a stale loaded client unobserved', async () => {
  expect(
    await resolve(new Map([['server', { ...connection('connected'), isStale: () => true }]])),
  ).toMatchObject({ connectionState: 'disconnected', connectionStateSource: 'unobserved' });
});
