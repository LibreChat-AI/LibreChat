const { ErrorTypes } = require('librechat-data-provider');
const { createSocialUser, handleExistingUser } = require('./process');
const socialLogin = require('./socialLogin');
const { findUser, updateUser } = require('~/models');
const { isEnabled } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');

jest.mock('@librechat/data-schemas', () => {
  const actualModule = jest.requireActual('@librechat/data-schemas');
  return {
    ...actualModule,
    logger: {
      error: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
    },
  };
});

jest.mock('./process', () => ({
  createSocialUser: jest.fn(),
  handleExistingUser: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isEnabled: jest.fn().mockReturnValue(true),
}));

jest.mock('~/models', () => ({
  findUser: jest.fn(),
  updateUser: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({
    fileStrategy: 'local',
    balance: { enabled: false },
  }),
}));

describe('socialLogin', () => {
  const mockGetProfileDetails = ({ profile }) => ({
    email: profile.emails[0].value,
    id: profile.id,
    avatarUrl: profile.photos?.[0]?.value || null,
    username: profile.name?.givenName || 'user',
    name: `${profile.name?.givenName || ''} ${profile.name?.familyName || ''}`.trim(),
    emailVerified: profile.emails[0].verified || false,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    isEnabled.mockReturnValue(true);
    getAppConfig.mockReset().mockResolvedValue({
      fileStrategy: 'local',
      balance: { enabled: false },
    });
  });

  describe('Finding users by provider ID', () => {
    it('should find user by provider ID (googleId) when email has changed', async () => {
      const provider = 'google';
      const googleId = 'google-user-123';
      const oldEmail = 'old@example.com';
      const newEmail = 'new@example.com';

      const existingUser = {
        _id: 'user123',
        email: oldEmail,
        provider: 'google',
        googleId: googleId,
      };

      findUser.mockResolvedValueOnce(existingUser).mockResolvedValueOnce(null);

      const mockProfile = {
        id: googleId,
        emails: [{ value: newEmail, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'John', familyName: 'Doe' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(findUser).toHaveBeenNthCalledWith(1, { googleId: googleId });
      expect(findUser).toHaveBeenCalledTimes(1);

      expect(handleExistingUser).toHaveBeenCalledWith(
        existingUser,
        'https://example.com/avatar.png',
        expect.any(Object),
        newEmail,
      );

      expect(callback).toHaveBeenCalledWith(null, existingUser);
    });

    it('should find user by provider ID (facebookId) when using Facebook', async () => {
      const provider = 'facebook';
      const facebookId = 'fb-user-456';
      const email = 'user@example.com';

      const existingUser = {
        _id: 'user456',
        email: email,
        provider: 'facebook',
        facebookId: facebookId,
      };

      findUser.mockResolvedValue(existingUser);

      const mockProfile = {
        id: facebookId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/fb-avatar.png' }],
        name: { givenName: 'Jane', familyName: 'Smith' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(findUser).toHaveBeenCalledWith({ facebookId: facebookId });
      expect(findUser.mock.calls[0]).toEqual([{ facebookId: facebookId }]);

      expect(handleExistingUser).toHaveBeenCalledWith(
        existingUser,
        'https://example.com/fb-avatar.png',
        expect.any(Object),
        email,
      );

      expect(callback).toHaveBeenCalledWith(null, existingUser);
    });

    it('rejects a chat sign-in with a different provider subject even when email is verified', async () => {
      const provider = 'google';
      const googleId = 'google-user-789';
      const email = 'user@example.com';

      const existingUser = {
        _id: 'user789',
        email: email,
        provider: 'google',
        googleId: 'old-google-id',
      };

      findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Bob', familyName: 'Johnson' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(findUser).toHaveBeenNthCalledWith(1, { googleId: googleId });
      expect(findUser).toHaveBeenNthCalledWith(2, { email: email });
      expect(findUser).toHaveBeenCalledTimes(2);

      expect(handleExistingUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorTypes.AUTH_FAILED }),
      );
    });

    it.each([false, true])(
      'binds verified legacy accounts with existingUsersOnly=%s',
      async (existingUsersOnly) => {
        const provider = 'google';
        const googleId = 'new-subject';
        const email = 'user@example.com';
        const existing = { _id: 'legacy', email, provider };
        const bound = { ...existing, googleId };
        findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
        updateUser.mockResolvedValueOnce(bound);

        const callback = jest.fn();
        await socialLogin(provider, mockGetProfileDetails, { existingUsersOnly })(
          null,
          null,
          null,
          { id: googleId, emails: [{ value: email, verified: true }] },
          callback,
        );

        expect(updateUser).toHaveBeenCalledWith(
          'legacy',
          { googleId },
          {
            provider,
            email,
            tenantId: null,
            googleId: { $in: [null, '', googleId] },
          },
        );
        expect(callback).toHaveBeenCalledWith(null, bound);
      },
    );

    it('does not authenticate a legacy account when a different binding wins the write', async () => {
      const email = 'user@example.com';
      findUser
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ _id: 'legacy', email, provider: 'google' });
      updateUser.mockResolvedValueOnce(null);
      const callback = jest.fn();
      await socialLogin('google', mockGetProfileDetails)(
        null,
        null,
        null,
        { id: 'subject', emails: [{ value: email, verified: true }] },
        callback,
      );
      expect(handleExistingUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorTypes.AUTH_FAILED }),
      );
    });

    it('does not look up or register an unverified Discord address', async () => {
      findUser.mockResolvedValueOnce(null);
      const callback = jest.fn();
      await socialLogin('discord', mockGetProfileDetails)(
        null,
        null,
        null,
        { id: 'new-subject', emails: [{ value: 'admin@example.com', verified: false }] },
        callback,
      );
      expect(findUser).toHaveBeenCalledTimes(1);
      expect(findUser).toHaveBeenCalledWith({ discordId: 'new-subject' });
      expect(createSocialUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorTypes.AUTH_FAILED }),
      );
    });

    it('authenticates an existing subject without writing its unverified new email', async () => {
      const existing = {
        _id: 'account',
        provider: 'discord',
        discordId: 'subject',
        email: 'stored@example.com',
      };
      findUser.mockResolvedValueOnce(existing);
      const callback = jest.fn();
      await socialLogin('discord', mockGetProfileDetails)(
        null,
        null,
        null,
        { id: 'subject', emails: [{ value: 'new@example.com', verified: false }] },
        callback,
      );
      expect(findUser).toHaveBeenCalledTimes(1);
      expect(handleExistingUser).toHaveBeenCalledWith(
        existing,
        null,
        expect.any(Object),
        undefined,
      );
      expect(callback).toHaveBeenCalledWith(null, existing);
    });

    it('does not admit a bound user based on an unverified address at an allowed domain', async () => {
      getAppConfig.mockResolvedValue({ registration: { allowedDomains: ['corp.example'] } });
      findUser.mockResolvedValueOnce({
        _id: 'account',
        provider: 'discord',
        discordId: 'subject',
        email: 'stored@example.com',
      });
      const callback = jest.fn();
      await socialLogin('discord', mockGetProfileDetails)(
        null,
        null,
        null,
        { id: 'subject', emails: [{ value: 'new@corp.example', verified: false }] },
        callback,
      );
      expect(handleExistingUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Email domain not allowed' }),
      );
    });

    it('blocks migration via email fallback for a tenanted user (no tenant scope in OAuth callback)', async () => {
      const provider = 'google';
      const googleId = 'google-user-cross';
      const email = 'admin@tenantb.example.com';

      const tenantedUser = {
        _id: 'tenant-b-user',
        email: email,
        provider: 'google',
        tenantId: 'tenant-b',
      };

      findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(tenantedUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Admin', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails, { existingUsersOnly: true });
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(updateUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorTypes.AUTH_FAILED }),
      );
    });

    it('rejects the admin email fallback when stored provider id differs from the current sub', async () => {
      const provider = 'google';
      const googleId = 'google-user-new';
      const email = 'admin@example.com';

      const existingUser = {
        _id: 'admin789',
        email: email,
        provider: 'google',
        googleId: 'google-user-old',
      };

      findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Admin', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails, { existingUsersOnly: true });
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(handleExistingUser).not.toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ code: ErrorTypes.AUTH_FAILED }),
      );
    });

    it('should create new user if not found by provider ID or email', async () => {
      const provider = 'google';
      const googleId = 'google-new-user';
      const email = 'newuser@example.com';

      const newUser = {
        _id: 'newuser123',
        email: email,
        provider: 'google',
        googleId: googleId,
      };

      findUser.mockResolvedValue(null);
      createSocialUser.mockResolvedValue(newUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'New', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(findUser).toHaveBeenCalledTimes(2);

      expect(createSocialUser).toHaveBeenCalledWith({
        email: email,
        avatarUrl: 'https://example.com/avatar.png',
        provider: provider,
        providerKey: 'googleId',
        providerId: googleId,
        username: 'New',
        name: 'New User',
        emailVerified: true,
        lookup: { findUser, provider, providerId: googleId, email, emailVerified: true },
      });

      expect(callback).toHaveBeenCalledWith(null, newUser);
    });
  });

  describe('Registration email checks', () => {
    const profileFor = (email, id = 'google-screened') => ({
      id,
      emails: [{ value: email, verified: true }],
      photos: [{ value: 'https://example.com/avatar.png' }],
      name: { givenName: 'New', familyName: 'User' },
    });

    beforeEach(() => {
      getAppConfig.mockResolvedValue({ registration: { blockedDomains: ['blocked.example'] } });
    });

    it('refuses a new account on a blocked domain', async () => {
      findUser.mockResolvedValue(null);
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails)(
        null,
        null,
        null,
        profileFor('new@mail.blocked.example'),
        callback,
      );

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Email domain not allowed' }),
      );
      expect(createSocialUser).not.toHaveBeenCalled();
    });

    it('still signs in an existing account on a newly blocked domain', async () => {
      const existingUser = {
        _id: 'existing-blocked',
        email: 'member@blocked.example',
        provider: 'google',
        googleId: 'google-member',
      };
      findUser.mockResolvedValue(existingUser);
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails)(
        null,
        null,
        null,
        profileFor(existingUser.email, existingUser.googleId),
        callback,
      );

      expect(handleExistingUser).toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(null, existingUser);
    });

    it('leaves sign-in-only flows unchanged for an unknown address', async () => {
      findUser.mockResolvedValue(null);
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails, { existingUsersOnly: true })(
        null,
        null,
        null,
        profileFor('new@blocked.example'),
        callback,
      );

      expect(callback).toHaveBeenCalledWith(null, false, { message: 'User does not exist' });
      expect(createSocialUser).not.toHaveBeenCalled();
    });

    it('creates a new account on a domain that is not blocked', async () => {
      findUser.mockResolvedValue(null);
      createSocialUser.mockResolvedValue({ _id: 'created' });
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails)(
        null,
        null,
        null,
        profileFor('new@example.com'),
        callback,
      );

      expect(createSocialUser).toHaveBeenCalled();
      expect(callback).toHaveBeenCalledWith(null, { _id: 'created' });
    });
  });

  describe('Error handling', () => {
    it('should return error if user exists with different provider', async () => {
      const provider = 'google';
      const googleId = 'google-user-123';
      const email = 'user@example.com';

      const existingUser = {
        _id: 'user123',
        email: email,
        provider: 'local',
      };

      findUser.mockResolvedValueOnce(null).mockResolvedValueOnce(existingUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'John', familyName: 'Doe' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          code: ErrorTypes.AUTH_FAILED,
          provider: 'local',
        }),
      );
    });
  });

  describe('Tenant-scoped config', () => {
    it('should call resolveAppConfigForUser for tenant user', async () => {
      const provider = 'google';
      const googleId = 'google-tenant-user';
      const email = 'tenant@example.com';

      const existingUser = {
        _id: 'userTenant',
        email,
        provider: 'google',
        googleId,
        tenantId: 'tenant-b',
        role: 'USER',
      };

      findUser.mockResolvedValue(existingUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Tenant', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(getAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        tenantId: 'tenant-b',
        skipRuntimeAugmentation: true,
        failClosed: true,
      });
    });

    it('should use the pre-auth config for a new user without calling resolveAppConfigForUser', async () => {
      const provider = 'google';
      const googleId = 'google-new-tenant';
      const email = 'new@example.com';

      findUser.mockResolvedValue(null);
      createSocialUser.mockResolvedValue({
        _id: 'newUser',
        email,
        provider: 'google',
        googleId,
      });

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'New', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(getAppConfig).toHaveBeenCalledTimes(1);
      expect(getAppConfig).toHaveBeenCalledWith({
        skipRuntimeAugmentation: true,
        failClosed: true,
      });
      expect(getAppConfig).not.toHaveBeenCalledWith({ baseOnly: true });
    });

    it('should resolve the account config for an existing user without a tenant', async () => {
      const email = 'deployment@example.com';
      const existingUser = {
        _id: 'userDeployment',
        email,
        provider: 'google',
        googleId: 'google-deployment-user',
        role: 'USER',
      };
      findUser.mockResolvedValue(existingUser);
      getAppConfig.mockResolvedValue({ fileStrategy: 'local' });

      const mockProfile = {
        id: 'google-deployment-user',
        emails: [{ value: email, verified: true }],
        name: { givenName: 'Deployment', familyName: 'User' },
      };
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails)(null, null, null, mockProfile, callback);

      expect(getAppConfig).toHaveBeenCalledWith({
        role: 'USER',
        skipRuntimeAugmentation: true,
        failClosed: true,
      });
      expect(handleExistingUser).toHaveBeenCalledWith(
        existingUser,
        null,
        { fileStrategy: 'local' },
        email,
      );
    });

    it('should reject before the user lookup when the __base__ override excludes the domain', async () => {
      getAppConfig.mockImplementation(async (options) =>
        options?.baseOnly ? {} : { registration: { allowedDomains: ['corp.example'] } },
      );

      const mockProfile = {
        id: 'google-outsider',
        emails: [{ value: 'outsider@example.com', verified: true }],
        name: { givenName: 'Out', familyName: 'Sider' },
      };
      const callback = jest.fn();

      await socialLogin('google', mockGetProfileDetails)(null, null, null, mockProfile, callback);

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Email domain not allowed' }),
      );
      expect(findUser).not.toHaveBeenCalled();
      expect(createSocialUser).not.toHaveBeenCalled();
    });

    it('should block login when tenant config restricts the domain', async () => {
      const provider = 'google';
      const googleId = 'google-tenant-blocked';
      const email = 'blocked@example.com';

      const existingUser = {
        _id: 'userBlocked',
        email,
        provider: 'google',
        googleId,
        tenantId: 'tenant-restrict',
        role: 'USER',
      };

      findUser.mockResolvedValue(existingUser);
      getAppConfig.mockImplementation(async (options) =>
        options?.tenantId ? { registration: { allowedDomains: ['other.com'] } } : {},
      );

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Blocked', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, null, null, mockProfile, callback);

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Email domain not allowed' }),
      );
    });

    it('does not forward the refresh token as authInfo for non-google providers', async () => {
      const provider = 'github';
      const githubId = 'gh-user-123';
      const email = 'user@example.com';

      const existingUser = {
        _id: 'ghUser',
        email,
        provider: 'github',
        githubId,
      };

      findUser.mockResolvedValue(existingUser);

      const mockProfile = {
        id: githubId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'GitHub', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, 'github-refresh-token', null, mockProfile, callback);

      expect(callback).toHaveBeenCalledWith(null, existingUser);
      expect(callback).not.toHaveBeenCalledWith(null, existingUser, expect.anything());
    });

    it('passes the IdP refresh token through as authInfo when present', async () => {
      const provider = 'google';
      const googleId = 'google-with-refresh';
      const email = 'admin@example.com';

      const existingUser = {
        _id: 'userRefresh',
        email,
        provider: 'google',
        googleId,
        role: 'ADMIN',
      };

      findUser.mockResolvedValue(existingUser);

      const mockProfile = {
        id: googleId,
        emails: [{ value: email, verified: true }],
        photos: [{ value: 'https://example.com/avatar.png' }],
        name: { givenName: 'Admin', familyName: 'User' },
      };

      const loginFn = socialLogin(provider, mockGetProfileDetails);
      const callback = jest.fn();

      await loginFn(null, 'idp-refresh-token', null, mockProfile, callback);

      expect(callback).toHaveBeenCalledWith(null, existingUser, {
        refreshToken: 'idp-refresh-token',
      });
    });
  });
});
