import type { PasswordResetDeps, PasswordResetToken, PasswordResetUser } from './passwordReset';
import {
  isResetTokenSpent,
  commitPasswordReset,
  sendPasswordResetNotice,
  resetTokenBindsToAccount,
} from './passwordReset';

const RESET_HASH = 'hashed-reset-token';

function createDeps(overrides: Partial<PasswordResetDeps> = {}): jest.Mocked<PasswordResetDeps> {
  return {
    findResetToken: jest.fn().mockResolvedValue(null),
    getUserById: jest.fn().mockResolvedValue(null),
    updateUser: jest.fn().mockResolvedValue({ email: 'user@example.com' }),
    deleteTokens: jest.fn().mockResolvedValue({ deletedCount: 1 }),
    compareToken: jest.fn(async (candidate: string) => candidate === 'reset-token'),
    hashPassword: jest.fn(async () => 'hashed-password'),
    ...overrides,
  } as jest.Mocked<PasswordResetDeps>;
}

function typedToken(overrides: Partial<PasswordResetToken> = {}): PasswordResetToken {
  return { token: RESET_HASH, email: 'user@example.com', type: 'password_reset', ...overrides };
}

function legacyToken(): PasswordResetToken {
  return { token: RESET_HASH, email: null, type: null };
}

function account(overrides: Partial<PasswordResetUser> = {}): PasswordResetUser {
  return { _id: 'user-reset', email: 'user@example.com', ...overrides };
}

const input = { userId: 'user-reset', token: 'reset-token', password: 'new-password' };

describe('commitPasswordReset', () => {
  it('reads the token and the account together', async () => {
    /** Both depend only on the supplied id, and neither is acted on before its own check. */
    const order: string[] = [];
    const deps = createDeps({
      findResetToken: jest.fn(async () => {
        order.push('token:start');
        await Promise.resolve();
        order.push('token:end');
        return typedToken();
      }),
      getUserById: jest.fn(async () => {
        order.push('user:start');
        return account();
      }),
    });

    await commitPasswordReset(deps, input);

    expect(order.slice(0, 2)).toEqual(['token:start', 'user:start']);
  });

  it('refuses when no reset token exists', async () => {
    const deps = createDeps();

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.updateUser).not.toHaveBeenCalled();
    expect(deps.deleteTokens).not.toHaveBeenCalled();
  });

  it('refuses a token whose secret does not match', async () => {
    const deps = createDeps({ findResetToken: jest.fn().mockResolvedValue(typedToken()) });

    await expect(commitPasswordReset(deps, { ...input, token: 'wrong-token' })).resolves.toEqual({
      ok: false,
    });
    expect(deps.updateUser).not.toHaveBeenCalled();
  });

  it('commits against the address the account holds now', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });
    expect(deps.updateUser).toHaveBeenCalledWith(
      'user-reset',
      {
        password: 'hashed-password',
        credentialsChangedAt: expect.any(Date),
        pendingTotpSecret: null,
        pendingBackupCodes: [],
        twoFactorAcknowledgementNonceHash: null,
        twoFactorFinalizationNonceHash: null,
      },
      { email: 'user@example.com', credentialsChangedAt: null },
    );
  });

  it.each(['openid', 'saml', 'google', 'ldap'])(
    'refuses to set a password on a %s account',
    async (provider) => {
      const deps = createDeps({
        findResetToken: jest.fn().mockResolvedValue(typedToken()),
        /** Returns only the selected fields, like the database read does. */
        getUserById: jest.fn(async (_id: string, select: string) => {
          const stored = account({ provider });
          return select.split(' ').includes('provider')
            ? stored
            : { ...stored, provider: undefined };
        }),
      });

      await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
      expect(deps.updateUser).not.toHaveBeenCalled();
    },
  );

  it.each(['local', null, undefined])(
    'sets a password on an account whose provider is %p',
    async (provider) => {
      const deps = createDeps({
        findResetToken: jest.fn().mockResolvedValue(typedToken()),
        getUserById: jest.fn().mockResolvedValue(account({ provider })),
      });

      await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });
    },
  );

  it('leaves enrolled two-factor credentials untouched', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });

    const update = deps.updateUser.mock.calls[0][1];
    for (const field of ['twoFactorEnabled', 'totpSecret', 'backupCodes']) {
      expect(update).not.toHaveProperty(field);
    }
  });

  it('accepts a typed token issued before addresses were bound', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken({ email: undefined })),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });
  });

  it('refuses a typed token issued to a previous address', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken({ email: 'old@example.com' })),
      getUserById: jest.fn().mockResolvedValue(account({ email: 'new@example.com' })),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.updateUser).not.toHaveBeenCalled();
    expect(deps.deleteTokens).not.toHaveBeenCalled();
  });

  it('refuses an address-less token once the account has moved', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken({ email: undefined })),
      getUserById: jest
        .fn()
        .mockResolvedValue(account({ email: 'new@example.com', emailChangedAt: new Date() })),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.updateUser).not.toHaveBeenCalled();
  });

  it('accepts an untyped legacy token for an account that never moved', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(legacyToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });
  });

  it('refuses an untyped legacy token once the account has moved', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(legacyToken()),
      getUserById: jest
        .fn()
        .mockResolvedValue(account({ email: 'new@example.com', emailChangedAt: new Date() })),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.updateUser).not.toHaveBeenCalled();
  });

  it('refuses when the account cannot be read', async () => {
    const deps = createDeps({ findResetToken: jest.fn().mockResolvedValue(typedToken()) });

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.updateUser).not.toHaveBeenCalled();
  });

  it('refuses when the compare-and-set finds the address already moved', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
      updateUser: jest.fn().mockResolvedValue(null),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toEqual({ ok: false });
    expect(deps.deleteTokens).not.toHaveBeenCalled();
  });

  it('revokes pending email changes once the password is committed', async () => {
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await commitPasswordReset(deps, input);

    expect(deps.deleteTokens).toHaveBeenCalledWith({
      userId: 'user-reset',
      type: 'email_change',
    });
  });

  it('still reports success when the email change sweep fails', async () => {
    /** The password is already committed; a failed cleanup must not hand the caller an
     *  error that invites a retry against a token this reset consumed. */
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(typedToken()),
      getUserById: jest.fn().mockResolvedValue(account()),
      deleteTokens: jest.fn().mockRejectedValue(new Error('mongo unavailable')),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ ok: true });
  });

  it('returns the token it consumed so the caller can delete exactly that one', async () => {
    const resetToken = typedToken();
    const deps = createDeps({
      findResetToken: jest.fn().mockResolvedValue(resetToken),
      getUserById: jest.fn().mockResolvedValue(account()),
    });

    await expect(commitPasswordReset(deps, input)).resolves.toMatchObject({ resetToken });
  });
});

