import jwt from 'jsonwebtoken';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { OboTokenResolver, UpstreamTokenProvider } from './obo';
import {
  getProviderRefusal,
  EARLY_RENEWAL_INTERVAL_MS,
  createLazyOboUpstreamTokenProvider,
  isOboConfigStillTrusted,
  resolveOboToken,
  selectMCPUpstreamTokenProvider,
} from './obo';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock('~/utils/oidc', () => ({
  ...jest.requireActual('~/utils/oidc'),
  isOpenIDTokenValid: jest.fn(),
  extractOpenIDTokenInfo: jest.fn(),
}));

import { isOpenIDTokenValid, extractOpenIDTokenInfo } from '~/utils/oidc';

const mockIsOpenIDTokenValid = isOpenIDTokenValid as jest.Mock;
const mockExtractOpenIDTokenInfo = extractOpenIDTokenInfo as jest.Mock;

const farFutureExp = Math.floor(Date.now() / 1000) + 3600;

const liveTokens = {
  access_token: 'live-access-token',
  id_token: 'live-id-token',
  refresh_token: 'live-refresh-token',
  expires_at: farFutureExp,
};

const liveProvider: UpstreamTokenProvider = jest.fn().mockResolvedValue(liveTokens);
const nullProvider: UpstreamTokenProvider = jest.fn().mockResolvedValue(null);

describe('selectMCPUpstreamTokenProvider', () => {
  it.each([false, true])(
    'keeps explicit credentials regardless of deferred OBO lookup (%s)',
    (deferred) => {
      const createSessionProvider = jest.fn();
      expect(
        selectMCPUpstreamTokenProvider({
          upstreamTokenProvider: liveProvider,
          upstreamTokenProviderResolver: deferred ? jest.fn() : undefined,
          createSessionProvider,
        }),
      ).toBe(liveProvider);
      expect(createSessionProvider).not.toHaveBeenCalled();
    },
  );

  it('creates browser credentials only when no deferred OBO source is present', () => {
    const createSessionProvider = jest.fn().mockReturnValue(liveProvider);
    expect(
      selectMCPUpstreamTokenProvider({
        upstreamTokenProviderResolver: jest.fn(),
        createSessionProvider,
      }),
    ).toBeUndefined();
    expect(createSessionProvider).not.toHaveBeenCalled();
    expect(selectMCPUpstreamTokenProvider({ createSessionProvider })).toBe(liveProvider);
    expect(createSessionProvider).toHaveBeenCalledTimes(1);
  });
});

