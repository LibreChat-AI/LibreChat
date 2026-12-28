import { logger, tenantStorage } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Whose automations: a person, within their tenant. */
export interface GrantOwner {
  ownerId: string;
  tenantId: string | null;
}

/** Renews what one owner allowed one kind of automation. Stops starting work once aborted. */
export type GrantRenewal = (
  owner: GrantOwner,
  /** `concurrency` is how many grants are looked at together. */
  bounds: { signal: AbortSignal; concurrency: number },
) => Promise<void>;

/**
 * Called once a person's sign-in has been answered, with whoever that was. It never throws and
 * is not waited for.
 */
export type SignInListener = (
  user: { _id: { toString(): string }; tenantId?: string | null } | null | undefined,
) => void;

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_SECONDS = 30;

/**
 * Keeps the automations of someone who comes back running: what they allowed them starts its
 * time again whenever they sign in. A refreshed session is not a sign-in, since an open tab
 * refreshes with nobody there. Whatever fails is tried again at the next sign-in.
 */
export function createSignInRenewal({
  renewals,
  getAppConfig,
}: {
  /** Each is built on first use, so a sign-in path does not load every automation service. */
  renewals: Readonly<Record<string, () => GrantRenewal>>;
  /** Read for `endpoints.agents.signInRenewal`, which is the deployment's alone. */
  getAppConfig: (options: { baseOnly: true }) => Promise<Pick<AppConfig, 'endpoints'>>;
}): SignInListener {
  const run = async (kind: string, build: () => GrantRenewal, owner: GrantOwner): Promise<void> => {
    try {
      const limits = (await getAppConfig({ baseOnly: true })).endpoints?.agents?.signInRenewal;
      await build()(owner, {
        signal: AbortSignal.timeout((limits?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000),
        concurrency: limits?.concurrency ?? DEFAULT_CONCURRENCY,
      });
    } catch (error) {
      logger.warn(`[signIn] Could not renew the access of ${kind}`, getSafeErrorMetadata(error));
    }
  };
  return (user) => {
    if (!user) return;
    const { _id, tenantId } = user;
    const owner: GrantOwner = { ownerId: _id.toString(), tenantId: tenantId ?? null };
    tenantStorage.run({ tenantId: tenantId ?? undefined, userId: owner.ownerId }, () => {
      for (const [kind, build] of Object.entries(renewals)) void run(kind, build, owner);
    });
  };
}
