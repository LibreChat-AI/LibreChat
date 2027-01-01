interface UserWithPassword {
  password?: string;
  [key: string]: unknown;
}

export interface ComparePasswordDeps {
  compare: (candidatePassword: string, hash: string) => Promise<boolean>;
}

/** Compares a candidate password against a user's hashed password. */
export async function comparePassword(
  user: UserWithPassword,
  candidatePassword: string,
  deps: ComparePasswordDeps,
): Promise<boolean> {
  if (!user) {
    throw new Error('No user provided');
  }

  if (!user.password) {
    throw new Error('No password, likely an email first registered via Social/OIDC login');
  }

  return deps.compare(candidatePassword, user.password);
}

/** Compared with when the account has no password of its own. */
const NO_PASSWORD_HASH = '$2b$10$MD.7raoMqTfGS3F55zB.bOFPhQwUDs36X5KaWj.rlELdwqhFdEG0a';

/** Whether this is the password of an account that signs in with one. */
export async function checkLocalPassword(
  user: { password?: string | null; provider?: string | null } | null | undefined,
  candidatePassword: string,
  deps: ComparePasswordDeps,
): Promise<boolean> {
  const stored = user && hasLocalPassword(user) ? user.password : null;
  const isMatch = await deps.compare(candidatePassword, stored ?? NO_PASSWORD_HASH);
  return stored != null && isMatch;
}

/** Whether the account signs in with a password stored here. Old records have no provider. */
export function isLocalAccount(user: { provider?: string | null }): boolean {
  return !user.provider || user.provider === 'local';
}

/** Whether a password sign-in can apply: one is stored, and the account signs in with it. */
export function hasLocalPassword(user: {
  password?: string | null;
  provider?: string | null;
}): boolean {
  return !!user.password && isLocalAccount(user);
}
