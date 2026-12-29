import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ErrorTypes, SystemRoles } from 'librechat-data-provider';
import { logger, tenantStorage, createMethods, createModels } from '@librechat/data-schemas';
import type { IUser, AppConfig, UserMethods } from '@librechat/data-schemas';
import type { CommandStartedEvent } from 'mongodb';
import {
  openIdProfile,
  findOpenIDUser,
  getOpenIdEmail,
  isOpenIdEmailVerified,
  applyOpenIDProfile,
  applyGoogleOfflineAuth,
  bindOpenIdEmailAccount,
  getOpenIdIssuer,
  createOpenIDUser,
  isOpenIdIssuerMatch,
  normalizeOpenIdIssuer,
} from './openid';
import { recordOpenIDUserLookup } from '~/app/metrics';

function newId() {
  return new Types.ObjectId();
}

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('~/app/metrics', () => ({
  isMetricsConfigured: jest.fn(() => true),
  recordOpenIDUserLookup: jest.fn(),
}));

describe('normalizeOpenIdIssuer', () => {
  it('normalizes blank, trailing-slash, and discovery-document issuers', () => {
    expect(normalizeOpenIdIssuer('')).toBeUndefined();
    expect(normalizeOpenIdIssuer('   ')).toBeUndefined();
    expect(normalizeOpenIdIssuer('https://issuer.example.com/')).toBe('https://issuer.example.com');
    expect(
      normalizeOpenIdIssuer('https://issuer.example.com/.well-known/openid-configuration/'),
    ).toBe('https://issuer.example.com');
    expect(
      normalizeOpenIdIssuer('https://issuer.example.com/realm/.well-known/openid-configuration'),
    ).toBe('https://issuer.example.com/realm');
  });
});

describe('isOpenIdIssuerMatch', () => {
  it('matches after normalization, ignoring a trailing slash', () => {
    expect(isOpenIdIssuerMatch('https://issuer.example.com', 'https://issuer.example.com/')).toBe(
      true,
    );
  });

  it('matches a {tenantid} template against a concrete tenant segment', () => {
    expect(
      isOpenIdIssuerMatch(
        'https://login.microsoftonline.com/{tenantid}/v2.0',
        'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
      ),
    ).toBe(true);
  });

  it('rejects a template match with an extra path segment', () => {
    expect(
      isOpenIdIssuerMatch(
        'https://login.microsoftonline.com/{tenantid}/v2.0',
        'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/extra/v2.0',
      ),
    ).toBe(false);
  });

  it('rejects a template match against a different host', () => {
    expect(
      isOpenIdIssuerMatch(
        'https://login.microsoftonline.com/{tenantid}/v2.0',
        'https://attacker.example.com/11111111-2222-3333-4444-555555555555/v2.0',
      ),
    ).toBe(false);
  });

  it('rejects a non-template mismatch', () => {
    expect(isOpenIdIssuerMatch('https://issuer.example.com', 'https://other.example.com')).toBe(
      false,
    );
  });

  it('rejects when either issuer is missing', () => {
    expect(isOpenIdIssuerMatch(undefined, 'https://issuer.example.com')).toBe(false);
    expect(isOpenIdIssuerMatch('https://issuer.example.com', undefined)).toBe(false);
  });
});

describe('getOpenIdIssuer', () => {
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;

  afterEach(() => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
      return;
    }

    process.env.OPENID_ISSUER = originalOpenIdIssuer;
  });

  it('prefers token issuer and falls back to metadata and env issuer', () => {
    process.env.OPENID_ISSUER = 'https://env.example.com/.well-known/openid-configuration';

    expect(
      getOpenIdIssuer(
        { iss: 'https://token.example.com/' },
        { serverMetadata: () => ({ issuer: 'https://metadata.example.com' }) },
      ),
    ).toBe('https://token.example.com');
    expect(
      getOpenIdIssuer({}, { serverMetadata: () => ({ issuer: 'https://metadata.example.com/' }) }),
    ).toBe('https://metadata.example.com');
    expect(getOpenIdIssuer({})).toBe('https://env.example.com');
  });
});

