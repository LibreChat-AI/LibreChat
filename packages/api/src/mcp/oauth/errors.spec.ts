import { inspect } from 'util';
import {
  ServerError,
  CustomOAuthError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidClientError,
  InvalidRequestError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getSafeOAuthError, getSafeOAuthErrorCode, normalizeOAuthErrorCode } from './errors';

const secret = 'sentinel-provider-credential';

describe('getSafeOAuthError', () => {
  it.each([
    new Error(secret),
    Object.assign(new Error(secret), {
      config: { data: secret },
      response: { status: 401, data: { refresh_token: secret } },
      cause: new Error(secret),
    }),
    secret,
  ])('drops provider text, request metadata and causes', (error) => {
    const safe = getSafeOAuthError(error, 'OAuth token exchange failed');
    expect(safe.message).toBe('OAuth token exchange failed');
    expect(safe.cause).toBeUndefined();
    expect(inspect(safe, { depth: null })).not.toContain(secret);
  });

  it.each([
    [new InvalidClientError(secret, `https://example.com/${secret}`), 'invalid_client'],
    [new UnauthorizedClientError(secret), 'unauthorized_client'],
    [new Error(`client_id mismatch: ${secret}`), 'invalid_client'],
    [new Error(`invalid_grant: ${secret}`), 'invalid_grant'],
    [new ServerError(`unknown client: ${secret}`), 'invalid_client'],
    [new InvalidRequestError(`client_id mismatch: ${secret}`), 'invalid_client'],
    [new InvalidGrantError(`client not found: ${secret}`), 'invalid_client'],
    [new ServerError(`client not found: ${secret}`), 'invalid_client'],
    [new ServerError(`client_id mismatch: ${secret}`), 'invalid_client'],
  ])('retains only allowlisted recovery codes', (error, code) => {
    const safe = getSafeOAuthError(error, 'OAuth token exchange failed');
    expect(safe.message).toBe(`OAuth token exchange failed (${code})`);
    expect(inspect(safe, { depth: null })).not.toContain(secret);
  });

  it('retains bounded HTTP status', () => {
    expect(
      getSafeOAuthError(
        Object.assign(new Error(secret), { response: { status: 401 } }),
        'OAuth token exchange failed',
      ),
    ).toMatchObject({ status: 401 });
  });

  it('attaches allowlisted OAuth error codes readable via getSafeOAuthErrorCode', () => {
    const safe = getSafeOAuthError(new InvalidScopeError(secret), 'OAuth token exchange failed');
    expect(getSafeOAuthErrorCode(safe)).toBe('invalid_scope');
    expect(getSafeOAuthErrorCode(new InvalidScopeError(secret))).toBe('invalid_scope');
    expect(getSafeOAuthErrorCode(new ServerError(`unknown client: ${secret}`))).toBe(
      'invalid_client',
    );
    expect(getSafeOAuthErrorCode(new CustomOAuthError('custom_secret', secret))).toBeUndefined();
    expect(getSafeOAuthErrorCode(new Error('invalid_scope in plain error'))).toBeUndefined();
    expect(getSafeOAuthErrorCode(getSafeOAuthError(new Error(secret), 'failed'))).toBeUndefined();
  });
});

describe('normalizeOAuthErrorCode', () => {
  it('accepts allowlisted codes regardless of case or surrounding whitespace', () => {
    expect(normalizeOAuthErrorCode('invalid_scope')).toBe('invalid_scope');
    expect(normalizeOAuthErrorCode(' INVALID_SCOPE ')).toBe('invalid_scope');
    expect(normalizeOAuthErrorCode('Access_Denied')).toBe('access_denied');
  });

  it.each([
    'unknown_code',
    'invalid_scope extra',
    '',
    '   ',
    undefined,
    null,
    42,
    ['invalid_scope'],
    { error: 'invalid_scope' },
  ])('rejects non-allowlisted or non-string value %p', (value) => {
    expect(normalizeOAuthErrorCode(value)).toBeUndefined();
  });
});
