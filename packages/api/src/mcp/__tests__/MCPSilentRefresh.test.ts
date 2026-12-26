import { Keyv } from 'keyv';
import type { TokenMethods, IUser } from '@librechat/data-schemas';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type * as t from '~/mcp/types';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { InMemoryTokenStore } from './helpers/oauthTestServer';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from '~/mcp/oauth';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  encryptV2: jest.fn(async (value: string) => `enc:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

const CREDENTIALS = 'credentials-1';
const SERVER = 'https://mcp.example.com/';

class Factory extends MCPConnectionFactory {
  public constructor(basic: t.BasicConnectionOptions, options: t.OAuthConnectionOptions) {
    super(basic, options);
  }

  refresh(): Promise<MCPOAuthTokens | null> {
    return this.attemptSilentTokenRefresh(CREDENTIALS);
  }

  read(): Promise<MCPOAuthTokens | null> {
    return this.getOAuthTokens();
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('how long a request waits for a silent refresh', () => {
  let store: InMemoryTokenStore;
  let server = 0;

  beforeEach(() => {
    jest.useFakeTimers();
    store = new InMemoryTokenStore();
    server++;
  });

  afterEach(async () => {
    // Ends what a test left running, so that no refresh outlives its clock.
    await jest.advanceTimersByTimeAsync(120_000);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** `storing` is how long each write of a token takes. The default connect timeout is 30 s. */
  async function setup(provider: () => Promise<MCPOAuthTokens>, storing = 0, expired = false) {
    const serverName = `server-${server}`;
    const identifier = `mcp:${serverName}`;
    const metadata = { credential_set_id: CREDENTIALS };
    const save = (type: string, suffix: string, token: string, extra = {}, expiresIn = 3600) =>
      store.createToken({
        userId: 'user',
        type,
        identifier: identifier + suffix,
        token: `enc:${token}`,
        expiresIn,
        metadata: { ...metadata, ...extra },
      });
    await save('mcp_oauth', '', 'old-access', {}, expired ? -1 : 3600);
    await save('mcp_oauth_refresh', ':refresh', 'old-refresh');
    await save('mcp_oauth_client', ':client', JSON.stringify({ client_id: 'client' }), {
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      server_url: SERVER,
      client_source: 'dynamic',
    });
    const ask = jest.spyOn(MCPOAuthHandler, 'refreshOAuthTokens').mockImplementation(provider);

    /** The rejection of the old tokens is noted before the provider is asked, and is not delayed. */
    const updateToken: TokenMethods['updateToken'] = async (filter, data) => {
      if (ask.mock.calls.length > 0) {
        await wait(storing);
      }
      return store.updateToken(filter, data);
    };
    const factory = new Factory(
      { serverName, serverConfig: { type: 'sse', url: SERVER } },
      {
        useOAuth: true,
        user: { id: 'user' } as IUser,
        flowManager: new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
          ttl: 60_000,
          ci: true,
        }),
        tokenMethods: {
          findToken: store.findToken,
          createToken: store.createToken,
          deleteTokens: store.deleteTokens,
          replaceTokenIfCurrent: jest.fn(),
          updateToken,
        },
      },
    );
    const stored = async () =>
      (await store.findToken({ userId: 'user', type: 'mcp_oauth', identifier }))?.token;
    return { ask, factory, stored };
  }

  /** Records how and when the wait ends, without leaving a rejection unhandled. */
  function watch(waiting: Promise<MCPOAuthTokens | null>) {
    const start = Date.now();
    const seen: { after?: number; token?: string | null; error?: string } = {};
    void waiting.then(
      (tokens) => Object.assign(seen, { after: Date.now() - start, token: tokens?.access_token }),
      (error: Error) => Object.assign(seen, { after: Date.now() - start, error: error.name }),
    );
    return seen;
  }

  const issued = (): MCPOAuthTokens => ({
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    token_type: 'Bearer',
    expires_in: 3600,
    obtained_at: Date.now(),
  });

  it('gives up after 5 s on a provider that does not answer', async () => {
    const f = await setup(() => new Promise<MCPOAuthTokens>(() => {}));
    const seen = watch(f.factory.refresh());
    await jest.advanceTimersByTimeAsync(4_999);
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({});
    await jest.advanceTimersByTimeAsync(1);
    expect(seen).toEqual({ after: 5_000, error: 'MCPTokenRefreshUnavailableError' });
  });

  it('waits for tokens that the provider has issued to be stored', async () => {
    const f = await setup(async () => issued(), 2_500);
    const seen = watch(f.factory.refresh());
    await jest.advanceTimersByTimeAsync(12_000);
    expect(seen).toEqual({ after: 7_500, token: 'new-access' });
    expect(await f.stored()).toBe('enc:new-access');
  });

  it('gives up when storing exceeds the budget, and leaves the tokens to the next request', async () => {
    const f = await setup(async () => issued(), 6_000);
    const seen = watch(f.factory.refresh());
    await jest.advanceTimersByTimeAsync(11_999);
    expect(seen).toEqual({});
    await jest.advanceTimersByTimeAsync(1);
    expect(seen).toEqual({ after: 12_000, error: 'MCPTokenRefreshUnavailableError' });
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(f.factory.read()).resolves.toMatchObject({ access_token: 'new-access' });
    expect(f.ask).toHaveBeenCalledTimes(1);
  });

  it('ends with no tokens when the provider refuses', async () => {
    const f = await setup(async () => {
      await wait(1_000);
      throw new Error('invalid_grant');
    }, 2_500);
    const seen = watch(f.factory.refresh());
    await jest.advanceTimersByTimeAsync(1_000);
    expect(seen).toEqual({ after: 1_000, token: undefined });
    expect(await f.stored()).toBe('enc:old-access');
  });

  it('waits in the same way for a refresh that a read of expired tokens has begun', async () => {
    const f = await setup(async () => issued(), 2_500, true);
    const read = watch(f.factory.read());
    await jest.advanceTimersByTimeAsync(1_000);
    expect(f.ask).toHaveBeenCalledTimes(1);
    const seen = watch(f.factory.refresh());
    await jest.advanceTimersByTimeAsync(11_000);
    expect(read).toEqual({ after: 7_500, token: 'new-access' });
    expect(seen).toEqual({ after: 6_500, token: 'new-access' });
    expect(f.ask).toHaveBeenCalledTimes(1);
  });
});
