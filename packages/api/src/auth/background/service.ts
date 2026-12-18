import { z } from 'zod';
import { logger, decryptV2, encryptV2, tenantStorage } from '@librechat/data-schemas';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type { TokenMethods } from '@librechat/data-schemas';
import type { OpenIDRefreshFlightService } from '~/auth/openid/flight';
import type { BackgroundSignInRequiredReason } from './errors';
import type { LeaseContext } from '~/auth/openid/types';
import {
  BackgroundSignInError,
  BackgroundSignInRefusedError,
  BackgroundSignInRequiredError,
} from './errors';
import { isOpenIdIssuerMatch, normalizeOpenIdIssuer } from '~/auth/openid';
import { getSafeErrorMetadata } from '~/utils';

export const BACKGROUND_SIGN_IN_TOKEN_TYPE = 'background_sign_in';
export const BACKGROUND_SIGN_IN_FLOW_MS: number = 10 * 60 * 1000;
/** A token is renewed this long before it ends, so a run does not start on one about to expire. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;
/** A short-lived token is kept for most of its life instead, but never into its last minute. */
const RENEW_BEFORE_MIN_MS = 60 * 1000;
/** How long an access token with no stated lifetime is reused. */
const UNSTATED_LIFETIME_MS = 5 * 60 * 1000;
/** Outlives one provider request and its save, so a run waits for a replica that is renewing. */
const RENEWAL_WAIT_MS = 60 * 1000;
/** How long to wait on another replica before checking whether its lease can be taken over. */
const LEASE_WAIT_MS = 3 * 1000;
/** Voids every flow a revocation could still meet, with room for clocks that disagree. */
const REVOKED_MS = BACKGROUND_SIGN_IN_FLOW_MS + 5 * 60 * 1000;
/** A use is recorded at most this often, so a busy user does not cost a write per run. */
const USE_INTERVAL_MS = 60 * 60 * 1000;
const WRITE_ATTEMPTS = 3;
/** A rotated token exists nowhere else until it is saved, so that save outlasts a short outage. */
const SAVE_ATTEMPTS = 5;
const SAVE_RETRY_MS = 250;

export interface BackgroundSignInPrincipal {
  id: string;
  provider?: string;
  tenantId?: string;
  openidId?: string;
  openidIssuer?: string;
  role?: string;
}

/** What the identity provider issued. `subject` and `issuer` come from a validated ID token. */
export interface BackgroundSignInGrant {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  subject?: string;
  issuer?: string;
}

export interface BackgroundSignInProvider {
  issuer(): string | undefined;
  authorizationUrl(request: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): Promise<string>;
  exchange(
    callback: URL,
    checks: { state: string; nonce: string; codeVerifier: string },
  ): Promise<BackgroundSignInGrant>;
  /** Throws {@link BackgroundSignInRefusedError} only when the provider rejected the token. */
  refresh(refreshToken: string): Promise<BackgroundSignInGrant>;
}

export interface BackgroundSignInSettings {
  enabled: boolean;
  maxAgeMs: number;
  idleMs: number;
  /** The runs that need a stored sign-in. */
  runs: readonly BackgroundSignInRun[];
}

export interface BackgroundSignInDependencies {
  store: Pick<TokenMethods, 'findToken' | 'replaceTokenIfCurrent' | 'deleteTokens'>;
  /** The lease that browser sessions refresh under, so one replica spends a refresh token once. */
  flights: Pick<
    OpenIDRefreshFlightService,
    | 'acquireOpenIDRefreshFlight'
    | 'completeOpenIDRefreshFlight'
    | 'createOpenIDRefreshFlightKey'
    | 'failOpenIDRefreshFlight'
    | 'waitForOpenIDRefreshFlight'
    | 'withOpenIDRefreshFlightLease'
  >;
  provider: BackgroundSignInProvider;
  getSettings(): Promise<BackgroundSignInSettings>;
  /** The active account, or null once it is gone or being deleted. */
  getPrincipal(userId: string): Promise<BackgroundSignInPrincipal | null>;
  /** Whether the user may still start any run that acts without them. */
  isPermitted(user: BackgroundSignInPrincipal): Promise<boolean>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** Shaped as `IUser.federatedTokens`. The refresh token never leaves this module. */
export interface BackgroundSignInTokens {
  access_token: string;
  id_token?: string;
  /** Epoch seconds. */
  expires_at?: number;
}

/** `forceRefresh` replaces the token this source handed out last, after a server rejected it. */
export type BackgroundSignInSource = (options?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}) => Promise<BackgroundSignInTokens>;

