import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { AppConfig, UserRecord, NewUserData } from '@librechat/data-schemas';
import type {
  GetAppConfig,
  GetBalanceConfig,
  FindUserByFields,
  FindBalanceByUser,
  CreateUserIfAbsent,
  LoginUserResolution,
} from './provision';
import type { SaveBufferParams } from '~/storage/types';
import { resolvePreAuthAppConfig, resolveAppConfigForUser } from '~/app/resolve';
import { EMAIL_DOMAIN_NOT_ALLOWED, isEmailDomainAllowed } from './domain';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createUserOnce } from './provision';
import { profileEmail } from './profile';

export type SocialUserLookup = {
  findUser: FindUserByFields;
  provider: string;
  providerId?: string;
  email?: string;
  emailVerified?: boolean;
};

/** Facebook provides no address-verification claim. Its signup can only use open registration. */
function isSocialRegistrationEmailAllowed({ provider, emailVerified }: SocialUserLookup): boolean {
  return provider === 'facebook' || emailVerified === true;
}

/** An unverified profile address cannot satisfy an account's domain restriction. */
function getSocialLoginEmail(
  { email, emailVerified }: SocialUserLookup,
  user?: UserRecord | null,
): string {
  return emailVerified === true ? (email ?? '') : (user?.email ?? '');
}

type SocialUserResolution = LoginUserResolution & { conflictingProvider?: string };

/** Resolve by the provider subject. A verified email can locate a legacy unbound account. */
export async function resolveSocialUser(
  { findUser, provider, providerId, email, emailVerified }: SocialUserLookup,
  allowLegacyBinding = false,
): Promise<SocialUserResolution> {
  const key = `${provider}Id`;
  if (!providerId || typeof providerId !== 'string') {
    return { user: null, error: ErrorTypes.AUTH_FAILED };
  }
  const bound = await findUser({ [key]: providerId });
  if (bound?.provider === provider) {
    return { user: bound, error: null };
  }

  const address = typeof email === 'string' ? email.trim() : '';
  const user =
    bound ?? (address && emailVerified === true ? await findUser({ email: address }) : null);
  if (!user) {
    return { user: null, error: null };
  }
  if (user.provider !== provider) {
    return { user: null, error: ErrorTypes.AUTH_FAILED, conflictingProvider: user.provider };
  }
  const storedSubject = user[key as keyof UserRecord];
  if (storedSubject === providerId || (allowLegacyBinding && !storedSubject && !user.tenantId)) {
    return { user, error: null };
  }
  logger.warn(`[${provider}Login] Rejected email fallback for an incompatible provider binding`);
  return { user: null, error: ErrorTypes.AUTH_FAILED };
}

type BindSocialSubject = (
  userId: string,
  update: Record<string, string>,
  expected: Record<string, string | null | { $in: Array<string | null> }>,
) => Promise<UserRecord | null>;

/** Bind an admitted legacy account only if its email, provider, and tenant are still unchanged. */
export async function bindSocialSubject(
  user: UserRecord,
  { provider, providerId }: SocialUserLookup,
  updateUser: BindSocialSubject,
): Promise<UserRecord | null> {
  const key = `${provider}Id`;
  if (!providerId || user[key as keyof UserRecord] === providerId) {
    return user;
  }
  return updateUser(
    user._id.toString(),
    { [key]: providerId },
    { provider, email: user.email, tenantId: null, [key]: { $in: [null, '', providerId] } },
  );
}

type SocialProfile = {
  email: string;
  id: string;
  avatarUrl?: string;
  username: string;
  name?: string;
  emailVerified?: boolean;
};

type SocialLoginDeps = {
  findUser: FindUserByFields;
  updateUser: BindSocialSubject;
  getAppConfig: GetAppConfig;
  handleExistingUser: (
    user: UserRecord,
    avatar: string | undefined,
    config: AppConfig,
    email?: string,
  ) => Promise<void>;
  createSocialUser: (
    profile: Omit<SocialProfile, 'id'> & {
      provider: string;
      providerKey: string;
      providerId: string;
      lookup: SocialUserLookup;
    },
  ) => Promise<UserRecord>;
};

function socialLoginError(message: string = ErrorTypes.AUTH_FAILED, provider?: string): Error {
  return Object.assign(new Error(message), {
    code: ErrorTypes.AUTH_FAILED,
    ...(provider ? { provider } : {}),
  });
}

