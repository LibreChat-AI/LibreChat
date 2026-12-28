import jwt from 'jsonwebtoken';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { TokenMethods } from '@librechat/data-schemas';
import { MCPTokenStorage } from './tokens';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  getTenantId: jest.fn(),
  encryptV2: jest.fn(async (value: string) => `encrypted:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^encrypted:/, '')),
}));

// Avoid pulling in librechat-data-provider via ~/mcp/utils; storeTokens does not use it.
jest.mock('~/mcp/utils', () => ({
  isInvalidClientMessage: jest.fn(() => false),
}));

const DEFAULT_TTL_SECONDS = 365 * 24 * 60 * 60;

/** Signs a JWT carrying the given `exp` (epoch seconds). Signature is irrelevant — storeTokens only decodes. */
function makeJwt(expEpochSeconds: number): string {
  return jwt.sign({ exp: expEpochSeconds, sub: 'test-user' }, 'test-secret');
}

/** Runs storeTokens with only createToken wired up and returns the stored access-token record. */
async function storeAndCapture(tokens: OAuthTokens) {
  const createToken = jest.fn().mockResolvedValue({});
  await MCPTokenStorage.storeTokens({
    userId: 'user-1',
    serverName: 'salesforce',
    tokens,
    createToken: createToken as unknown as TokenMethods['createToken'],
  });
  const accessTokenCall = createToken.mock.calls.find((call) => call[0]?.type === 'mcp_oauth');
  expect(accessTokenCall).toBeDefined();
  return accessTokenCall![0] as { expiresIn: number };
}

describe('MCPTokenStorage.storeTokens expiry handling', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('uses the JWT `exp` claim when the provider omits expires_in/expires_at', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 1800; // 30 minutes
    const stored = await storeAndCapture({
      access_token: makeJwt(expSeconds),
      token_type: 'Bearer',
    });

    // ~1800s, not the 365-day default.
    expect(stored.expiresIn).toBeGreaterThanOrEqual(1798);
    expect(stored.expiresIn).toBeLessThanOrEqual(1800);
    expect(stored.expiresIn).toBeLessThan(DEFAULT_TTL_SECONDS);
  });

  it('falls back to the default TTL for opaque (non-JWT) tokens with no expiry', async () => {
    const stored = await storeAndCapture({
      access_token: '00Dxx0000001gPF!AQ4AQP_opaque_salesforce_session_token',
      token_type: 'Bearer',
    });

    expect(stored.expiresIn).toBe(DEFAULT_TTL_SECONDS);
  });

  it('still prefers an explicit expires_in over the JWT exp', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 1800;
    const stored = await storeAndCapture({
      access_token: makeJwt(expSeconds),
      token_type: 'Bearer',
      expires_in: 900,
    });

    expect(stored.expiresIn).toBe(900);
  });

  it('ignores a JWT exp that is already in the past and uses the default TTL', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) - 100; // already expired
    const stored = await storeAndCapture({
      access_token: makeJwt(expSeconds),
      token_type: 'Bearer',
    });

    expect(stored.expiresIn).toBe(DEFAULT_TTL_SECONDS);
  });

  it('parses a numeric string expires_in instead of falling back to JWT exp or default TTL', async () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 1800;
    const opaqueStored = await storeAndCapture({
      access_token: 'opaque-entra-access-token',
      token_type: 'Bearer',
      expires_in: '3599' as unknown as number,
    });
    const jwtStored = await storeAndCapture({
      access_token: makeJwt(expSeconds),
      token_type: 'Bearer',
      expires_in: '3599' as unknown as number,
    });

    expect(opaqueStored.expiresIn).toBe(3599);
    expect(jwtStored.expiresIn).toBe(3599);
  });

  it.each([
    { label: 'zero string', raw: '0', expected: 0 },
    { label: 'negative string', raw: '-60', expected: -60 },
    { label: 'non-numeric string', raw: 'not-a-number', expected: DEFAULT_TTL_SECONDS },
    { label: 'empty string', raw: '', expected: DEFAULT_TTL_SECONDS },
  ])('handles $label expires_in consistently', async ({ raw, expected }) => {
    const stored = await storeAndCapture({
      access_token: 'opaque-access-token',
      token_type: 'Bearer',
      expires_in: raw as unknown as number,
    });

    expect(stored.expiresIn).toBe(expected);
  });
});

describe('MCPTokenStorage.storeTokens refresh token expiry', () => {
  /** Keycloak reports the refresh lifetime as `refresh_expires_in`, and `0` for an offline token. */
  it.each([
    { reported: { refresh_token_expires_in: 7200 }, expected: 7200 },
    { reported: { refresh_expires_in: 1800 }, expected: 1800 },
    { reported: { refresh_expires_in: 0 }, expected: DEFAULT_TTL_SECONDS },
  ])('stores the refresh token for $reported', async ({ reported, expected }) => {
    const createToken = jest.fn().mockResolvedValue({});
    await MCPTokenStorage.storeTokens({
      userId: 'user-1',
      serverName: 'keycloak',
      tokens: {
        access_token: 'access-token',
        token_type: 'Bearer',
        refresh_token: 'refresh-token',
        ...reported,
      },
      createToken: createToken as unknown as TokenMethods['createToken'],
    });

    const refresh = createToken.mock.calls.find((call) => call[0]?.type === 'mcp_oauth_refresh');
    expect(refresh).toBeDefined();
    expect(refresh![0].expiresIn).toBeGreaterThanOrEqual(expected - 1);
    expect(refresh![0].expiresIn).toBeLessThanOrEqual(expected);
  });
});