export interface BackgroundSignInStatus {
  /** Whether this user can store a sign-in. */
  enabled: boolean;
  connected: boolean;
  connectedAt?: number;
  /** When it ends if no run uses it before then. */
  expiresAt?: number;
}

export type BackgroundSignInRevocation =
  | 'user_request'
  | 'signed_out'
  | 'unlinked'
  | 'tenant_switched'
  | 'permission_lost';

export interface BackgroundSignIn {
  /** Where to send the user, and the sealed flow their browser brings back. */
  begin(
    user: BackgroundSignInPrincipal,
    returnTo: string,
  ): Promise<{ url: string; flow: string; maxAgeMs: number }>;
  /** The page to return to when `state` is this flow's; null for an ordinary sign-in's callback. */
  recognize(flow: string, state: string): Promise<string | null>;
  complete(flow: string, callback: URL): Promise<void>;
  resolve(user: BackgroundSignInPrincipal, signal?: AbortSignal): Promise<BackgroundSignInTokens>;
  isEnabled(): Promise<boolean>;
  /** A source a run can ask again while it works, or null when it needs no stored sign-in. */
  source(
    run: BackgroundSignInRun,
    user: BackgroundSignInPrincipal,
  ): Promise<BackgroundSignInSource | null>;
  /** The tokens a run must carry, or null when this kind of run or this user needs none. */
  provide(
    run: BackgroundSignInRun,
    user: BackgroundSignInPrincipal,
  ): Promise<BackgroundSignInTokens | null>;
  /** Also removes the sign-in of a user who may no longer start such runs. */
  status(user: BackgroundSignInPrincipal): Promise<BackgroundSignInStatus>;
  /** Removes the sign-in, and voids one that was started before this and has not finished. */
  revoke(user: BackgroundSignInPrincipal, reason: BackgroundSignInRevocation): Promise<void>;
}