/** Authenticate a provider profile and conditionally bind or provision the admitted account. */
export async function authenticateSocialUser(
  { findUser, updateUser, getAppConfig, handleExistingUser, createSocialUser }: SocialLoginDeps,
  provider: string,
  { email, id, avatarUrl, username, name, emailVerified }: SocialProfile,
  {
    existingUsersOnly,
    allowRegistration,
  }: { existingUsersOnly?: boolean; allowRegistration: boolean },
): Promise<UserRecord | null> {
  const base = await resolvePreAuthAppConfig(getAppConfig);
  if (emailVerified === true && !isEmailDomainAllowed(email, base?.registration?.allowedDomains)) {
    throw socialLoginError(EMAIL_DOMAIN_NOT_ALLOWED);
  }

  const usable = profileEmail(email);
  const lookup = { findUser, provider, providerId: id, email, emailVerified };
  const result = await resolveSocialUser(lookup, true);
  if (result.error) {
    throw socialLoginError(result.error, result.conflictingProvider);
  }
  const existing = result.user;
  const config = existing ? await resolveAppConfigForUser(getAppConfig, existing) : base;
  const admittedEmail = usable ? getSocialLoginEmail(lookup, existing) : (existing?.email ?? '');
  if (
    (!usable &&
      emailVerified === true &&
      !isEmailDomainAllowed(email, config?.registration?.allowedDomains)) ||
    ((!usable || emailVerified !== true) &&
      !isEmailDomainAllowed(admittedEmail, base?.registration?.allowedDomains)) ||
    !isEmailDomainAllowed(admittedEmail, config?.registration?.allowedDomains)
  ) {
    throw socialLoginError(EMAIL_DOMAIN_NOT_ALLOWED);
  }

  if (existing) {
    const user = await bindSocialSubject(existing, lookup, updateUser);
    if (!user) {
      throw socialLoginError();
    }
    await handleExistingUser(
      user,
      avatarUrl,
      config,
      usable && emailVerified === true ? email : undefined,
    );
    return user;
  }
  if (existingUsersOnly) {
    return null;
  }
  if (!allowRegistration) {
    throw socialLoginError('Social registration is disabled');
  }
  if (!usable || !isSocialRegistrationEmailAllowed(lookup)) {
    throw socialLoginError();
  }
  return createSocialUser({
    email,
    avatarUrl,
    provider,
    providerKey: `${provider}Id`,
    providerId: id,
    username,
    name,
    emailVerified,
    lookup,
  });
}

/**
 * Copies a provider's profile picture into file storage and returns its stored URL, after `save`
 * wrote it to the account. A picture that cannot be downloaded or stored is logged and skipped:
 * the sign-in does not depend on it.
 */
export async function importSocialAvatar({
  userId,
  avatarUrl,
  resizeAvatar,
  processAvatar,
  save,
}: {
  userId: string;
  avatarUrl: string;
  resizeAvatar: (params: { userId: string; input: string; wait: boolean }) => Promise<Buffer>;
  processAvatar: (params: { buffer: Buffer; userId: string; manual: string }) => Promise<string>;
  save?: (avatar: string) => Promise<unknown>;
}): Promise<string | undefined> {
  let avatar: string;
  try {
    const buffer = await resizeAvatar({ userId, input: avatarUrl, wait: false });
    avatar = await processAvatar({ buffer, userId, manual: 'false' });
  } catch (error) {
    logger.warn('[importSocialAvatar] Avatar was not updated', getSafeErrorMetadata(error));
    return undefined;
  }
  if (avatar) await save?.(avatar);
  return avatar;
}

/**
 * Saves an identity provider's avatar buffer into file storage and runs `save` with the resulting
 * URL. A picture that cannot be stored is logged and skipped so sign-in succeeds and the account
 * keeps its previous avatar.
 */
export async function saveIdentityProviderAvatar({
  saveBuffer,
  params,
  save,
}: {
  saveBuffer: (params: SaveBufferParams) => Promise<string | null | undefined>;
  params: SaveBufferParams;
  save?: (avatar: string) => Promise<unknown> | unknown;
}): Promise<string | undefined> {
  let imagePath: string | null | undefined;
  try {
    imagePath = await saveBuffer(params);
  } catch (error) {
    logger.warn('[saveIdentityProviderAvatar] Avatar was not updated', getSafeErrorMetadata(error));
    return undefined;
  }
  if (!imagePath) {
    return undefined;
  }
  await save?.(imagePath);
  return imagePath;
}

/**
 * Creates a social first-login user through `createUserOnce`, which admits it under the config of
 * the role it is created with. A new account goes through `finishNewUser` with that config; an
 * account a concurrent first login created is admitted like a found account and goes through
 * `refreshExistingUser` with the config its login continues under, as any account the login
 * finds does. A failure throws the coded `AUTH_FAILED` error `socialLogin` hands to its passport
 * callback, with the reason (`AUTH_FAILED` or the email-domain policy) as its message.
 */
export async function provisionSocialUser({
  lookup,
  newUser,
  getAppConfig,
  getBalanceConfig,
  createUserIfAbsent,
  findBalanceByUser,
  finishNewUser,
  refreshExistingUser,
}: {
  lookup: SocialUserLookup;
  newUser: NewUserData;
  getAppConfig: GetAppConfig;
  getBalanceConfig: GetBalanceConfig;
  createUserIfAbsent: CreateUserIfAbsent;
  findBalanceByUser: FindBalanceByUser;
  finishNewUser: (user: UserRecord, appConfig: AppConfig) => Promise<UserRecord>;
  refreshExistingUser: (user: UserRecord, appConfig: AppConfig) => Promise<void>;
}): Promise<UserRecord> {
  const result = await createUserOnce({
    newUser,
    email: newUser.emailVerified === true ? newUser.email : '',
    getAppConfig,
    getBalanceConfig,
    strategyName: `${lookup.provider}Login`,
    lookup: async () => {
      const result = await resolveSocialUser(lookup);
      return result.user ? result : { user: null, error: ErrorTypes.AUTH_FAILED };
    },
    createUserIfAbsent,
    findBalanceByUser,
  });
  if (result.error !== null) {
    throw Object.assign(new Error(result.error), { code: ErrorTypes.AUTH_FAILED });
  }
  if (result.created) return finishNewUser(result.user, result.appConfig);

  await refreshExistingUser(result.user, result.appConfig);
  return result.user;
}
