import { logger, tenantStorage } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Whose automations: a person, within their tenant. */
export interface GrantOwner {
  ownerId: string;
  tenantId: string | null;
}

/** Renews what one owner allowed one kind of automation. Stops starting work once aborted. */
export type GrantRenewal = (owner: GrantOwner, signal: AbortSignal) => Promise<void>;

/** Called once a person's sign-in has been answered. It never throws and is not waited for. */
export type SignInListener = (user: {
  _id: { toString(): string };
  tenantId?: string | null;
}) => void;

/** Grants of one kind looked at together for one sign-in. */
export const RENEWAL_CONCURRENCY = 4;

const RENEWAL_TIMEOUT_MS = 30_000;

/**
 * Keeps the automations of someone who comes back running: what they allowed them starts its
 * time again whenever they sign in. A refreshed session is not a sign-in, since an open tab
 * refreshes with nobody there. Whatever fails is tried again at the next sign-in.
 */
export function createSignInRenewal({
  renewals,
  timeoutMs = RENEWAL_TIMEOUT_MS,
}: {
  /** Each is built on first use, so a sign-in path does not load every automation service. */
  renewals: Readonly<Record<string, () => GrantRenewal>>;
  timeoutMs?: number;
}): SignInListener {
  const run = async (kind: string, build: () => GrantRenewal, owner: GrantOwner): Promise<void> => {
    try {
      await build()(owner, AbortSignal.timeout(timeoutMs));
    } catch (error) {
      logger.warn(`[signIn] Could not renew the access of ${kind}`, getSafeErrorMetadata(error));
    }
  };
  return ({ _id, tenantId }) => {
    const owner: GrantOwner = { ownerId: _id.toString(), tenantId: tenantId ?? null };
    tenantStorage.run({ tenantId: tenantId ?? undefined, userId: owner.ownerId }, () => {
      for (const [kind, build] of Object.entries(renewals)) void run(kind, build, owner);
    });
  };
}
