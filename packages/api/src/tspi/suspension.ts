/** A chat account an admin deactivated on the TSPI Users page: refused at sign-in, on every
 * authenticated request and on token refresh, until an admin activates it again. */
export const ACCOUNT_SUSPENDED_CODE = 'ACCOUNT_SUSPENDED';
export const ACCOUNT_SUSPENDED_MESSAGE =
  'This account has been deactivated. Contact your administrator.';

export function isAccountSuspended(user: { suspendedAt?: Date | string | null } | null): boolean {
  return user?.suspendedAt != null;
}

/** The passport `info` for a deactivated account, or null when the account may sign in. */
export function accountSuspendedInfo(
  user: { suspendedAt?: Date | string | null } | null,
): { message: string; code: typeof ACCOUNT_SUSPENDED_CODE } | null {
  return isAccountSuspended(user)
    ? { message: ACCOUNT_SUSPENDED_MESSAGE, code: ACCOUNT_SUSPENDED_CODE }
    : null;
}