describe('OpenID email evidence', () => {
  it('accepts only a boolean verification claim for the selected address', () => {
    const email = 'me@example.com';
    expect(isOpenIdEmailVerified(email, { email, email_verified: true })).toBe(true);
    expect(isOpenIdEmailVerified(email, { email, email_verified: 'false' })).toBe(false);
    expect(
      isOpenIdEmailVerified(email, { email: 'someone-else@example.com', email_verified: true }),
    ).toBe(false);
  });

  it.each([
    { email: 'new@example.com', emailVerified: false },
    { email: '"Alex Smith"@example.org', emailVerified: true },
  ])('preserves stored email when a subject supplies $email', ({ email, emailVerified }) => {
    const user = {
      _id: newId(),
      email: 'original@example.com',
      emailVerified: true,
    } as IUser;
    const updated = applyOpenIDProfile(user, {
      openidId: 'subject',
      email,
      emailVerified,
      name: 'User',
      username: 'user',
    });
    expect(updated).toMatchObject({ email: user.email, emailVerified: true, openidId: 'subject' });
  });
});

describe('findOpenIDUser', () => {
  let mockFindUser: jest.MockedFunction<UserMethods['findUser']>;
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;
  const issuer = 'https://issuer.example.com';

  beforeEach(() => {
    mockFindUser = jest.fn();
    delete process.env.OPENID_ISSUER;
    jest.clearAllMocks();
    (logger.warn as jest.Mock).mockClear();
    (logger.info as jest.Mock).mockClear();
  });

  afterAll(() => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
      return;
    }
    process.env.OPENID_ISSUER = originalOpenIdIssuer;
  });

  describe('Primary condition searches', () => {
    it('should find user by openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
      expect(recordOpenIDUserLookup).toHaveBeenCalledWith('found', expect.any(Number));
    });

    it('should find user by idOnTheSource', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        idOnTheSource: 'source_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: 'source_123',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        idOnTheSource: 'source_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should find user by both openidId and idOnTheSource', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        idOnTheSource: 'source_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: 'source_123',
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should bind primary lookup to issuer', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com/',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should allow legacy issuer-less lookup only for the configured OpenID login issuer', async () => {
      process.env.OPENID_ISSUER = 'https://issuer.example.com/';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        openidId: 'openid_123',
        openidIssuer: { $exists: false },
      });
      expect(result).toEqual({
        user: { ...mockUser, openidIssuer: 'https://issuer.example.com' },
        error: null,
        migration: true,
      });
    });

    it('should allow legacy issuer-less lookup when login issuer is a discovery document URL', async () => {
      process.env.OPENID_ISSUER = 'https://issuer.example.com/.well-known/openid-configuration';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        openidId: 'openid_123',
        openidIssuer: { $exists: false },
      });
      expect(result).toEqual({
        user: { ...mockUser, openidIssuer: 'https://issuer.example.com' },
        error: null,
        migration: true,
      });
    });

    it('should skip primary ID lookup when issuer context is missing', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        idOnTheSource: 'source_123',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({ email: 'user@example.com' });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });
  });

  describe('Email-based searches', () => {
    it('should find user by email when primary conditions fail and openidId matches', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(1, {
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(mockFindUser).toHaveBeenNthCalledWith(2, {
        email: 'user@example.com',
      });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should return null user when email is not found', async () => {
      mockFindUser
        .mockResolvedValueOnce(null) // Primary condition fails
        .mockResolvedValueOnce(null); // Email search fails

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(mockFindUser).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('should not search by email if not provided', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
      });

      expect(mockFindUser).toHaveBeenCalledTimes(1);
      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });
  });

  describe('Provider conflict handling', () => {
    it('should return error when user has different provider', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'google',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser
        .mockResolvedValueOnce(null) // Primary condition fails
        .mockResolvedValueOnce(mockUser); // Email search finds user with different provider

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject email fallback when existing openidId does not match token sub', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_456',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should allow email fallback when existing openidId matches token sub', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should reject email fallback when stored openidIssuer does not match token issuer', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-a.example.com',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-b.example.com',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject legacy email fallback when token issuer is not the configured OpenID login issuer', async () => {
      process.env.OPENID_ISSUER = 'https://issuer-a.example.com';
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer-b.example.com',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });
  });

  describe('User migration scenarios', () => {
    it('should prepare user for migration when email exists without openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        email: 'user@example.com',
        username: 'testuser',
        // No provider and no openidId - needs migration
      } as IUser;

      process.env.OPENID_ISSUER = issuer;
      mockFindUser.mockImplementation(async (filter) => (filter.email ? mockUser : null));

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: {
          ...mockUser,
          provider: 'openid',
          openidId: 'openid_123',
          openidIssuer: issuer,
        },
        error: null,
        migration: true,
        needsEmailBinding: true,
      });
    });

    it('should persist issuer when migrating a user by email', async () => {
      const mockUser: IUser = {
        _id: newId(),
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      process.env.OPENID_ISSUER = issuer;
      mockFindUser.mockImplementation(async (filter) => (filter.email ? mockUser : null));

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: 'https://issuer.example.com',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: {
          ...mockUser,
          provider: 'openid',
          openidId: 'openid_123',
          openidIssuer: 'https://issuer.example.com',
        },
        error: null,
        migration: true,
        needsEmailBinding: true,
      });
    });

    it('should reject when user already has a different openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'existing_openid',
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });

    it('should reject when user has no provider but a different openidId', async () => {
      const mockUser: IUser = {
        _id: newId(),
        openidId: 'existing_openid',
        email: 'user@example.com',
        username: 'testuser',
        // No provider field — tests a different branch than openid-provider mismatch
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(result).toEqual({
        user: null,
        error: ErrorTypes.AUTH_FAILED,
        migration: false,
      });
    });
  });

  describe('Custom strategy names', () => {
    it('should use custom strategy name in logs', async () => {
      const loggerWarn = logger.warn as jest.Mock;
      loggerWarn.mockClear();

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      await findOpenIDUser({
        openidId: 'openid_123',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
        strategyName: 'customStrategy',
      });

      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('[customStrategy]'));
    });

    it('should default to openid strategy name', async () => {
      const loggerWarn = logger.warn as jest.Mock;
      loggerWarn.mockClear();

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

      await findOpenIDUser({
        openidId: 'openid_123',
        findUser: mockFindUser,
        emailVerified: true,
        email: 'user@example.com',
      });

      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('[openid]'));
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string openidId', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: '',
        findUser: mockFindUser,
      });

      expect(mockFindUser).not.toHaveBeenCalled();
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('should handle empty string idOnTheSource', async () => {
      mockFindUser.mockResolvedValueOnce(null);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        idOnTheSource: '',
      });

      expect(mockFindUser).toHaveBeenCalledWith({
        openidId: 'openid_123',
        openidIssuer: issuer,
      });
      expect(result).toEqual({
        user: null,
        error: null,
        migration: false,
      });
    });

    it('never uses email without a stable OpenID subject', async () => {
      await findOpenIDUser({
        openidId: '',
        findUser: mockFindUser,
        idOnTheSource: '',
        email: 'user@example.com',
        emailVerified: true,
      });

      expect(mockFindUser).not.toHaveBeenCalled();
    });

    it('should pass email to findUser for case-insensitive lookup (findUser handles normalization)', async () => {
      const mockUser: IUser = {
        _id: newId(),
        provider: 'openid',
        openidId: 'openid_123',
        openidIssuer: issuer,
        email: 'user@example.com',
        username: 'testuser',
      } as IUser;

      mockFindUser.mockResolvedValueOnce(null).mockResolvedValueOnce(mockUser);

      const result = await findOpenIDUser({
        openidId: 'openid_123',
        openidIssuer: issuer,
        findUser: mockFindUser,
        emailVerified: true,
        email: 'User@Example.COM',
      });

      expect(mockFindUser).toHaveBeenNthCalledWith(2, { email: 'User@Example.COM' });
      expect(result).toEqual({
        user: mockUser,
        error: null,
        migration: false,
      });
    });

    it('should handle findUser throwing an error', async () => {
      mockFindUser.mockRejectedValueOnce(new Error('Database error'));

      await expect(
        findOpenIDUser({
          openidId: 'openid_123',
          openidIssuer: issuer,
          findUser: mockFindUser,
        }),
      ).rejects.toThrow('Database error');
      expect(recordOpenIDUserLookup).toHaveBeenCalledWith('error', expect.any(Number));
    });

    it.each([undefined, false])(
      'skips email fallback with emailVerified=%s',
      async (emailVerified) => {
        mockFindUser.mockResolvedValue(null);
        const result = await findOpenIDUser({
          openidId: 'new-subject',
          openidIssuer: issuer,
          findUser: mockFindUser,
          email: 'user@example.com',
          emailVerified,
        });
        expect(result.user).toBeNull();
        expect(mockFindUser).toHaveBeenCalledTimes(1);
        expect(mockFindUser).not.toHaveBeenCalledWith({ email: 'user@example.com' });
      },
    );
  });
});

