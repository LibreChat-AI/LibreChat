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
import { createUserOnce } from './provision';

export type SocialUserLookup = {
  findUser: FindUserByFields;
  provider: string;
  providerId?: string;
  email?: string;
  emailVerified?: boolean;
};

/** Facebook provides no address-verification claim. Its signup can only use open registration. */
export function isSocialRegistrationEmailAllowed({
  provider,
  emailVerified,
}: SocialUserLookup): boolean {
  return provider === 'facebook' || emailVerified === true;
}

/** An unverified profile address cannot satisfy an account's domain restriction. */
export function getSocialLoginEmail(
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

  const address = email?.trim();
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
