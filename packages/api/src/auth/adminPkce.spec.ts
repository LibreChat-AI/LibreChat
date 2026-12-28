import { Keyv } from 'keyv';
import type { Request, Response } from 'express';

jest.mock(
  '@librechat/data-schemas',
  () => ({
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  }),
  { virtual: true },
);

import {
  stripCodeChallenge,
  storeAndStripChallenge,
  preserveAdminOAuthState,
  consumeAdminPkceChallenge,
  createAdminOAuthState,
  createRequireAdminPkceChallenge,
} from './exchange';
import type { PkceStrippableRequest, PkceSupportMetadata } from './exchange';

function makeReq(overrides: Partial<PkceStrippableRequest> = {}): PkceStrippableRequest {
  return { query: {}, originalUrl: '', url: '', ...overrides };
}

describe('stripCodeChallenge', () => {
  const challenge = 'a'.repeat(64);
  const callbackUrl = 'https://admin.example.com/auth/openid/callback';
  const encodedCallbackUrl = 'https%3A%2F%2Fadmin.example.com%2Fauth%2Fopenid%2Fcallback';

  it('removes code_challenge from req.query and both URL strings (sole param)', () => {
    const req = makeReq({
      query: { code_challenge: challenge },
      originalUrl: `/api/admin/oauth/openid?code_challenge=${challenge}`,
      url: `/oauth/openid?code_challenge=${challenge}`,
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.originalUrl).toBe('/api/admin/oauth/openid');
    expect(req.url).toBe('/oauth/openid');
  });

  it('removes admin-panel-only params before the request reaches Passport', () => {
    const originalUrl =
      `/api/admin/oauth/openid?code_challenge=${challenge}` +
      `&redirect_uri=${encodedCallbackUrl}&redirectTo=%2Fsettings&foo=bar`;
    const url =
      `/oauth/openid?code_challenge=${challenge}` +
      `&redirect_uri=${encodedCallbackUrl}&redirectTo=%2Fsettings&foo=bar`;
    const req = makeReq({
      query: {
        code_challenge: challenge,
        redirect_uri: callbackUrl,
        redirectTo: '/settings',
        foo: 'bar',
      },
      originalUrl,
      url,
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.query.redirect_uri).toBeUndefined();
    expect(req.query.redirectTo).toBeUndefined();
    expect(req.query.foo).toBe('bar');
    expect(req.originalUrl).toBe('/api/admin/oauth/openid?foo=bar');
    expect(req.url).toBe('/oauth/openid?foo=bar');
  });

  it('removes redirect_uri when it is the only admin-panel-only param', () => {
    const req = makeReq({
      query: { redirect_uri: callbackUrl },
      originalUrl: `/oauth/openid?redirect_uri=${encodedCallbackUrl}`,
      url: `/oauth/openid?redirect_uri=${encodedCallbackUrl}`,
    });

    stripCodeChallenge(req);

    expect(req.query.redirect_uri).toBeUndefined();
    expect(req.originalUrl).toBe('/oauth/openid');
    expect(req.url).toBe('/oauth/openid');
  });

  it('preserves other params when code_challenge is last', () => {
    const req = makeReq({
      query: { foo: 'bar', code_challenge: challenge },
      originalUrl: `/oauth/openid?foo=bar&code_challenge=${challenge}`,
      url: `/oauth/openid?foo=bar&code_challenge=${challenge}`,
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.query.foo).toBe('bar');
    expect(req.originalUrl).toBe('/oauth/openid?foo=bar');
    expect(req.url).toBe('/oauth/openid?foo=bar');
  });

  it('preserves other params when code_challenge is first of multiple', () => {
    const req = makeReq({
      query: { code_challenge: challenge, foo: 'bar' },
      originalUrl: `/oauth/openid?code_challenge=${challenge}&foo=bar`,
      url: `/oauth/openid?code_challenge=${challenge}&foo=bar`,
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.originalUrl).toBe('/oauth/openid?foo=bar');
    expect(req.url).toBe('/oauth/openid?foo=bar');
  });

  it('preserves other params when code_challenge is in the middle', () => {
    const req = makeReq({
      query: { a: '1', code_challenge: challenge, b: '2' },
      originalUrl: `/oauth/openid?a=1&code_challenge=${challenge}&b=2`,
      url: `/oauth/openid?a=1&code_challenge=${challenge}&b=2`,
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.originalUrl).toBe('/oauth/openid?a=1&b=2');
    expect(req.url).toBe('/oauth/openid?a=1&b=2');
  });

  it('handles empty code_challenge= value', () => {
    const req = makeReq({
      query: { code_challenge: '' },
      originalUrl: '/oauth/openid?code_challenge=',
      url: '/oauth/openid?code_challenge=',
    });

    stripCodeChallenge(req);

    expect(req.query.code_challenge).toBeUndefined();
    expect(req.originalUrl).toBe('/oauth/openid');
    expect(req.url).toBe('/oauth/openid');
  });

  it('is a no-op when no code_challenge is present', () => {
    const req = makeReq({
      query: { foo: 'bar' },
      originalUrl: '/oauth/openid?foo=bar',
      url: '/oauth/openid?foo=bar',
    });

    stripCodeChallenge(req);

    expect(req.query.foo).toBe('bar');
    expect(req.originalUrl).toBe('/oauth/openid?foo=bar');
    expect(req.url).toBe('/oauth/openid?foo=bar');
  });

  it('is a no-op on a bare path with no query string', () => {
    const req = makeReq({
      query: {},
      originalUrl: '/oauth/openid',
      url: '/oauth/openid',
    });

    stripCodeChallenge(req);

    expect(req.originalUrl).toBe('/oauth/openid');
    expect(req.url).toBe('/oauth/openid');
  });
});

describe('storeAndStripChallenge', () => {
  const challenge = 'a'.repeat(64);
  const callbackUrl = 'https://admin.example.com/auth/openid/callback';
  const encodedCallbackUrl = 'https%3A%2F%2Fadmin.example.com%2Fauth%2Fopenid%2Fcallback';

  it('stores valid challenge in cache and strips from request', async () => {
    const cache = new Keyv();
    const setSpy = jest.spyOn(cache, 'set');
    const url = `/oauth/openid?code_challenge=${challenge}&redirect_uri=${encodedCallbackUrl}`;
    const req = makeReq({
      query: {
        code_challenge: challenge,
        redirect_uri: callbackUrl,
      },
      originalUrl: url,
      url,
    });

    const result = await storeAndStripChallenge(cache, req, 'test-state', 'openid');

    expect(result).toBe(true);
    expect(setSpy).toHaveBeenCalledWith(`pkce:openid:test-state`, challenge, expect.any(Number));
    expect(req.query.code_challenge).toBeUndefined();
    expect(req.query.redirect_uri).toBeUndefined();
    expect(req.originalUrl).toBe('/oauth/openid');
    expect(req.url).toBe('/oauth/openid');
  });

  it('fails closed when no code_challenge is present', async () => {
    const cache = new Keyv();
    const setSpy = jest.spyOn(cache, 'set');
    const req = makeReq({
      query: {},
      originalUrl: '/oauth/openid',
      url: '/oauth/openid',
    });

    const result = await storeAndStripChallenge(cache, req, 'test-state', 'openid');

    expect(result).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('fails closed when code_challenge is invalid', async () => {
    const cache = new Keyv();
    const setSpy = jest.spyOn(cache, 'set');
    const url = `/oauth/openid?code_challenge=too-short&redirect_uri=${encodedCallbackUrl}`;
    const req = makeReq({
      query: {
        code_challenge: 'too-short',
        redirect_uri: callbackUrl,
      },
      originalUrl: url,
      url,
    });

    const result = await storeAndStripChallenge(cache, req, 'test-state', 'openid');

    expect(result).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('returns false and does not strip on cache failure', async () => {
    const cache = new Keyv();
    jest.spyOn(cache, 'set').mockRejectedValueOnce(new Error('cache down'));
    const url = `/oauth/openid?code_challenge=${challenge}&redirect_uri=${encodedCallbackUrl}`;
    const req = makeReq({
      query: {
        code_challenge: challenge,
        redirect_uri: callbackUrl,
      },
      originalUrl: url,
      url,
    });

    const result = await storeAndStripChallenge(cache, req, 'test-state', 'openid');

    expect(result).toBe(false);
    expect(req.query.code_challenge).toBe(challenge);
    expect(req.query.redirect_uri).toBe(callbackUrl);
    expect(req.originalUrl).toBe(url);
    expect(req.url).toBe(url);
  });

  it('requires the correct provider and consumes the challenge only once', async () => {
    const cache = new Keyv();
    const state = 'b'.repeat(64);
    const req = makeReq({ query: { code_challenge: challenge } });
    expect(await storeAndStripChallenge(cache, req, state, 'google')).toBe(true);
    await expect(consumeAdminPkceChallenge(cache, state, 'github')).resolves.toBeUndefined();
    await expect(consumeAdminPkceChallenge(cache, undefined, 'google')).resolves.toBeUndefined();
    await expect(consumeAdminPkceChallenge(cache, state, 'google')).resolves.toBe(challenge);
    await expect(consumeAdminPkceChallenge(cache, state, 'google')).resolves.toBeUndefined();
  });

  it('accepts the signed RelayState format used by admin SAML', async () => {
    const cache = new Keyv();
    const state = `abc123.${'b'.repeat(22)}.${'c'.repeat(43)}`;
    const req = makeReq({ query: { code_challenge: challenge } });
    expect(await storeAndStripChallenge(cache, req, state, 'saml')).toBe(true);
    await expect(consumeAdminPkceChallenge(cache, state, 'saml')).resolves.toBe(challenge);
  });

  it('reads code_challenge before stripping (ordering guarantee)', async () => {
    const cache = new Keyv();
    const setSpy = jest.spyOn(cache, 'set');
    const req = makeReq({
      query: { code_challenge: challenge },
      originalUrl: `/oauth/openid?code_challenge=${challenge}`,
      url: `/oauth/openid?code_challenge=${challenge}`,
    });

    await storeAndStripChallenge(cache, req, 'test-state', 'openid');

    const storedValue = setSpy.mock.calls[0][1];
    expect(storedValue).toBe(challenge);
  });
});

describe('admin OAuth browser binding', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, JWT_SECRET: 'admin-oauth-test' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function browserStart() {
    const cookie = jest.fn<void, [string, string, object]>();
    const req = { secure: false, cookies: {}, res: { cookie } } as unknown as Request;
    return { req, cookie };
  }

  it('keeps both outstanding starts valid and consumes each challenge once', async () => {
    const cache = new Keyv();
    const first = browserStart();
    const second = browserStart();
    // Both requests began before the browser received either state cookie.
    const firstState = (await createAdminOAuthState(first.req, 'google'))!;
    const secondState = (await createAdminOAuthState(second.req, 'google'))!;
    const [firstName, firstBinding] = first.cookie.mock.calls[0];
    const [secondName, secondBinding] = second.cookie.mock.calls[0];
    expect(firstName).not.toBe(secondName);
    const cookies = { [firstName]: firstBinding, [secondName]: secondBinding };
    const challenge = 'a'.repeat(64);
    await storeAndStripChallenge(
      cache,
      makeReq({ query: { code_challenge: challenge } }),
      firstState,
      'google',
    );
    await storeAndStripChallenge(
      cache,
      makeReq({ query: { code_challenge: challenge } }),
      secondState,
      'google',
    );

    const callback = createRequireAdminPkceChallenge({
      getCache: () => cache,
      getAdminPanelUrl: () => 'https://admin.example.com',
    })('google');
    const next = jest.fn();
    const redirect = jest.fn();
    const res = { redirect } as unknown as Response;
    const firstRequest = { secure: false, cookies, oauthState: firstState } as unknown as Request;
    const secondRequest = { secure: false, cookies, oauthState: secondState } as unknown as Request;
    await callback(firstRequest, res, next);
    await callback(secondRequest, res, next);
    expect(next).toHaveBeenCalledTimes(2);
    await callback(firstRequest, res, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(redirect).toHaveBeenCalledWith(
      'https://admin.example.com/auth/google/callback?error=auth_failed',
    );
  });

  it('sets a secure cross-site Apple cookie when Express receives HTTP', async () => {
    const { req, cookie } = browserStart();
    expect(await createAdminOAuthState(req, 'apple')).toBeDefined();
    expect(cookie).toHaveBeenCalledWith(
      expect.stringMatching(/^__Host-oauth_state_admin_apple\./),
      expect.any(String),
      expect.objectContaining({ sameSite: 'none', secure: true, httpOnly: true, path: '/' }),
    );
  });
});

describe('preserveAdminOAuthState', () => {
  const state = 'b'.repeat(64);

  /** Mirrors openid-client's `serverMetadata().supportsPKCE`, which defaults to S256. */
  const metadataWith = (methods?: string[]): PkceSupportMetadata => ({
    supportsPKCE: (method = 'S256') => methods?.includes(method) === true,
  });

  it('adds a nonce when the IdP does not advertise PKCE, so the admin state is kept', () => {
    const params = new URLSearchParams({ scope: 'openid', state });

    const result = preserveAdminOAuthState(params, metadataWith());

    expect(result).toBe(params);
    expect(params.get('state')).toBe(state);
    expect(params.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('adds a nonce when the IdP advertises only the plain method', () => {
    const params = new URLSearchParams({ state });

    preserveAdminOAuthState(params, metadataWith(['plain']));

    expect(params.has('nonce')).toBe(true);
  });

  it('generates a fresh nonce for each request', () => {
    const first = preserveAdminOAuthState(new URLSearchParams({ state }), metadataWith());
    const second = preserveAdminOAuthState(new URLSearchParams({ state }), metadataWith());

    expect(first.get('nonce')).not.toBe(second.get('nonce'));
  });

  it('leaves the request alone when the IdP advertises S256', () => {
    const params = new URLSearchParams({ scope: 'openid', state });

    preserveAdminOAuthState(params, metadataWith(['plain', 'S256']));

    expect(params.has('nonce')).toBe(false);
    expect(params.get('state')).toBe(state);
  });

  it('keeps a nonce the request already carries', () => {
    const params = new URLSearchParams({ state, nonce: 'configured-nonce' });

    preserveAdminOAuthState(params, metadataWith());

    expect(params.get('nonce')).toBe('configured-nonce');
  });

  it('adds nothing when the request has no state to keep', () => {
    const params = new URLSearchParams({ scope: 'openid' });

    preserveAdminOAuthState(params, metadataWith());

    expect(params.has('nonce')).toBe(false);
  });
});