type CapturedFindCommand = {
  find?: unknown;
  filter?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function planContainsStage(value: unknown, stage: string): boolean {
  if (!isRecord(value)) return false;
  if (value.stage === stage) return true;

  return Object.values(value).some((entry) => {
    if (Array.isArray(entry)) return entry.some((item) => planContainsStage(item, stage));
    return planContainsStage(entry, stage);
  });
}

function getTotalDocsExamined(explain: unknown): number | undefined {
  if (!isRecord(explain)) return undefined;
  const executionStats = explain.executionStats;
  if (!isRecord(executionStats)) return undefined;
  const totalDocsExamined = executionStats.totalDocsExamined;
  return typeof totalDocsExamined === 'number' ? totalDocsExamined : undefined;
}

describe('findOpenIDUser Mongo compatibility', () => {
  let mongoServer: MongoMemoryServer;
  let User: mongoose.Model<IUser>;
  let methods: ReturnType<typeof createMethods>;

  const issuer = 'https://issuer.example.com';
  const originalOpenIdIssuer = process.env.OPENID_ISSUER;

  async function seedUsers(count: number) {
    await User.insertMany(
      Array.from({ length: count }, (_, index) => ({
        email: `filler-${index}@example.com`,
        provider: 'openid',
        openidId: `filler-sub-${index}`,
        openidIssuer: issuer,
        idOnTheSource: `filler-oid-${index}`,
      })),
    );
  }

  async function captureFindFilters<T>(run: () => Promise<T>): Promise<{
    result: T;
    filters: unknown[];
  }> {
    const filters: unknown[] = [];
    const client = mongoose.connection.getClient();
    const listener = (event: CommandStartedEvent) => {
      const command = event.command as CapturedFindCommand;
      if (event.commandName === 'find' && command.find === User.collection.name) {
        filters.push(command.filter);
      }
    };

    client.on('commandStarted', listener);
    try {
      const result = await run();
      return { result, filters };
    } finally {
      client.off('commandStarted', listener);
    }
  }

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    /** Each test rebuilds the User indexes explicitly after resetting the database. */
    await mongoose.connect(mongoServer.getUri(), {
      monitorCommands: true,
      autoCreate: false,
      autoIndex: false,
    });
    createModels(mongoose);
    User = mongoose.models.User as mongoose.Model<IUser>;
    methods = createMethods(mongoose);
  });

  afterAll(async () => {
    if (originalOpenIdIssuer == null) {
      delete process.env.OPENID_ISSUER;
    } else {
      process.env.OPENID_ISSUER = originalOpenIdIssuer;
    }
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    process.env.OPENID_ISSUER = issuer;
    await mongoose.connection.dropDatabase();
    await User.syncIndexes();
  });

  const saved = { name: 'Eva Rivera', username: 'river' };
  const custom = { name: 'display', username: 'login' };
  const email = 'eva@example.com';

  it.each([
    { scenario: 'malformed email', claims: { email: 'badmail' }, expected: saved },
    { scenario: 'missing email', claims: {}, expected: saved },
    { scenario: 'missing custom claims', claims: { email }, fields: custom, expected: saved },
    {
      scenario: 'blank custom claims',
      claims: { email, display: ' ', login: '' },
      fields: custom,
      expected: saved,
    },
    {
      scenario: 'explicit email claims',
      claims: { email: 'badmail' },
      fields: { name: 'email', username: 'email' },
      expected: saved,
    },
    { scenario: 'usable email', claims: { email }, expected: { name: email, username: email } },
    {
      scenario: 'changed claims',
      claims: { given_name: 'Eve', username: 'eve' },
      expected: { name: 'Eve', username: 'eve' },
    },
    {
      scenario: 'personal name',
      claims: { display: 'Eve', login: 'eve' },
      fields: custom,
      nameUserSet: true,
      expected: { ...saved, username: 'eve' },
    },
  ])(
    'syncs usable OpenID profile fields for $scenario',
    async ({ claims, fields = {}, nameUserSet, expected }) => {
      const identity = { provider: 'openid', openidId: 'subject', openidIssuer: issuer };
      await User.create({ ...identity, email, ...saved, nameUserSet });
      const user = await methods.findUser(identity);
      if (!user) throw new Error('Missing OpenID account');
      const info = { sub: 'subject', name: 'Ignored by default', ...claims };
      const updated = applyOpenIDProfile(user, {
        ...openIdProfile(info, fields),
        openidId: info.sub,
        email: claims.email,
        emailVerified: true,
      });
      await methods.updateProviderUser(user._id.toString(), updated);
      expect(await methods.findUser(identity)).toMatchObject({ email, ...expected });
    },
  );

  it('keeps exact issuer lookup indexable on a seeded user collection', async () => {
    await seedUsers(1500);
    await User.create({
      email: 'target@example.com',
      provider: 'openid',
      openidId: 'target-sub',
      openidIssuer: issuer,
      idOnTheSource: 'target-oid',
    });

    const { result, filters } = await captureFindFilters(() =>
      findOpenIDUser({
        openidId: 'target-sub',
        idOnTheSource: 'target-oid',
        openidIssuer: issuer,
        findUser: methods.findUser,
      }),
    );

    expect(result.user?.email).toBe('target@example.com');
    expect(filters).toEqual([{ openidId: 'target-sub', openidIssuer: issuer }]);

    const filter = filters[0];
    if (!isRecord(filter)) throw new Error('Expected the captured MongoDB filter');
    const explain = await User.findOne(filter).explain('executionStats');
    expect(planContainsStage(explain, 'IXSCAN')).toBe(true);
    expect(getTotalDocsExamined(explain)).toBeLessThanOrEqual(1);
  });

  it('resolves legacy issuer-less users without nested or disjunctive filters', async () => {
    await User.create({
      email: 'legacy@example.com',
      provider: 'openid',
      openidId: 'legacy-sub',
      idOnTheSource: 'legacy-oid',
    });

    const { result, filters } = await captureFindFilters(() =>
      findOpenIDUser({
        openidId: 'legacy-sub',
        idOnTheSource: 'legacy-oid',
        openidIssuer: issuer,
        findUser: methods.findUser,
      }),
    );

    expect(result.user?.email).toBe('legacy@example.com');
    expect(result.migration).toBe(true);
    expect(filters).toEqual([
      { openidId: 'legacy-sub', openidIssuer: issuer },
      { idOnTheSource: 'legacy-oid', openidIssuer: issuer },
      { openidId: 'legacy-sub', openidIssuer: { $exists: false } },
    ]);
  });
});