describe('resolveOboToken', () => {
  const mockUser: Partial<IUser> = {
    id: 'user-123',
    provider: 'openid',
    openidId: 'oidc-sub-456',
    email: 'test@example.com',
    name: 'Test User',
  };

  const oboConfig = { target: 'api://mcp-server-id/Mcp.Tools.ReadWrite' };

  const mockResolver: OboTokenResolver = jest.fn().mockResolvedValue({
    access_token: 'exchanged-mcp-token',
    expires_in: 3600,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsOpenIDTokenValid.mockReturnValue(true);
    /** Default: no federated-token fallback unless a test opts in. */
    mockExtractOpenIDTokenInfo.mockReturnValue(null);
    (liveProvider as jest.Mock).mockResolvedValue(liveTokens);
    (mockResolver as jest.Mock).mockResolvedValue({
      access_token: 'exchanged-mcp-token',
      expires_in: 3600,
    });
  });

  it.each([undefined, new Error('stopped by owner')])(
    'preserves pending lookup cancellation (%s)',
    async (reason) => {
      const controller = new AbortController();
      const lookup = jest.fn(() => new Promise<UpstreamTokenProvider>(() => {}));
      const result = resolveOboToken(
        mockUser as IUser,
        oboConfig,
        mockResolver,
        createLazyOboUpstreamTokenProvider(lookup, controller.signal),
      );
      await Promise.resolve();
      controller.abort(reason);
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockResolver).not.toHaveBeenCalled();
      expect(jest.requireMock('@librechat/data-schemas').logger.error).not.toHaveBeenCalled();
    },
  );

  it('stops waiting for token retrieval that ignores cancellation', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const retrieving = new Promise<void>((resolve) => {
      started = resolve;
    });
    const provider = jest.fn(() => {
      started();
      return new Promise<null>(() => {});
    });
    const result = resolveOboToken(
      mockUser as IUser,
      oboConfig,
      mockResolver,
      createLazyOboUpstreamTokenProvider(async () => provider, controller.signal),
    );
    await retrieving;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('preserves cancellation during token retrieval and exchange', async () => {
    const abort = new DOMException('Stopped', 'AbortError');
    const provider = jest.fn().mockRejectedValue(abort);
    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, provider),
    ).rejects.toBe(abort);
    (mockResolver as jest.Mock).mockRejectedValueOnce(abort);
    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, liveProvider),
    ).rejects.toBe(abort);
    expect(jest.requireMock('@librechat/data-schemas').logger.error).not.toHaveBeenCalled();
  });

  it('retries failed lookups but shares each in-flight attempt', async () => {
    const lookup = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }))
      .mockResolvedValue(liveProvider);
    const provider = createLazyOboUpstreamTokenProvider(lookup);
    const failed = await Promise.allSettled([provider(), provider()]);
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, provider),
    ).resolves.toMatchObject({ access_token: 'exchanged-mcp-token' });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('preserves lookup failure retryability (%s)', async (retryable) => {
    const lookup = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('credential lookup failed'), { status: retryable ? 503 : 401 }),
      );
    await expect(
      resolveOboToken(
        mockUser as IUser,
        oboConfig,
        mockResolver,
        createLazyOboUpstreamTokenProvider(lookup),
      ),
    ).rejects.toMatchObject({ reason: 'session_refresh_failed', retryable });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('does not fall back to a snapshot when durable credential lookup returns no provider', async () => {
    mockExtractOpenIDTokenInfo.mockReturnValue({ accessToken: 'stale-snapshot' });
    const lookup = jest.fn().mockResolvedValue(undefined);
    await expect(
      resolveOboToken(
        mockUser as IUser,
        oboConfig,
        mockResolver,
        createLazyOboUpstreamTokenProvider(lookup),
      ),
    ).rejects.toMatchObject({ reason: 'missing_upstream_provider', retryable: false });
    expect(mockExtractOpenIDTokenInfo).not.toHaveBeenCalled();
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('does not look up credentials after cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    const lookup = jest.fn();
    await expect(createLazyOboUpstreamTokenProvider(lookup, controller.signal)()).rejects.toThrow();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('shares lookup while obtaining fresh tokens on every invocation', async () => {
    const lookup = jest.fn().mockResolvedValue(liveProvider);
    const provider = createLazyOboUpstreamTokenProvider(lookup);
    await Promise.all([provider(), provider()]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(liveProvider).toHaveBeenCalledTimes(2);
  });

  it('throws missing_upstream_token when provider returns null and no federated fallback', async () => {
    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, nullProvider),
    ).rejects.toMatchObject({
      reason: 'missing_upstream_token',
      retryable: false,
    });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('falls back to user.federatedTokens for the OBO exchange when provider returns null', async () => {
    /** OIDC remote-agent flow: bearer token on the user, no Express session. */
    mockExtractOpenIDTokenInfo.mockReturnValue({
      accessToken: 'federated-access-token',
      idToken: 'federated-id-token',
      expiresAt: farFutureExp,
      userId: 'oidc-sub-456',
    });
    mockIsOpenIDTokenValid.mockReturnValue(true);

    const result = await resolveOboToken(mockUser as IUser, oboConfig, mockResolver, nullProvider);

    expect(mockExtractOpenIDTokenInfo).toHaveBeenCalledWith(mockUser);
    expect(mockResolver).toHaveBeenCalledWith(
      mockUser,
      'federated-access-token',
      'api://mcp-server-id/Mcp.Tools.ReadWrite',
      true,
      undefined,
      undefined,
    );
    expect(result.access_token).toBe('exchanged-mcp-token');
  });

  it('bypasses the resolver cache when forceRefresh is set', async () => {
    /**
     * A downstream 401 can arrive while the credential is still inside its cached
     * lifetime (revoked, or its scopes invalidated), so a cached read would hand
     * back the same rejected bearer.
     */
    await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      mockResolver,
      liveProvider,
      undefined,
      true,
    );

    expect(mockResolver).toHaveBeenCalledWith(
      mockUser,
      'live-access-token',
      'api://mcp-server-id/Mcp.Tools.ReadWrite',
      false,
      undefined,
      undefined,
    );
  });

  it('throws missing_upstream_token when federated fallback token is invalid', async () => {
    mockExtractOpenIDTokenInfo.mockReturnValue({
      accessToken: 'federated-access-token',
      expiresAt: farFutureExp,
    });
    mockIsOpenIDTokenValid.mockReturnValue(false);

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, nullProvider),
    ).rejects.toMatchObject({
      reason: 'missing_upstream_token',
      retryable: false,
    });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('throws session_refresh_failed when provider rejects', async () => {
    const failingProvider: UpstreamTokenProvider = jest
      .fn()
      .mockRejectedValue(new Error('invalid_grant'));

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, failingProvider),
    ).rejects.toMatchObject({
      reason: 'session_refresh_failed',
      retryable: false,
      userMessage: expect.stringContaining('Please sign in again'),
    });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('marks transient session refresh failures as retryable', async () => {
    const failingProvider: UpstreamTokenProvider = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('service unavailable'), { status: 503 }));

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, failingProvider),
    ).rejects.toMatchObject({
      reason: 'session_refresh_failed',
      retryable: true,
      userMessage: 'Temporary sign-in session refresh failure.',
    });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('throws missing_upstream_token when isOpenIDTokenValid returns false (live token expired)', async () => {
    mockIsOpenIDTokenValid.mockReturnValue(false);

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'missing_upstream_token',
      retryable: false,
    });
    expect(mockResolver).not.toHaveBeenCalled();
  });

  it('throws missing_upstream_access_token when live tokens lack an access_token', async () => {
    (liveProvider as jest.Mock).mockResolvedValueOnce({
      access_token: undefined,
      id_token: 'live-id-token',
      expires_at: farFutureExp,
    });
    /** isOpenIDTokenValid is mocked to true here to isolate the access_token guard */
    mockIsOpenIDTokenValid.mockReturnValue(true);

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, mockResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'missing_upstream_access_token',
      retryable: false,
    });
  });

  it('uses live token from provider for the OBO exchange and returns MCPOAuthTokens', async () => {
    mockIsOpenIDTokenValid.mockReturnValue(true);

    const beforeCall = Date.now();
    const result = await resolveOboToken(mockUser as IUser, oboConfig, mockResolver, liveProvider);
    const afterCall = Date.now();

    expect(liveProvider).toHaveBeenCalledTimes(1);
    expect(mockResolver).toHaveBeenCalledWith(
      mockUser,
      'live-access-token',
      'api://mcp-server-id/Mcp.Tools.ReadWrite',
      true,
      undefined,
      undefined,
    );

    expect(result.access_token).toBe('exchanged-mcp-token');
    expect(result.token_type).toBe('Bearer');
    expect(result.obtained_at).toBeGreaterThanOrEqual(beforeCall);
    expect(result.obtained_at).toBeLessThanOrEqual(afterCall);
    expect(result.expires_at).toBe(result.obtained_at + 3570 * 1000);
  });

  it('defaults expires_in to 3600 when not provided by resolver', async () => {
    const resolverNoExpiry: OboTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'exchanged-token',
    });

    const result = await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      resolverNoExpiry,
      liveProvider,
    );

    expect(result.expires_at).toBe(result.obtained_at + 3570 * 1000);
  });

  it('throws when resolver returns no access_token', async () => {
    const emptyResolver: OboTokenResolver = jest.fn().mockResolvedValue({});
    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, emptyResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'empty_exchange_response',
      retryable: false,
    });
  });

  it('preserves empty_exchange_response when the resolver rejects a malformed exchange', async () => {
    const malformedError = Object.assign(
      new Error('The identity provider returned no access token for the OBO exchange'),
      {
        oboFailureReason: 'empty_exchange_response',
        retryable: false,
      },
    );
    const emptyResolver: OboTokenResolver = jest.fn().mockRejectedValue(malformedError);

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, emptyResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'empty_exchange_response',
      retryable: false,
      userMessage: 'The identity provider returned no access token for the OBO exchange.',
    });
  });

  it('throws a retryable error when resolver reports a transient failure', async () => {
    const failingResolver: OboTokenResolver = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('temporary timeout'), { retryable: true }));

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, failingResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'exchange_failed',
      retryable: true,
      userMessage: 'Temporary OBO token exchange failure.',
    });
  });

  it('throws a non-retryable error when resolver reports a permanent failure', async () => {
    const failingResolver: OboTokenResolver = jest
      .fn()
      .mockRejectedValue(new Error('invalid_grant: assertion invalid'));

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, failingResolver, liveProvider),
    ).rejects.toMatchObject({
      reason: 'exchange_failed',
      retryable: false,
      userMessage: 'The identity provider rejected the OBO token exchange.',
    });
  });

  describe('when the provider has ended the sign-in token before its time', () => {
    const invalidGrant = () =>
      Object.assign(new Error('server responded with an error'), {
        error: 'invalid_grant',
        status: 400,
      });
    let signIns = 0;
    /** The sign-in as a source holds it: it gives out the same token until it is told to renew. */
    const signIn = () => {
      const person = `person${(signIns += 1)}`;
      let count = 1;
      let renewal: Promise<void> | undefined;
      const renew = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        count += 1;
        renewal = undefined;
      });
      const source = jest.fn<ReturnType<UpstreamTokenProvider>, Parameters<UpstreamTokenProvider>>(
        async (options) => {
          if (options?.forceRefresh) await (renewal ??= renew());
          return { ...liveTokens, access_token: `${person}-${count}` };
        },
      );
      return { source, renew };
    };
    const takesFrom = (first: number) =>
      jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(async (_user, token) => {
        if (Number(token.split('-').pop()) < first) throw invalidGrant();
        return { access_token: `for ${token}`, expires_in: 3600 };
      });

    it.each([false, true])('renews it and exchanges once more (forced: %s)', async (forced) => {
      const { source, renew } = signIn();
      const resolver = takesFrom(2);

      const tokens = await resolveOboToken(
        mockUser as IUser,
        oboConfig,
        resolver,
        source,
        undefined,
        forced,
      );

      expect(tokens.access_token).toMatch(/^for person\d+-2$/);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(resolver.mock.calls.map(([, token, , fromCache]) => [token, fromCache])).toEqual([
        [expect.stringMatching(/-1$/), !forced],
        [expect.stringMatching(/-2$/), true],
      ]);
    });

    it('takes a second refusal as final', async () => {
      const { source, renew } = signIn();
      const resolver = takesFrom(9);

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
      ).rejects.toMatchObject({ reason: 'exchange_failed', retryable: false });
      expect(renew).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('renews it once for calls that are refused together', async () => {
      const { source, renew } = signIn();
      const calls = Array.from({ length: 4 }, () =>
        resolveOboToken(mockUser as IUser, oboConfig, takesFrom(2), source, undefined, true),
      );

      for (const { access_token } of await Promise.all(calls)) {
        expect(access_token).toMatch(/-2$/);
      }
      expect(renew).toHaveBeenCalledTimes(1);
    });

    it('uses the token another call has renewed meanwhile', async () => {
      const { source, renew } = signIn();
      const resolver = takesFrom(2);
      resolver.mockImplementationOnce(async () => {
        await source({ forceRefresh: true });
        throw invalidGrant();
      });

      const tokens = await resolveOboToken(mockUser as IUser, oboConfig, resolver, source);

      expect(tokens.access_token).toMatch(/-2$/);
      expect(renew).toHaveBeenCalledTimes(1);
    });

    it('renews it once a minute at most while every exchange is refused', async () => {
      jest.useFakeTimers({ doNotFake: ['setTimeout'] });
      try {
        const { source, renew } = signIn();
        const resolver = takesFrom(9);
        const call = () =>
          expect(
            resolveOboToken(mockUser as IUser, oboConfig, resolver, source, undefined, true),
          ).rejects.toMatchObject({ reason: 'exchange_failed', retryable: false });

        await Promise.all([call(), call(), call()]);
        await call();
        await call();
        expect(renew).toHaveBeenCalledTimes(1);
        resolver.mockClear();
        await call();
        expect(resolver).toHaveBeenCalledTimes(1);

        /** Another person's sign-in has its own minute. */
        const other = signIn();
        await expect(
          resolveOboToken(mockUser as IUser, oboConfig, resolver, other.source),
        ).rejects.toMatchObject({ reason: 'exchange_failed' });
        expect(other.renew).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(EARLY_RENEWAL_INTERVAL_MS);
        await call();
        await call();
        expect(renew).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('says sign in again when it cannot be renewed', async () => {
      const source: UpstreamTokenProvider = async (options) => {
        if (options?.forceRefresh) throw invalidGrant();
        return liveTokens;
      };
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
      ).rejects.toMatchObject({ reason: 'session_refresh_failed', retryable: false });
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('does not exchange the same token again when the source has no other', async () => {
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, liveProvider),
      ).rejects.toMatchObject({ reason: 'exchange_failed' });
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('holds back as long when the renewal gave the same token again', async () => {
      const source: UpstreamTokenProvider = jest.fn(async () => ({
        ...liveTokens,
        access_token: 'never-changes',
      }));
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());

      for (let call = 0; call < 3; call++) {
        await expect(
          resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
        ).rejects.toMatchObject({ reason: 'exchange_failed' });
      }
      const forced = (source as jest.Mock).mock.calls.filter(([options]) => options?.forceRefresh);
      expect(forced).toHaveLength(1);
      expect(resolver).toHaveBeenCalledTimes(3);
    });

    it("leaves an API caller's own bearer alone", async () => {
      mockExtractOpenIDTokenInfo.mockReturnValue({
        accessToken: 'bearer',
        expiresAt: farFutureExp,
      });
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, nullProvider),
      ).rejects.toMatchObject({ reason: 'exchange_failed' });
      expect(nullProvider).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['consent_required', 0],
      ['basic_action', 0],
      ['bad_token', 1],
    ])('with the reason %s renews it %i times', async (suberror, times) => {
      const { source, renew } = signIn();
      const refusal = Object.assign(invalidGrant(), {
        cause: { error: 'invalid_grant', suberror },
      });
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(refusal);

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
      ).rejects.toMatchObject({ retryable: false });
      expect(renew).toHaveBeenCalledTimes(times);
    });

    it.each([
      { error: 'interaction_required' },
      { error: 'invalid_grant', cause: { suberror: 'basic_action' } },
      { oboFailureReason: 'interaction_required' },
    ])('says sign in again when the provider asks for another step: %j', async (answer) => {
      const refusal = Object.assign(new Error('AADSTS50076 for someone@example.com'), answer);
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(refusal);

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, signIn().source),
      ).rejects.toMatchObject({
        reason: 'interaction_required',
        retryable: false,
        userMessage: expect.stringContaining('sign in again'),
      });
    });

    it.each([
      ['consent is missing', { error: 'invalid_grant', cause: { suberror: 'consent_required' } }],
      ['the address of the server is unknown', { error: 'invalid_resource' }],
      ['the scope is wrong', { error: 'invalid_scope' }],
      ['the web process says so', { oboFailureReason: 'consent_required' }],
    ])('sends nobody to sign in again when %s', async (_case, answer) => {
      const { source, renew } = signIn();
      const resolver: OboTokenResolver = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('refused'), answer));

      const failure = await resolveOboToken(mockUser as IUser, oboConfig, resolver, source).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ reason: 'setup_required', retryable: false });
      expect(String(failure)).not.toMatch(/sign in/i);
      expect(renew).not.toHaveBeenCalled();
    });

    it.each([
      ['Microsoft Graph', '00000003-0000-0000-c000-000000000000', 'setup_required', 'OPENID_SCOPE'],
      ['LibreChat', 'api://librechat', 'exchange_failed', 'rejected'],
    ])(
      'names the missing scope only for a sign-in token that is for %s',
      async (_case, aud, reason, text) => {
        let count = 0;
        const source: UpstreamTokenProvider = async (options) => {
          if (options?.forceRefresh) count += 1;
          return { ...liveTokens, access_token: jwt.sign({ aud, count, reason }, 'key') };
        };
        const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());
        await expect(
          resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
        ).rejects.toMatchObject({ reason, userMessage: expect.stringContaining(text) });
        /** One from before the scope was added can be renewed, so that is tried first. */
        expect(resolver).toHaveBeenCalledTimes(2);
      },
    );

    it('says that the stored sign-in has ended when it cannot be renewed', async () => {
      const ended = new BackgroundSignInRequiredError('missing');
      const source: UpstreamTokenProvider = async (options) => {
        if (options?.forceRefresh) throw ended;
        return { ...liveTokens, access_token: 'stored-token-that-ended' };
      };
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(invalidGrant());
      await expect(resolveOboToken(mockUser as IUser, oboConfig, resolver, source)).rejects.toBe(
        ended,
      );
    });

    it('logs the codes of a refusal and nothing else the provider wrote', async () => {
      const refusal = Object.assign(new Error('AADSTS65001 for someone@example.com'), {
        error: 'invalid_grant',
        status: 400,
        error_description: 'assertion eyJhbGciOi',
        cause: {
          error: 'invalid_grant',
          suberror: 'consent_required',
          error_codes: [65001, 'eyJhbGciOi'],
          error_description: 'assertion eyJhbGciOi',
        },
      });
      const resolver: OboTokenResolver = jest.fn().mockRejectedValue(refusal);
      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, resolver, liveProvider),
      ).rejects.toMatchObject({ reason: 'setup_required' });

      const { logger } = jest.requireMock('@librechat/data-schemas');
      const message = '[OBO] Failed to exchange token: invalid_grant, consent_required, 65001';
      expect(logger.error).toHaveBeenCalledWith(message, {
        type: 'Error',
        status: 400,
        error: 'invalid_grant',
        suberror: 'consent_required',
        codes: [65001],
      });
      expect(getProviderRefusal({ error: 'eyJhbGciOi', cause: { suberror: 'x@y.z' } })).toEqual({});
    });

    it.each(['unauthorized_client', 'invalid_client'])(
      'does not renew it for %s, which a new token would not change',
      async (error) => {
        const { source, renew } = signIn();
        const resolver: OboTokenResolver = jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('refused'), { error, status: 400 }));

        await expect(
          resolveOboToken(mockUser as IUser, oboConfig, resolver, source),
        ).rejects.toMatchObject({ reason: 'exchange_failed' });
        expect(renew).not.toHaveBeenCalled();
      },
    );
  });

  it('uses the scopes from oboConfig and names the server they are for', async () => {
    const customConfig = {
      mcpServer: 'other-app',
      target: 'api://other-app/Custom.Scope',
    };
    await resolveOboToken(mockUser as IUser, customConfig, mockResolver, liveProvider);

    expect(mockResolver).toHaveBeenCalledWith(
      mockUser,
      'live-access-token',
      'api://other-app/Custom.Scope',
      true,
      undefined,
      'other-app',
    );
  });

  it('forwards identity context to the OBO resolver', async () => {
    const identityContext = {
      openidSubject: 'oidc-sub-456',
      tenantId: 'tenant-a',
      openidIssuer: 'https://issuer.example.com',
    };

    await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      mockResolver,
      liveProvider,
      identityContext,
    );

    expect(mockResolver).toHaveBeenCalledWith(
      mockUser,
      'live-access-token',
      'api://mcp-server-id/Mcp.Tools.ReadWrite',
      true,
      identityContext,
      undefined,
    );
  });

  it('respects custom expires_in from resolver', async () => {
    const shortLivedResolver: OboTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'short-lived-token',
      expires_in: 300,
    });

    const result = await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      shortLivedResolver,
      liveProvider,
    );

    expect(result.expires_at).toBe(result.obtained_at + 270 * 1000);
  });

  it('respects absolute expires_at from cached resolver responses', async () => {
    const absoluteExpiresAt = Date.now() + 120 * 1000;
    const cachedResolver: OboTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'cached-token',
      expires_in: 3600,
      expires_at: absoluteExpiresAt,
    });

    const result = await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      cachedResolver,
      liveProvider,
    );

    expect(result.expires_at).toBe(absoluteExpiresAt - 30 * 1000);
  });

  /** A credential the IdP declares already spent must not reach the MCP connection: `callTool`
   *  checks only for an access token before setting the Authorization header. */
  it.each([0, -60])(
    'rejects an exchange response whose declared expiry has already elapsed: %s',
    async (expiresIn) => {
      const expiredResolver: OboTokenResolver = jest.fn().mockResolvedValue({
        access_token: 'already-expired-token',
        expires_in: expiresIn,
      });

      await expect(
        resolveOboToken(mockUser as IUser, oboConfig, expiredResolver, liveProvider),
      ).rejects.toMatchObject({ reason: 'exchange_failed', retryable: true });
    },
  );

  it('rejects an exchange response carrying an absolute expiry in the past', async () => {
    const expiredResolver: OboTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'already-expired-token',
      expires_in: 3600,
      expires_at: Date.now() - 60_000,
    });

    await expect(
      resolveOboToken(mockUser as IUser, oboConfig, expiredResolver, liveProvider),
    ).rejects.toMatchObject({ reason: 'exchange_failed' });
  });

  it('keeps a positive expires_at lifetime for very short-lived OBO tokens', async () => {
    const shortLivedResolver: OboTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'very-short-lived-token',
      expires_in: 10,
    });

    const result = await resolveOboToken(
      mockUser as IUser,
      oboConfig,
      shortLivedResolver,
      liveProvider,
    );

    expect(result.expires_at).toBe(result.obtained_at + 1000);
  });
});

