import type { IUser } from '@librechat/data-schemas';
import type { DurableAuthorizationDeps } from './durable';
import type { ParsedServerConfig } from '~/mcp/types';
import { hasDurableMCPAuthorization, readDurableMCPAuthorization } from './durable';

const token = '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';
const user = {
  id: 'person',
  role: 'USER',
  provider: 'openid',
  openidId: 'subject',
  federatedTokens: { access_token: 'sign-in', expires_at: 4102444800 },
} as unknown as IUser;

describe('hasDurableMCPAuthorization', () => {
  const deps = {
    findToken: jest.fn<
      ReturnType<DurableAuthorizationDeps['findToken']>,
      Parameters<DurableAuthorizationDeps['findToken']>
    >(async () => null),
    graphTokenResolver: jest.fn(() =>
      Promise.reject(Object.assign(new Error('Service unavailable'), { status: 503 })),
    ),
    resolveAllowlists: jest.fn(async () => ({ allowedDomains: ['mcp.example.com'] })),
  };
  const ask = (config: object, options = {}) =>
    hasDurableMCPAuthorization(
      user.id,
      'files',
      {
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        source: 'yaml',
        requiresOAuth: true,
        ...config,
      } as ParsedServerConfig,
      { user, ...options },
      deps,
    );

  beforeEach(() => jest.clearAllMocks());

  it('cannot tell without a Graph token for the address', async () => {
    expect(await ask({ url: `https://mcp.example.com/${token}/mcp` })).toBeUndefined();
    expect(deps.findToken).not.toHaveBeenCalled();
  });

  it('needs no Graph token for what a stored sign-in is not bound to', async () => {
    expect(await ask({ headers: { graph: token }, oauth_headers: { graph: token } })).toBe(false);
    expect(deps.graphTokenResolver).not.toHaveBeenCalled();
    expect(deps.findToken).toHaveBeenCalled();
  });

  it('reads no sign-in for an address that the policy refuses', async () => {
    expect(await ask({ url: 'https://other.example.com/mcp' })).toBe(false);
    expect(deps.resolveAllowlists).toHaveBeenCalledWith({ userId: user.id, role: 'USER' });
    expect(deps.findToken).not.toHaveBeenCalled();
  });

  it('takes what the caller has loaded', async () => {
    const loadMCPAllowlists = jest.fn(async () => ({ allowedDomains: ['mcp.example.com'] }));
    expect(await ask({}, { loadMCPAllowlists })).toBe(false);
    expect(loadMCPAllowlists).toHaveBeenCalledTimes(1);
    expect(deps.resolveAllowlists).not.toHaveBeenCalled();
  });

  it('tells an ended sign-in from none, which both read as no', async () => {
    const config = {
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      source: 'yaml',
      requiresOAuth: true,
    } as ParsedServerConfig;
    const read = () =>
      readDurableMCPAuthorization(
        user.id,
        'files',
        config,
        { user },
        {
          ...deps,
          findToken: async ({ type }) => (type === 'mcp_oauth_client' ? client : null),
        },
      );
    let client: Awaited<ReturnType<DurableAuthorizationDeps['findToken']>> = null;
    expect(await read()).toEqual({ authorized: false, signInEnded: false });

    client = { metadata: { credential_set_id: 'earlier' } } as unknown as typeof client;
    expect(await read()).toEqual({ authorized: false, signInEnded: true });
    expect(await ask({})).toBe(false);
  });
});