describe('getOpenIdEmail', () => {
  const originalEmailClaim = process.env.OPENID_EMAIL_CLAIM;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.OPENID_EMAIL_CLAIM;
  });

  afterAll(() => {
    if (originalEmailClaim == null) {
      delete process.env.OPENID_EMAIL_CLAIM;
      return;
    }
    process.env.OPENID_EMAIL_CLAIM = originalEmailClaim;
  });

  it('uses the default claim order', () => {
    expect(
      getOpenIdEmail({
        email: 'user@example.com',
        preferred_username: 'preferred@example.com',
        upn: 'upn@example.com',
      }),
    ).toBe('user@example.com');
  });

  it('returns undefined when default claims are absent', () => {
    expect(getOpenIdEmail({})).toBeUndefined();
  });

  it('skips empty fallback claims', () => {
    expect(
      getOpenIdEmail({
        email: '',
        preferred_username: 'preferred@example.com',
        upn: 'upn@example.com',
      }),
    ).toBe('preferred@example.com');
  });

  it('uses OPENID_EMAIL_CLAIM when present', () => {
    process.env.OPENID_EMAIL_CLAIM = 'custom_identifier';

    expect(
      getOpenIdEmail({
        email: 'user@example.com',
        custom_identifier: 'agent@corp.example.com',
      }),
    ).toBe('agent@corp.example.com');
  });

  it('falls back with a warning when OPENID_EMAIL_CLAIM is missing', () => {
    process.env.OPENID_EMAIL_CLAIM = 'missing_identifier';

    expect(getOpenIdEmail({ email: 'user@example.com' }, 'remoteAgentAuth')).toBe(
      'user@example.com',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('OPENID_EMAIL_CLAIM="missing_identifier" not present in userinfo'),
    );
  });

  it('falls back with a warning when OPENID_EMAIL_CLAIM is not a string', () => {
    process.env.OPENID_EMAIL_CLAIM = 'groups';

    expect(getOpenIdEmail({ email: 'user@example.com', groups: ['a'] })).toBe('user@example.com');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'OPENID_EMAIL_CLAIM="groups" resolved to a non-string value (type: object)',
      ),
    );
  });
});