describe('isOboConfigStillTrusted', () => {
  const adminPerms = {
    [PermissionTypes.MCP_SERVERS]: {
      [Permissions.CONFIGURE_OBO]: true,
    },
  };
  const userPerms = {
    [PermissionTypes.MCP_SERVERS]: {
      [Permissions.CONFIGURE_OBO]: false,
    },
  };
  const noOboPerms = {
    [PermissionTypes.MCP_SERVERS]: {},
  };

  it('returns false when authorId is missing', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: undefined,
      getUserRoleByAuthorId: jest.fn(),
      getRolePermissions: jest.fn(),
    });
    expect(result).toBe(false);
  });

  it('returns false when the author has no role (deleted user)', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: 'gone',
      getUserRoleByAuthorId: jest.fn().mockResolvedValue(null),
      getRolePermissions: jest.fn(),
    });
    expect(result).toBe(false);
  });

  it('returns false when role lookup throws', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: 'u1',
      getUserRoleByAuthorId: jest.fn().mockResolvedValue('ADMIN'),
      getRolePermissions: jest.fn().mockRejectedValue(new Error('db down')),
    });
    expect(result).toBe(false);
  });

  it('returns false when the role lacks CONFIGURE_OBO sub-key (older deployment)', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: 'u1',
      getUserRoleByAuthorId: jest.fn().mockResolvedValue('ADMIN'),
      getRolePermissions: jest.fn().mockResolvedValue(noOboPerms),
    });
    expect(result).toBe(false);
  });

  it('returns false when CONFIGURE_OBO is explicitly false', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: 'u1',
      getUserRoleByAuthorId: jest.fn().mockResolvedValue('USER'),
      getRolePermissions: jest.fn().mockResolvedValue(userPerms),
    });
    expect(result).toBe(false);
  });

  it('returns true when the author still has CONFIGURE_OBO', async () => {
    const result = await isOboConfigStillTrusted({
      authorId: 'u1',
      getUserRoleByAuthorId: jest.fn().mockResolvedValue('ADMIN'),
      getRolePermissions: jest.fn().mockResolvedValue(adminPerms),
    });
    expect(result).toBe(true);
  });
});