describe('resetTokenBindsToAccount', () => {
  it('compares addresses without regard to case', () => {
    expect(resetTokenBindsToAccount(typedToken({ email: 'User@Example.com' }), account())).toBe(
      true,
    );
  });

  it('refuses when there is no account', () => {
    expect(resetTokenBindsToAccount(typedToken(), null)).toBe(false);
  });
});

describe('isResetTokenSpent', () => {
  const changedAt = new Date('2026-01-01T00:00:00.000Z');

  it('spends a link issued at or before the last credential change', () => {
    expect(
      isResetTokenSpent(
        typedToken({ createdAt: changedAt }),
        account({ credentialsChangedAt: changedAt }),
      ),
    ).toBe(true);
    expect(
      isResetTokenSpent(
        typedToken({ createdAt: new Date(changedAt.getTime() + 1) }),
        account({ credentialsChangedAt: changedAt }),
      ),
    ).toBe(false);
  });

  it('spends an undated link once the account has changed credentials, and only then', () => {
    expect(isResetTokenSpent(typedToken(), account({ credentialsChangedAt: changedAt }))).toBe(
      true,
    );
    expect(isResetTokenSpent(typedToken(), account())).toBe(false);
  });
});

describe('sendPasswordResetNotice', () => {
  it('sends the notice only when email is configured', async () => {
    const sendEmail = jest.fn().mockResolvedValue(undefined);

    await sendPasswordResetNotice(account({ name: 'Ada' }), {
      isEmailConfigured: () => false,
      sendEmail,
    });
    expect(sendEmail).not.toHaveBeenCalled();

    await sendPasswordResetNotice(account({ name: 'Ada' }), {
      isEmailConfigured: () => true,
      sendEmail,
      appTitle: 'Chat',
    });
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'user@example.com',
        template: 'passwordReset.handlebars',
        payload: expect.objectContaining({ appName: 'Chat', name: 'Ada' }),
      }),
    );
  });
});