describe('createOpenIDUser', () => {
  let mongoServer: MongoMemoryServer;
  let User: mongoose.Model<IUser>;
  let methods: ReturnType<typeof createMethods>;

  const issuer = 'https://issuer.example.com';
  const email = 'first-login@example.com';
  const openidId = 'first-login-sub';
  const tenantId = 'tenant-a';
  const profile = {
    openidId,
    openidIssuer: issuer,
    email,
    username: 'first-login',
    name: 'First Login',
    emailVerified: true,
  };
  const getAppConfig = jest.fn(async (): Promise<AppConfig> => appConfigWith());

  function appConfigWith(
    balance?: { enabled: boolean; startBalance: number },
    allowedDomains?: string[],
  ): AppConfig {
    return { balance, registration: { allowedDomains } } as Partial<AppConfig> as AppConfig;
  }

  function getLookup() {
    return { findUser: methods.findUser, email, openidId, openidIssuer: issuer };
  }

  /** Answers the new account's config read, then the read of the account a lookup recovers. */
  function configsFor(newAccount: AppConfig, recovered: AppConfig): void {
    getAppConfig.mockResolvedValueOnce(newAccount).mockResolvedValueOnce(recovered);
  }

  function firstLogin(overrides: Partial<Parameters<typeof createOpenIDUser>[0]> = {}) {
    return createOpenIDUser({
      lookup: getLookup(),
      profile,
      getAppConfig,
      getBalanceConfig: (config: AppConfig) => config.balance ?? null,
      createUserIfAbsent: methods.createUserIfAbsent,
      findBalanceByUser: (userId) => methods.findBalanceByUser(userId),
      ...overrides,
    });
  }

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false });
    createModels(mongoose);
    User = mongoose.models.User as mongoose.Model<IUser>;
    methods = createMethods(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    getAppConfig.mockReset().mockResolvedValue(appConfigWith());
    await mongoose.connection.dropDatabase();
    await User.syncIndexes();
  });

  it('atomically lets only one provider subject bind a pre-provisioned account', async () => {
    const account = await User.create({ email, provider: 'openid', role: SystemRoles.USER });
    const accountRef = { _id: account._id, email: account.email };
    const winners = await Promise.all(
      ['subject-one', 'subject-two'].map((subject) =>
        bindOpenIdEmailAccount(accountRef, subject, issuer, methods.updateUser),
      ),
    );
    expect(winners.filter(Boolean)).toHaveLength(1);
    const stored = await User.findById(account._id).lean();
    expect(stored?.openidId).toBe(winners[0] ? 'subject-one' : 'subject-two');
  });

  it('resolves concurrent first logins to the one user that was created', async () => {
    const lookups = await Promise.all([findOpenIDUser(getLookup()), findOpenIDUser(getLookup())]);
    expect(lookups.map((lookup) => lookup.user)).toEqual([null, null]);

    const logins = await Promise.all([firstLogin(), firstLogin()]);

    expect(await User.countDocuments({ email })).toBe(1);
    expect(logins[0].user._id.toString()).toBe(logins[1].user._id.toString());
    expect(logins[1].user).toEqual(
      expect.objectContaining({ openidId, email, provider: 'openid' }),
    );
  });

  it("refreshes the recovered user with the losing request's claims", async () => {
    await firstLogin();
    const renamed = {
      ...profile,
      email: 'renamed@example.com',
      name: 'Renamed',
      emailVerified: false,
    };

    const { user } = await firstLogin({
      lookup: { ...getLookup(), email: renamed.email },
      profile: renamed,
    });

    expect(await User.countDocuments()).toBe(1);
    expect(user).toEqual(
      expect.objectContaining({
        openidId,
        email,
        name: 'Renamed',
        emailVerified: true,
      }),
    );
  });

  it('credits the start balance once across concurrent first logins', async () => {
    getAppConfig.mockResolvedValue(appConfigWith({ enabled: true, startBalance: 500 }));

    const [{ user }] = await Promise.all([firstLogin(), firstLogin()]);

    const balances = await mongoose.models.Balance.find({ user: user._id }).lean<
      Array<{ tokenCredits: number }>
    >();
    expect(balances.map((record) => record.tokenCredits)).toEqual([500]);
  });

  it('fails the recovered login while the winner has not credited its start balance yet', async () => {
    await User.create({ email, provider: 'openid', openidId, openidIssuer: issuer });
    getAppConfig.mockResolvedValue(appConfigWith({ enabled: true, startBalance: 500 }));

    const login = firstLogin();

    await expect(login).rejects.toThrow(ErrorTypes.AUTH_FAILED);
    expect(await mongoose.models.Balance.countDocuments()).toBe(0);
  });

  it('recovers an account created without a balance when no start balance is configured', async () => {
    await User.create({ email, provider: 'openid', openidId, openidIssuer: issuer });
    getAppConfig.mockResolvedValue(appConfigWith({ enabled: true, startBalance: 0 }));

    const { user } = await firstLogin();

    expect(user).toEqual(expect.objectContaining({ openidId, email }));
  });

  it("applies the recovered tenant account's email-domain policy", async () => {
    await tenantStorage.run({ tenantId }, () =>
      User.create({ email, provider: 'openid', openidId, openidIssuer: issuer }),
    );
    configsFor(appConfigWith(), appConfigWith(undefined, ['other.example']));

    const login = tenantStorage.run({ tenantId }, () => firstLogin());

    await expect(login).rejects.toThrow('Email domain not allowed');
    expect(getAppConfig).toHaveBeenCalledWith(expect.objectContaining({ tenantId }));
  });

  it("continues when only the recovered tenant account's config sets a start balance", async () => {
    await tenantStorage.run({ tenantId }, () =>
      User.create({ email, provider: 'openid', openidId, openidIssuer: issuer }),
    );
    configsFor(appConfigWith(), appConfigWith({ enabled: true, startBalance: 500 }));

    const login = await tenantStorage.run({ tenantId }, () => firstLogin());

    expect(login.user).toEqual(expect.objectContaining({ openidId, tenantId }));
  });

  it('holds the recovered login on the start balance new users are created with', async () => {
    await tenantStorage.run({ tenantId }, () =>
      User.create({ email, provider: 'openid', openidId, openidIssuer: issuer }),
    );
    configsFor(
      appConfigWith({ enabled: true, startBalance: 500 }),
      appConfigWith({ enabled: false, startBalance: 0 }),
    );

    const login = tenantStorage.run({ tenantId }, () => firstLogin());

    await expect(login).rejects.toThrow(ErrorTypes.AUTH_FAILED);
  });

  it("continues under the recovered tenant account's config when its policy admits the email", async () => {
    await tenantStorage.run({ tenantId }, () =>
      User.create({ email, provider: 'openid', openidId, openidIssuer: issuer }),
    );
    const tenantConfig = appConfigWith(undefined, ['example.com']);
    configsFor(appConfigWith(), tenantConfig);

    const login = await tenantStorage.run({ tenantId }, () => firstLogin());

    expect(login.appConfig).toBe(tenantConfig);
    expect(login.user).toEqual(expect.objectContaining({ openidId, tenantId }));
  });

  it("refuses a first login the USER role's domain list excludes, creating nothing", async () => {
    getAppConfig.mockResolvedValueOnce(appConfigWith(undefined, ['other.example']));

    await expect(firstLogin()).rejects.toThrow('Email domain not allowed');
    expect(getAppConfig).toHaveBeenCalledWith({
      role: SystemRoles.USER,
      skipRuntimeAugmentation: true,
      failClosed: true,
    });
    expect(await User.countDocuments()).toBe(0);
  });

  it('creates the account in the USER role and reports that this call created it', async () => {
    const login = await firstLogin({ claimedRole: SystemRoles.ADMIN });

    expect(login.created).toBe(true);
    expect(login.user).toEqual(expect.objectContaining({ role: SystemRoles.USER }));
    expect(getAppConfig).toHaveBeenCalledWith({
      role: SystemRoles.ADMIN,
      skipRuntimeAugmentation: true,
      failClosed: true,
    });
  });

  it('refuses a first login the role its claims assign excludes, creating nothing', async () => {
    getAppConfig
      .mockResolvedValueOnce(appConfigWith({ enabled: true, startBalance: 500 }))
      .mockResolvedValueOnce(appConfigWith(undefined, ['other.example']));

    await expect(firstLogin({ claimedRole: SystemRoles.ADMIN })).rejects.toThrow(
      'Email domain not allowed',
    );
    expect(await User.countDocuments()).toBe(0);
    expect(await mongoose.models.Balance.countDocuments()).toBe(0);
  });

  it('reports a recovered account as not created by this call', async () => {
    await firstLogin();

    const login = await firstLogin();

    expect(login.created).toBe(false);
  });

  it('fails the login when the email was taken by another provider in the meantime', async () => {
    await User.create({ email, provider: 'local', username: 'local-user' });

    await expect(firstLogin()).rejects.toThrow(ErrorTypes.AUTH_FAILED);
    expect(await User.countDocuments({ email })).toBe(1);
  });

  it('throws when the lookup cannot account for the existing account', async () => {
    await User.create({ email: 'taken@example.com', provider: 'openid', openidId: 'other-sub' });

    const login = firstLogin({
      lookup: { findUser: methods.findUser, openidId, openidIssuer: issuer },
      profile: { ...profile, email: 'taken@example.com' },
    });

    await expect(login).rejects.toThrow(ErrorTypes.AUTH_FAILED);
  });

  it('refuses an invalid address before storing an account', async () => {
    await expect(firstLogin({ profile: { ...profile, email: 'not-an-email' } })).rejects.toThrow(
      ErrorTypes.AUTH_FAILED,
    );
    expect(await User.countDocuments()).toBe(0);
  });

  it('rethrows other create failures without a second lookup', async () => {
    const findUser = jest.fn(methods.findUser);

    const login = firstLogin({
      lookup: { ...getLookup(), findUser },
      createUserIfAbsent: async () => {
        throw new Error('storage unavailable');
      },
    });

    await expect(login).rejects.toThrow('storage unavailable');
    expect(findUser).not.toHaveBeenCalled();
  });
});

