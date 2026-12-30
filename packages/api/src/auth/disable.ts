import { logger, runAsSystem } from '@librechat/data-schemas';
import { isTwoFactorPolicyProvider } from 'librechat-data-provider';
import type { TwoFactorDisableUpdate } from './enrollment';
import type { UserDocumentId } from './verification';
import { createTwoFactorDisableUpdate } from './enrollment';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface TwoFactorAccountEntry {
  _id: UserDocumentId;
  email: string;
  provider: string;
  tenantId?: string;
  twoFactorEnabled?: boolean;
}

export interface DisabledTwoFactorAccount {
  id: string;
  tenantId?: string;
  disabled: boolean;
  signedOut: boolean;
}

export type DisableTwoFactorResult =
  | { ok: true; accounts: DisabledTwoFactorAccount[] }
  | { ok: false; error: { code: 'unknown_email' | 'not_enabled' } }
  | { ok: false; error: { code: 'incomplete' }; accounts: DisabledTwoFactorAccount[] };

/** Accounts of outside providers with two-factor on, which `twoFactor.externalSignIn` asks for a code. */
export async function listExternalTwoFactorAccounts(
  findAccounts: (filter: { twoFactorEnabled: true }) => Promise<TwoFactorAccountEntry[]>,
): Promise<TwoFactorAccountEntry[]> {
  const accounts = await runAsSystem(() => findAccounts({ twoFactorEnabled: true }));
  return accounts.filter(({ provider }) => !isTwoFactorPolicyProvider(provider));
}

/**
 * Turns two-factor off for every account that signs in with `email`, one in each tenant that has
 * it, on an operator's request, and ends their sessions.
 */
export async function disableTwoFactorByEmail({
  email,
  findAccounts,
  updateUser,
  deleteSessions,
  awaitAuthUserDocEviction,
}: {
  email: string;
  findAccounts: (filter: { email: string }) => Promise<TwoFactorAccountEntry[]>;
  updateUser: (userId: string, update: TwoFactorDisableUpdate) => Promise<object | null>;
  deleteSessions: (userId: string) => Promise<unknown>;
  awaitAuthUserDocEviction: (userId: string) => Promise<void>;
}): Promise<DisableTwoFactorResult> {
  const found = await runAsSystem(() => findAccounts({ email }));
  if (!found.length) return { ok: false, error: { code: 'unknown_email' } };
  const enabled = found.filter(({ twoFactorEnabled }) => twoFactorEnabled);
  if (!enabled.length) return { ok: false, error: { code: 'not_enabled' } };

  const accounts: DisabledTwoFactorAccount[] = [];
  for (const { _id, tenantId } of enabled) {
    const id = _id.toString();
    const account = { id, tenantId, disabled: false, signedOut: false };
    accounts.push(account);
    try {
      await runAsSystem(async () => {
        account.disabled = (await updateUser(id, createTwoFactorDisableUpdate())) != null;
        await deleteSessions(id);
        await awaitAuthUserDocEviction(id);
        account.signedOut = true;
      });
    } catch (error) {
      logger.error('[disableTwoFactor] An account was not finished', getSafeErrorMetadata(error));
    }
  }
  return accounts.every(({ disabled, signedOut }) => disabled && signedOut)
    ? { ok: true, accounts }
    : { ok: false, error: { code: 'incomplete' }, accounts };
}