/** Every write stores a fresh `version`, so the ciphertext compared on a swap is never reused. */
const signInSchema = z.object({
  kind: z.literal('sign_in'),
  version: z.string(),
  /** Fixed at capture and kept by refreshes, so a write can tell a reconnection apart. */
  lineage: z.string(),
  subject: z.string().min(1),
  /** The provider that issued it, so its token is never sent to one configured later. */
  issuedBy: z.string(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  idToken: z.string().optional(),
  /** Absent when the provider did not say. */
  expiresAt: z.number().optional(),
  renewAt: z.number(),
  capturedAt: z.number(),
  usedAt: z.number(),
});
const revokedSchema = z.object({
  kind: z.literal('revoked'),
  version: z.string(),
  at: z.number(),
});
const recordSchema = z.discriminatedUnion('kind', [signInSchema, revokedSchema]);
type SignInRecord = Omit<z.infer<typeof signInSchema>, 'version'>;
type RevokedRecord = Omit<z.infer<typeof revokedSchema>, 'version'>;

const flowSchema = z.object({
  state: z.string().min(1),
  nonce: z.string().min(1),
  codeVerifier: z.string().min(1),
  userId: z.string().min(1),
  tenantId: z.string().optional(),
  returnTo: z.string(),
  startedAt: z.number(),
});
type Flow = z.infer<typeof flowSchema>;

type Current =
  | { state: 'absent' }
  | { state: 'unreadable'; token: string }
  | { state: 'revoked'; token: string; at: number }
  | { state: 'signed_in'; token: string; record: SignInRecord };

/**
 * `encryptV2` hides the flow but does not detect a change to it, and the browser holds it. The
 * tag does, under a key derived for this one purpose.
 */
const tagOf = (sealed: string): string =>
  createHmac(
    'sha256',
    createHmac('sha256', process.env.CREDS_KEY ?? '')
      .update('librechat:background-sign-in:flow:v1')
      .digest(),
  )
    .update(sealed)
    .digest('base64url');

const random = (): string => randomBytes(32).toString('base64url');

function sameText(left: string, right: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

const isSameTokens = (left: SignInRecord, right: SignInRecord): boolean =>
  left.accessToken === right.accessToken && left.refreshToken === right.refreshToken;

const tokensOf = (record: SignInRecord): BackgroundSignInTokens => ({
  access_token: record.accessToken,
  ...(record.idToken ? { id_token: record.idToken } : {}),
  ...(record.expiresAt != null ? { expires_at: Math.floor(record.expiresAt / 1000) } : {}),
});

/**
 * A sign-in a user gives for runs that act for them while they are away: channel messages,
 * schedules, events and API keys. It comes from its own authorization, never from the browser
 * session, so neither one's refresh can invalidate the other's. Records live encrypted in the
 * token collection, one per user, tenant and issuer. A write replaces only the exact version that
 * was read; a revocation deletes whatever is there.
 */
export function createBackgroundSignIn({
  store,
  flights,
  provider,
  getSettings,
  getPrincipal,
  isPermitted,
  now = Date.now,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: BackgroundSignInDependencies): BackgroundSignIn {
  const audit = (event: string, user: BackgroundSignInPrincipal, reason?: string): void => {
    logger.info(`[backgroundSignIn] ${event}`, {
      userId: user.id,
      ...(user.tenantId ? { tenantId: user.tenantId } : {}),
      ...(reason ? { reason } : {}),
    });
  };

  const scopeOf = (user: BackgroundSignInPrincipal): string => {
    const issuer = normalizeOpenIdIssuer(user.openidIssuer ?? provider.issuer()) ?? '';
    const owner = createHash('sha256')
      .update(JSON.stringify([user.tenantId ?? null, user.id, issuer]))
      .digest('base64url');
    return `${BACKGROUND_SIGN_IN_TOKEN_TYPE}:${owner}`;
  };

  /** Store calls run under the owner's tenant, whichever request they were made from. */
  async function persist<T>(
    user: BackgroundSignInPrincipal,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await (user.tenantId
        ? tenantStorage.run({ tenantId: user.tenantId, userId: user.id }, operation)
        : operation());
    } catch (error) {
      logger.error('[backgroundSignIn] Store unavailable', getSafeErrorMetadata(error));
      throw new BackgroundSignInError('unavailable');
    }
  }

  const permitted = (user: BackgroundSignInPrincipal) => persist(user, () => isPermitted(user));

  async function read(user: BackgroundSignInPrincipal): Promise<Current> {
    const row = await persist(user, () => store.findToken({ scope: scopeOf(user) }));
    if (!row) return { state: 'absent' };
    const { token } = row;
    try {
      const record = recordSchema.parse(JSON.parse(await decryptV2(token)));
      if (record.kind === 'revoked') return { state: 'revoked', token, at: record.at };
      return { state: 'signed_in', token, record };
    } catch {
      logger.error('[backgroundSignIn] Stored record is unreadable', { userId: user.id });
      return { state: 'unreadable', token };
    }
  }

  /** Stores over exactly the version that was read; null when the row has moved on. */
  async function write(
    user: BackgroundSignInPrincipal,
    expected: string | null,
    record: SignInRecord | RevokedRecord,
    expiresInMs: number,
  ): Promise<string | null> {
    const token = await encryptV2(JSON.stringify({ ...record, version: randomUUID() }));
    const stored = await persist(user, () =>
      store.replaceTokenIfCurrent(scopeOf(user), expected, {
        userId: user.id,
        type: BACKGROUND_SIGN_IN_TOKEN_TYPE,
        token,
        expiresIn: Math.max(1, Math.ceil(expiresInMs / 1000)),
      }),
    );
    return stored ? token : null;
  }

  const writeSignIn = (
    user: BackgroundSignInPrincipal,
    expected: string | null,
    record: SignInRecord,
    { maxAgeMs, idleMs }: BackgroundSignInSettings,
  ) =>
    write(
      user,
      expected,
      record,
      Math.min(record.capturedAt + maxAgeMs, record.usedAt + idleMs) - now(),
    );

  const remove = (user: BackgroundSignInPrincipal, token: string) =>
    persist(user, () => store.deleteTokens({ scope: scopeOf(user), token }));

  function invalidity(
    user: BackgroundSignInPrincipal,
    record: SignInRecord,
    settings: BackgroundSignInSettings,
  ): BackgroundSignInRequiredReason | undefined {
    if (record.subject !== user.openidId || record.issuedBy !== (provider.issuer() ?? ''))
      return 'identity_mismatch';
    if (record.capturedAt + settings.maxAgeMs <= now()) return 'expired';
    if (record.usedAt + settings.idleMs <= now()) return 'idle';
    return undefined;
  }

  /** Returns undefined when the row moved on: the user may have signed in again meanwhile. */
  async function refuse(
    user: BackgroundSignInPrincipal,
    token: string,
    reason: BackgroundSignInRequiredReason,
  ): Promise<undefined> {
    const { deletedCount } = await remove(user, token);
    if (!deletedCount) return undefined;
    audit(reason === 'expired' || reason === 'idle' ? 'expired' : 'deleted', user, reason);
    throw new BackgroundSignInRequiredError(reason);
  }

  function lifetimeOf({
    expiresAt,
  }: BackgroundSignInGrant): Pick<SignInRecord, 'expiresAt' | 'renewAt'> {
    if (expiresAt == null) return { expiresAt, renewAt: now() + UNSTATED_LIFETIME_MS };
    const early = Math.max(RENEW_BEFORE_MIN_MS, (expiresAt - now()) / 3);
    return { expiresAt, renewAt: expiresAt - Math.min(RENEW_BEFORE_MS, early) };
  }

  /**
   * Refreshes the record stored as `token`; the caller holds its lease. Returns undefined when the
   * row moved on, so the caller reads it again: a revocation or a reconnection always wins.
   * `assertLeaseOwned` throws once another replica took over: a token it may have spent is neither
   * sent nor, when the provider refuses it, held against the record.
   */
  async function refresh(
    user: BackgroundSignInPrincipal,
    token: string,
    record: SignInRecord,
    settings: BackgroundSignInSettings,
    assertLeaseOwned: LeaseContext['assertLeaseOwned'],
  ): Promise<SignInRecord | undefined> {
    await assertLeaseOwned();
    let grant: BackgroundSignInGrant;
    try {
      grant = await provider.refresh(record.refreshToken);
    } catch (error) {
      if (error instanceof BackgroundSignInRefusedError) {
        await assertLeaseOwned();
        return refuse(user, token, 'refused');
      }
      logger.warn('[backgroundSignIn] Refresh unavailable', { userId: user.id });
      throw new BackgroundSignInError('unavailable');
    }
    if (
      (grant.subject != null && grant.subject !== record.subject) ||
      (grant.issuer != null &&
        !isOpenIdIssuerMatch(user.openidIssuer ?? provider.issuer(), grant.issuer))
    )
      return refuse(user, token, 'identity_mismatch');

    const next: SignInRecord = {
      ...record,
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken ?? record.refreshToken,
      idToken: grant.idToken ?? record.idToken,
      ...lifetimeOf(grant),
      usedAt: now(),
    };
    let expected = token;
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      try {
        if (await writeSignIn(user, expected, next, settings)) {
          audit('refreshed', user);
          return next;
        }
        const current = await read(user);
        if (current.state !== 'signed_in' || current.record.lineage !== record.lineage)
          return undefined;
        /** This very write landed although the store reported an error. */
        if (isSameTokens(current.record, next)) return next;
        /** Only a recorded use of the tokens replaced here is overwritten, never later ones. */
        if (!isSameTokens(current.record, record)) return undefined;
        expected = current.token;
      } catch {
        /** Already logged. A write that landed before its error is found by the next read. */
        await wait(SAVE_RETRY_MS * 2 ** attempt);
      }
    }
    throw new BackgroundSignInError('unavailable');
  }

  /**
   * Refreshes under the shared lease. `joined` means another replica just did. The record, not
   * the lease, says what came of it: undefined asks the caller to read it again.
   */
  async function renew(
    user: BackgroundSignInPrincipal,
    record: SignInRecord,
    settings: BackgroundSignInSettings,
    signal?: AbortSignal,
  ): Promise<SignInRecord | 'joined' | undefined> {
    /** Both tokens, because a provider that never rotates one still needs a lease per renewal. */
    const key = flights.createOpenIDRefreshFlightKey({
      user: {
        id: user.id,
        openidId: user.openidId,
        tenantId: user.tenantId,
        openidIssuer: user.openidIssuer ?? provider.issuer(),
      },
      refreshToken: JSON.stringify([record.refreshToken, record.accessToken]),
    });
    const { acquired, ownerId } = await persist(user, () =>
      flights.acquireOpenIDRefreshFlight({ key }),
    );
    if (!acquired) {
      const joined = await flights
        .waitForOpenIDRefreshFlight({ key, timeoutMs: LEASE_WAIT_MS, signal })
        .catch(() => null);
      return joined ? 'joined' : undefined;
    }

    /** A lease that cannot be settled lapses by itself, and nobody needs this one again. */
    const settle = (outcome: Promise<unknown>) => outcome.catch(() => undefined);
    const work = async (
      assertLeaseOwned: LeaseContext['assertLeaseOwned'],
    ): Promise<SignInRecord | undefined> => {
      const current = await read(user);
      if (current.state !== 'signed_in' || !isSameTokens(current.record, record)) return undefined;
      return refresh(user, current.token, current.record, settings, assertLeaseOwned);
    };
    try {
      return await flights.withOpenIDRefreshFlightLease({
        key,
        ownerId,
        operation: async ({ assertLeaseOwned, markLeaseSettled }) => {
          let renewed: SignInRecord | undefined;
          try {
            renewed = await work(assertLeaseOwned);
          } finally {
            /** Says only when the token ends: replicas that waited read the record itself. */
            await settle(
              renewed
                ? flights.completeOpenIDRefreshFlight({
                    key,
                    ownerId,
                    tokens:
                      renewed.expiresAt == null
                        ? {}
                        : { expires_at: Math.floor(renewed.expiresAt / 1000) },
                  })
                : flights.failOpenIDRefreshFlight({ key, ownerId }),
            );
          }
          markLeaseSettled();
          return renewed;
        },
      });
    } catch (error) {
      if (error instanceof BackgroundSignInError || error instanceof BackgroundSignInRequiredError)
        throw error;
      logger.warn('[backgroundSignIn] Lost the refresh lease', { userId: user.id });
      return undefined;
    }
  }

  async function revoke(
    user: BackgroundSignInPrincipal,
    reason: BackgroundSignInRevocation,
  ): Promise<void> {
    /** By owner, so one stored while the account named another issuer goes too. */
    const erase = () =>
      persist(user, () =>
        store.deleteTokens({ userId: user.id, type: BACKGROUND_SIGN_IN_TOKEN_TYPE }),
      );
    if (!(await getSettings()).enabled) {
      /** Nothing can land later either, so a record left from before needs no marker. */
      await erase();
      return;
    }
    const held = await read(user);
    await erase();
    if (held.state === 'signed_in') audit('deleted', user, reason);
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const current = await read(user);
      const expected = current.state === 'absent' ? null : current.token;
      /** Holds no credential, only the time, for as long as an earlier flow could still land. */
      const marker: RevokedRecord = { kind: 'revoked', at: now() };
      if (!(await write(user, expected, marker, REVOKED_MS))) continue;
      if (current.state === 'signed_in') audit('deleted', user, reason);
      return;
    }
    throw new BackgroundSignInError('unavailable');
  }

  async function assertAllowed(user: BackgroundSignInPrincipal): Promise<void> {
    if (user.provider !== 'openid' || !user.openidId)
      throw new BackgroundSignInRequiredError('identity_mismatch');
    if (await permitted(user)) return;
    await revoke(user, 'permission_lost');
    throw new BackgroundSignInRequiredError('permission_lost');
  }

  /** `rejected` is an access token a server turned down, so it is replaced before its time. */
  async function obtain(
    user: BackgroundSignInPrincipal,
    { rejected, signal }: { rejected?: string; signal?: AbortSignal } = {},
  ): Promise<BackgroundSignInTokens> {
    const settings = await getSettings();
    if (!settings.enabled) throw new BackgroundSignInError('disabled');
    await assertAllowed(user);
    const deadline = now() + RENEWAL_WAIT_MS;
    /** Another replica renewed it meanwhile, so what is stored is the newest there is. */
    let joined = false;
    while (now() <= deadline) {
      signal?.throwIfAborted();
      const current = await read(user);
      /** Kept, not removed: a replica deployed with the wrong key must not erase every sign-in. */
      if (current.state === 'unreadable') throw new BackgroundSignInRequiredError('unreadable');
      if (current.state !== 'signed_in') throw new BackgroundSignInRequiredError('missing');
      const { token, record } = current;
      const reason = invalidity(user, record, settings);
      if (reason) {
        await refuse(user, token, reason);
        continue;
      }

      const isCurrent = joined
        ? record.expiresAt == null || record.expiresAt > now()
        : record.renewAt > now() && record.accessToken !== rejected;
      if (isCurrent) {
        const interval = Math.min(USE_INTERVAL_MS, settings.idleMs / 4);
        const isDue = record.usedAt + interval <= now();
        if (isDue && !(await writeSignIn(user, token, { ...record, usedAt: now() }, settings)))
          continue;
        return tokensOf(record);
      }
      /** A read that lags behind the replica that renewed it must not be repeated in a tight loop. */
      if (joined) await wait(SAVE_RETRY_MS);
      const renewed = await renew(user, record, settings, signal);
      joined = renewed === 'joined';
      if (renewed && renewed !== 'joined') return tokensOf(renewed);
    }
    throw new BackgroundSignInError('unavailable');
  }

  async function resolve(
    user: BackgroundSignInPrincipal,
    signal?: AbortSignal,
  ): Promise<BackgroundSignInTokens> {
    const tokens = await obtain(user, { signal });
    audit('used', user);
    return tokens;
  }

  async function source(
    run: BackgroundSignInRun,
    user: BackgroundSignInPrincipal,
  ): Promise<BackgroundSignInSource | null> {
    const { enabled, runs } = await getSettings();
    if (!enabled || !runs.includes(run) || user.provider !== 'openid') return null;
    let last: string | undefined;
    return async ({ forceRefresh, signal } = {}) => {
      signal?.throwIfAborted();
      /** One audit line for the run, not one for each server it calls. */
      const tokens = last
        ? await obtain(user, { signal, ...(forceRefresh ? { rejected: last } : {}) })
        : await resolve(user, signal);
      last = tokens.access_token;
      return tokens;
    };
  }

  const hasLapsed = (flow: Flow): boolean => flow.startedAt + BACKGROUND_SIGN_IN_FLOW_MS <= now();

  async function openFlow(sealed: string): Promise<Flow | null> {
    const split = sealed.lastIndexOf('.');
    const body = sealed.slice(0, split);
    if (split < 1 || !sameText(sealed.slice(split + 1), tagOf(body))) return null;
    try {
      return flowSchema.parse(JSON.parse(await decryptV2(body)));
    } catch {
      return null;
    }
  }

  async function loadOwner(flow: Flow): Promise<BackgroundSignInPrincipal> {
    const load = () => getPrincipal(flow.userId);
    const user = await (flow.tenantId
      ? tenantStorage.run({ tenantId: flow.tenantId, userId: flow.userId }, load)
      : load());
    if (!user || user.provider !== 'openid' || user.tenantId !== flow.tenantId)
      throw new BackgroundSignInError('forbidden');
    return user;
  }

  async function exchange(
    flow: Flow,
    callback: URL,
    user: BackgroundSignInPrincipal,
  ): Promise<SignInRecord> {
    const { state, nonce, codeVerifier } = flow;
    const grant = await provider.exchange(callback, { state, nonce, codeVerifier }).catch(() => {
      throw new BackgroundSignInError('flow_invalid');
    });
    if (
      !grant.subject ||
      grant.subject !== user.openidId ||
      !isOpenIdIssuerMatch(user.openidIssuer ?? provider.issuer(), grant.issuer)
    ) {
      audit('rejected', user, 'identity_mismatch');
      throw new BackgroundSignInError('identity_mismatch');
    }
    if (!grant.refreshToken) throw new BackgroundSignInError('offline_access_unavailable');
    return {
      kind: 'sign_in',
      lineage: randomUUID(),
      subject: grant.subject,
      issuedBy: provider.issuer() ?? '',
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      idToken: grant.idToken,
      ...lifetimeOf(grant),
      capturedAt: now(),
      usedAt: now(),
    };
  }

  async function complete(sealed: string, callback: URL): Promise<void> {
    const flow = await openFlow(sealed);
    const state = callback.searchParams.get('state');
    if (!flow || !state || !sameText(flow.state, state) || hasLapsed(flow))
      throw new BackgroundSignInError('flow_invalid');
    const settings = await getSettings();
    if (!settings.enabled) throw new BackgroundSignInError('disabled');
    const user = await loadOwner(flow);
    if (!(await permitted(user))) throw new BackgroundSignInError('forbidden');
    const record = await exchange(flow, callback, user);
    /** Again: a slow provider must not let a flow outlive the marker that would void it. */
    if (hasLapsed(flow)) throw new BackgroundSignInError('flow_invalid');

    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const current = await read(user);
      if (current.state === 'revoked' && current.at >= flow.startedAt)
        throw new BackgroundSignInError('flow_invalid');
      const expected = current.state === 'absent' ? null : current.token;
      const stored = await writeSignIn(user, expected, record, settings);
      if (!stored) continue;
      /** Account deletion removes every token first; one stored after that finds no account. */
      try {
        await loadOwner(flow);
      } catch (error) {
        await remove(user, stored);
        throw error;
      }
      audit('captured', user);
      return;
    }
    throw new BackgroundSignInError('unavailable');
  }

  async function begin(user: BackgroundSignInPrincipal, returnTo: string) {
    if (!(await getSettings()).enabled) throw new BackgroundSignInError('disabled');
    if (user.provider !== 'openid' || !user.openidId || !(await permitted(user)))
      throw new BackgroundSignInError('forbidden');
    const flow: Flow = {
      returnTo,
      state: random(),
      nonce: random(),
      codeVerifier: random(),
      userId: user.id,
      tenantId: user.tenantId,
      startedAt: now(),
    };
    const url = await provider
      .authorizationUrl({
        state: flow.state,
        nonce: flow.nonce,
        codeChallenge: createHash('sha256').update(flow.codeVerifier).digest('base64url'),
      })
      .catch(() => {
        throw new BackgroundSignInError('unavailable');
      });
    const sealed = await encryptV2(JSON.stringify(flow));
    return { url, flow: `${sealed}.${tagOf(sealed)}`, maxAgeMs: BACKGROUND_SIGN_IN_FLOW_MS };
  }

  async function status(user: BackgroundSignInPrincipal): Promise<BackgroundSignInStatus> {
    const settings = await getSettings();
    if (!settings.enabled || user.provider !== 'openid' || !user.openidId)
      return { enabled: false, connected: false };
    const current = await read(user);
    if (!(await permitted(user))) {
      if (current.state === 'signed_in') await revoke(user, 'permission_lost');
      return { enabled: false, connected: false };
    }
    if (current.state !== 'signed_in' || invalidity(user, current.record, settings))
      return { enabled: true, connected: false };
    const { capturedAt, usedAt } = current.record;
    return {
      enabled: true,
      connected: true,
      connectedAt: capturedAt,
      expiresAt: Math.min(capturedAt + settings.maxAgeMs, usedAt + settings.idleMs),
    };
  }

  return {
    begin,
    complete,
    resolve,
    revoke,
    status,
    async recognize(sealed, state) {
      const flow = await openFlow(sealed);
      return flow && sameText(flow.state, state) ? flow.returnTo : null;
    },
    source,
    isEnabled: async () => (await getSettings()).enabled,
    provide: async (run, user) => (await (await source(run, user))?.()) ?? null,
  };
}