describe('applyGoogleOfflineAuth', () => {
  it('adds offline and consent only for Google with reuse enabled, preserving existing params', () => {
    const google = applyGoogleOfflineAuth(new URLSearchParams(), {
      issuer: 'https://accounts.google.com/.well-known/openid-configuration',
      reuse: true,
    });
    expect(google.get('access_type')).toBe('offline');
    expect(google.get('prompt')).toBe('consent');

    const preserved = applyGoogleOfflineAuth(
      new URLSearchParams({ access_type: 'online', prompt: 'select_account' }),
      { issuer: 'https://accounts.google.com', reuse: true },
    );
    expect(preserved.get('access_type')).toBe('online');
    expect(preserved.get('prompt')).toBe('select_account');

    const otherIssuer = applyGoogleOfflineAuth(new URLSearchParams(), {
      issuer: 'https://accounts.google.com.example.com',
      reuse: true,
    });
    expect(otherIssuer.has('access_type')).toBe(false);
    expect(otherIssuer.has('prompt')).toBe(false);

    const reuseOff = applyGoogleOfflineAuth(new URLSearchParams(), {
      issuer: 'https://accounts.google.com',
      reuse: false,
    });
    expect(reuseOff.has('access_type')).toBe(false);
    expect(reuseOff.has('prompt')).toBe(false);

    expect(applyGoogleOfflineAuth({ session: false })).toEqual({
      session: false,
      accessType: 'offline',
      prompt: 'consent',
    });
    expect(
      applyGoogleOfflineAuth({ session: false, accessType: 'online', prompt: 'select_account' }),
    ).toEqual({
      session: false,
      accessType: 'online',
      prompt: 'select_account',
    });
  });
});
