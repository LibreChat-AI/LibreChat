import { BackgroundSignInError, BackgroundSignInRefusedError } from './errors';
import { createOpenIDBackgroundProvider, readOpenIDLogin } from './provider';

const issuer = 'https://issuer.example.test';
const redirectUri = 'https://chat.example.test/oauth/openid/callback';

function setup(
  metadata: { issuer?: string; scopes_supported?: string[]; revocation_endpoint?: string } = {},
  settings: { scope?: string; audience?: string } = { scope: 'openid email' },
) {
  const config = { serverMetadata: () => ({ issuer, ...metadata }) };
  const tokens = {
    access_token: 'access',
    refresh_token: 'refresh',
    id_token: 'id',
    expiresIn: () => 600,
    claims: () => ({ sub: 'subject', iss: issuer, exp: 300 }),
  };
  const client = {
    buildAuthorizationUrl: jest.fn(
      (_config: typeof config, params: URLSearchParams) => new URL(`${issuer}/authorize?${params}`),
    ),
    authorizationCodeGrant: jest.fn(async () => tokens),
    refreshTokenGrant: jest.fn(async () => tokens),
    tokenRevocation: jest.fn(async () => undefined),
  };
  const getConfig = jest.fn(() => config);
  const provider = createOpenIDBackgroundProvider({
    client,
    getConfig,
    getLogin: () => ({ redirectUri, ...settings }),
    getRefreshParams: () => ({ audience: 'refresh-api' }),
    now: () => 1_000,
  });
  return { client, config, provider, getConfig };
}

const request = { state: 'state', nonce: 'nonce', codeChallenge: 'challenge' };

describe('createOpenIDBackgroundProvider', () => {
  it('binds the request with state, nonce and PKCE on the ordinary callback', async () => {
    const { provider } = setup();
    const { searchParams } = new URL(await provider.authorizationUrl(request));

    expect(Object.fromEntries(searchParams)).toEqual({
      state: 'state',
      nonce: 'nonce',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      scope: 'openid email',
    });
  });

  it('asks for offline access only where the provider offers it', async () => {
    const { provider } = setup({ scopes_supported: ['openid', 'offline_access'] });
    const { searchParams } = new URL(await provider.authorizationUrl(request));

    expect(searchParams.get('scope')).toBe('openid email offline_access');
  });

  it('asks for the audience it is given, and for openid alone without a scope', async () => {
    const { provider } = setup({}, { audience: 'api' });
    const { searchParams } = new URL(await provider.authorizationUrl(request));

    expect(searchParams.get('audience')).toBe('api');
    expect(searchParams.get('scope')).toBe('openid');
  });

  it('refreshes with the parameters of the deployment', async () => {
    const { client, config, provider } = setup();
    await provider.refresh('r');

    expect(client.refreshTokenGrant).toHaveBeenCalledWith(config, 'r', {
      audience: 'refresh-api',
    });
  });

  it('asks Google for a refresh token its own way', async () => {
    const { provider } = setup({ issuer: 'https://accounts.google.com' });
    const { searchParams } = new URL(await provider.authorizationUrl(request));

    expect(searchParams.get('access_type')).toBe('offline');
    expect(searchParams.get('prompt')).toBe('consent');
  });

  it('checks every binding when it exchanges the code', async () => {
    const { client, config, provider } = setup();
    const callback = new URL(`${redirectUri}?code=c&state=state`);
    const grant = await provider.exchange(callback, {
      state: 'state',
      nonce: 'nonce',
      codeVerifier: 'verifier',
    });

    expect(client.authorizationCodeGrant).toHaveBeenCalledWith(config, callback, {
      pkceCodeVerifier: 'verifier',
      expectedState: 'state',
      expectedNonce: 'nonce',
      idTokenExpected: true,
    });
    expect(grant).toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      idToken: 'id',
      expiresAt: 601_000,
      idTokenExpiresAt: 300_000,
      subject: 'subject',
      issuer,
    });
  });

  it('tells a refused refresh token from every other failure', async () => {
    const { client, provider } = setup();
    client.refreshTokenGrant.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { error: 'invalid_grant' }),
    );
    await expect(provider.refresh('r')).rejects.toBeInstanceOf(BackgroundSignInRefusedError);

    for (const error of ['invalid_client', 'temporarily_unavailable', undefined]) {
      client.refreshTokenGrant.mockRejectedValueOnce(Object.assign(new Error('failed'), { error }));
      await expect(provider.refresh('r')).rejects.not.toBeInstanceOf(BackgroundSignInRefusedError);
    }
  });

  it('revokes a refresh token where the provider offers that', async () => {
    const without = setup();
    await without.provider.revoke('r');
    expect(without.client.tokenRevocation).not.toHaveBeenCalled();

    const { client, config, provider } = setup({ revocation_endpoint: `${issuer}/revoke` });
    await provider.revoke('r');
    expect(client.tokenRevocation).toHaveBeenCalledWith(config, 'r', {
      token_type_hint: 'refresh_token',
    });
  });

  it('is unavailable until OpenID sign-in is set up', async () => {
    const { provider, getConfig } = setup();
    getConfig.mockImplementation(() => {
      throw new Error('not configured');
    });

    await expect(provider.refresh('r')).rejects.toBeInstanceOf(BackgroundSignInError);
    expect(() => provider.issuer()).toThrow(BackgroundSignInError);
  });

  it('defaults blank DOMAIN_SERVER and OPENID_CALLBACK_URL to valid absolute URLs', () => {
    expect(readOpenIDLogin({ DOMAIN_SERVER: '   ', OPENID_CALLBACK_URL: ' ' }).redirectUri).toBe(
      'http://localhost:3080/oauth/openid/callback',
    );
    expect(readOpenIDLogin({ DOMAIN_SERVER: 'https://chat.example.com/' }).redirectUri).toBe(
      'https://chat.example.com/oauth/openid/callback',
    );
  });
});
