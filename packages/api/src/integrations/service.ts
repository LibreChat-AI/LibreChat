import jwt from 'jsonwebtoken';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { decryptV2, logger, UnreadableIntegrationToken } from '@librechat/data-schemas';
import { integrationFeatures, DEFAULT_INTEGRATION_RETENTION_DAYS } from 'librechat-data-provider';
import type {
  IntegrationAccountReason,
  IntegrationAccountStatus,
  IntegrationAccountView,
  IntegrationCredentialRef,
  IntegrationFeatureFlags,
  IntegrationAccount,
  IntegrationFeature,
} from 'librechat-data-provider';
import type { IntegrationDefaultResult, IntegrationAccounts } from '@librechat/data-schemas';
import type {
  PullRequestOAuthStore,
  PullRequestGrant,
  PullRequestStoredGrant,
} from '~/pulls/oauth';
import type { PullRequestFetch } from '~/pulls/shared';
import type { GitHubIntegration } from './settings';
import {
  TokenRejectedError,
  GrantRejectedError,
  revokeGitHubGrant,
  fetchGitHubProfile,
  requestGitHubGrant,
} from './github';
import { authorizationScopes, formatScopeParam, missingScopes, requiredScopes } from './scopes';
import { PULL_REQUEST_OAUTH_GENERATION_TYPE, PULL_REQUEST_OAUTH_TYPE } from '~/pulls/oauth';
import { createPullRequestOAuth, pullRequestGrants, oauthEndpoints } from '~/pulls/oauth';
import { getSafeErrorMetadata } from '~/utils';
import { isRecord } from '~/pulls/shared';

export const INTEGRATION_OAUTH_CALLBACK_PATH = '/api/integrations/oauth/callback';
const STATE_AUDIENCE = 'librechat:integration-oauth';
const DAY_MS = 24 * 60 * 60 * 1000;
/** An access token this close to expiring is refreshed first. */
const REFRESH_SKEW_MS = 60_000;

/** Reconnecting an account finished under a different GitHub identity. */
export class AccountMismatchError extends Error {
  readonly code = 'account_mismatch';
  readonly accountId: string;
  constructor(accountId: string) {
    super('Signed in to a different GitHub account');
    this.name = 'AccountMismatchError';
    this.accountId = accountId;
  }
}

export type IntegrationFailureCode = 'not_connected' | 'expired' | 'reconnect' | 'pending';
export type IntegrationTokenResult =
  | { ok: true; account: IntegrationAccount; token: string }
  | { ok: false; error: { code: IntegrationFailureCode } };

/** What a verified `state` carries back to the callback. */
export interface IntegrationState {
  userId: string;
  tenantId?: string;
  host: string;
  client: GitHubIntegration['client'];
  features: IntegrationFeature[];
  privateRepos: boolean;
  nonce: string;
  flowId: string;
  /** The account a re-consent flow was started for. */
  accountId?: string;
}

export interface ConnectOptions {
  features: IntegrationFeature[];
  privateRepos?: boolean;
  /** Re-consent for this account (more scopes); otherwise a new account may be added. */
  accountId?: string;
}

type TokenMode = 'preview' | 'cleanup';
type Stored = PullRequestStoredGrant;
type Held = { account: IntegrationAccount; credential: IntegrationCredentialRef };

const fail = (code: IntegrationFailureCode): IntegrationTokenResult => ({
  ok: false,
  error: { code },
});
const flowIdOf = (userId: string, nonce: string) => `integration-oauth:${userId}:${nonce}`;
const toFlags = (features: readonly IntegrationFeature[]): Partial<IntegrationFeatureFlags> =>
  Object.fromEntries(features.map((f) => [f, true]));

/** Why an account cannot be used with the configured client, or null when it can. */
export function configMismatch(
  account: IntegrationAccount,
  gh: GitHubIntegration,
): IntegrationAccountReason | null {
  if (account.host !== gh.host) return 'host_changed';
  if (account.client !== 'token' && account.client !== gh.client) return 'kind_changed';
  if (account.client !== 'token' && account.clientId !== gh.clientId) return 'client_changed';
  return null;
}

/** Scopes each feature that is on still lacks. A GitHub App's permissions are fixed by the app,
 *  so they are not compared here; a 403 on use reports them (`missing_permission`). */
function missingByFeature(
  account: IntegrationAccount,
  gh: GitHubIntegration,
): IntegrationAccountView['missing'] {
  if (account.client !== 'oauth_app') return {};
  const out: IntegrationAccountView['missing'] = {};
  for (const feature of integrationFeatures) {
    if (!account.features[feature] || !gh.features[feature]) continue;
    const need = requiredScopes({
      provider: 'github',
      client: 'oauth_app',
      features: { [feature]: true },
      overrides: gh.overrides,
    });
    const lacks = missingScopes(account.scopes, need, 'oauth_app', 'github');
    if (lacks.length > 0) out[feature] = lacks;
  }
  return out;
}

export function viewAccount(
  account: IntegrationAccount,
  gh: GitHubIntegration | null,
  override?: { status: IntegrationAccountStatus; reason: IntegrationAccountReason },
): IntegrationAccountView {
  if (gh == null || account.provider !== 'github') return { ...account, ...override, missing: {} };
  const mismatch = configMismatch(account, gh);
  if (mismatch != null) return { ...account, status: 'reconnect', reason: mismatch, missing: {} };
  if (override != null) return { ...account, ...override, missing: {} };
  const missing = missingByFeature(account, gh);
  const lacking = account.status === 'active' && Object.keys(missing).length > 0;
  return {
    ...account,
    ...(lacking ? { status: 'missing_permission' as const, reason: 'missing_scope' as const } : {}),
    missing,
  };
}

/**
 * Per-user GitHub accounts (OAuth App or GitHub App user authorization): sign-in, token reads with
 * refresh under a lease, the owner's list with the pull request grant backfill, and disconnect with
 * revocation. Tokens use the `pr_oauth` record format, so a linked pull request grant keeps working.
 */
export function createIntegrationService({
  accounts,
  store,
  fetchFn,
  secret,
  redirectUri,
  now = Date.now,
}: {
  accounts: IntegrationAccounts;
  store: PullRequestOAuthStore;
  fetchFn: PullRequestFetch;
  /** Signs the state and derives the PKCE verifier. Without it nobody can connect an account. */
  secret?: string;
  redirectUri: string;
  now?: () => number;
}) {
  const requireSecret = (): string => {
    if (!secret) throw new Error('Connecting an integration account needs a signing secret');
    return secret;
  };
  const verifierOf = (nonce: string) =>
    createHmac('sha256', requireSecret()).update(`integration-oauth:${nonce}`).digest('base64url');
  const reading = new Map<string, Promise<IntegrationTokenResult>>();
  /** Pull request grants this process found it should not link, so GitHub is not asked again. */
  const unlinked = new Set<string>();
  const skip = (key: string) => {
    if (unlinked.size >= 10_000) unlinked.clear();
    unlinked.add(key);
  };

  const retentionMs = (gh: GitHubIntegration) => gh.retentionDays * DAY_MS;
  /** An expiring token without a refresh token lives that long; any other, the retention. */
  const ttlSeconds = (record: Stored, gh: GitHubIntegration): number => {
    if (pullRequestGrants.isRefused(record)) return DAY_MS / 1000;
    if (record.refreshToken == null && record.accessExpiresAt != null) {
      const left = Math.ceil((record.accessExpiresAt - now()) / 1000);
      return Math.max(1, Math.min(left, retentionMs(gh) / 1000));
    }
    return retentionMs(gh) / 1000;
  };
  const isLive = (grant: PullRequestGrant, skew: number) =>
    grant.accessExpiresAt == null || grant.accessExpiresAt - skew > now();

  /** Stores a new version, only while the row holds `expected` when given; null if it moved on. */
  async function write(
    userId: string,
    id: string,
    record: Omit<PullRequestGrant, 'v'> | Omit<Extract<Stored, { refused: true }>, 'v'>,
    gh: GitHubIntegration,
    expected?: string,
  ): Promise<string | null> {
    const versioned = { ...record, v: randomUUID(), usedAt: now() } as Stored;
    const result = await accounts.writeToken(
      userId,
      id,
      JSON.stringify(versioned),
      ttlSeconds(versioned, gh),
      expected,
    );
    return result.ok ? result.raw : null;
  }

  async function mark(
    userId: string,
    { account, credential }: Held,
    status: IntegrationAccountStatus,
    reason: IntegrationAccountReason,
  ): Promise<void> {
    if (account.status === status && account.reason === reason) return;
    await accounts.update(
      userId,
      account.id,
      { status, reason, checkedAt: new Date(now()) },
      credential,
    );
  }

  /** The current `pr_oauth` generation; a record of another one is no connection. */
  const legacyGeneration = async (userId: string) =>
    (await store.findToken({ scope: `${PULL_REQUEST_OAUTH_GENERATION_TYPE}:${userId}` }))?.token ??
    'initial';

  async function resolve(
    userId: string,
    id: string,
    gh: GitHubIntegration,
    mode?: TokenMode,
    attempt = 0,
  ): Promise<IntegrationTokenResult> {
    const held = await accounts.credential(userId, id);
    if (held == null || (held.account.disconnecting && mode !== 'cleanup'))
      return fail('not_connected');
    const preview = mode === 'preview';
    const { account, credential } = held;
    if (configMismatch(account, gh) != null) return fail('reconnect');
    const row = await accounts.readToken(userId, id, new Date(now()));
    if (row == null) {
      if (!preview) await mark(userId, held, 'expired', 'revoked');
      return fail('expired');
    }
    const record = pullRequestGrants.parse(row.token);
    /** A shared `pr_oauth` row now holds another sign-in (the pull request flow replaced it). */
    if (credential.lineage != null && record.lineage !== credential.lineage) {
      return fail('reconnect');
    }
    if (record.clientId !== gh.clientId) return fail('reconnect');
    /** The pull request flow disconnected or signed in again since: that record is no connection. */
    const shared = credential.type === PULL_REQUEST_OAUTH_TYPE;
    if (shared && record.generation !== (await legacyGeneration(userId))) return fail('reconnect');
    if (pullRequestGrants.isRefused(record)) {
      if (!preview) await mark(userId, held, 'expired', 'invalid_grant');
      return fail('expired');
    }
    const grant = record;
    if (preview) {
      if (isLive(grant, 0)) return { ok: true, account, token: grant.accessToken };
      return fail(grant.refreshToken == null ? 'expired' : 'pending');
    }
    if (isLive(grant, grant.refreshToken == null ? 0 : REFRESH_SKEW_MS)) {
      await extend(userId, id, row, grant, gh);
      return { ok: true, account, token: grant.accessToken };
    }
    if (grant.refreshToken == null) {
      await mark(userId, held, 'expired', 'refresh_expired');
      return fail('expired');
    }
    if (grant.leaseUntil != null && grant.leaseUntil > now()) return fail('pending');
    const { v: _v, leaseUntil: _lease, ...unleased } = grant;
    /** Only the replica whose claim lands spends the refresh token (GitHub rotates it). */
    const claimed = await write(
      userId,
      id,
      { ...unleased, leaseUntil: now() + 2 * gh.requestSeconds * 1000 },
      gh,
      row.raw,
    );
    if (claimed == null)
      return attempt < 2 ? resolve(userId, id, gh, mode, attempt + 1) : fail('pending');
    let issued;
    try {
      issued = await requestGitHubGrant(
        fetchFn,
        gh,
        { grant_type: 'refresh_token', refresh_token: grant.refreshToken },
        now(),
      );
    } catch (error) {
      if (error instanceof GrantRejectedError) {
        const ended = await write(userId, id, pullRequestGrants.refusalOf(grant), gh, claimed);
        /** A sign-in that replaced the claimed grant meanwhile stands: answer from it instead. */
        if (ended == null)
          return attempt < 2 ? resolve(userId, id, gh, mode, attempt + 1) : fail('pending');
        await mark(userId, held, 'expired', 'invalid_grant');
        return fail('expired');
      }
      /** An outage: release the claim so the next attempt need not wait it out. */
      await write(userId, id, unleased, gh, claimed).catch((cause: unknown) => {
        logger.warn('[Integrations] Refresh claim not released', getSafeErrorMetadata(cause));
      });
      throw error;
    }
    const { accessExpiresAt: _old, ...kept } = unleased;
    const next = {
      ...kept,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken ?? grant.refreshToken,
      ...(issued.accessExpiresAt != null ? { accessExpiresAt: issued.accessExpiresAt } : {}),
    };
    /** Only this answer holds the live refresh token; a removed row or another grant stands. */
    let expected = claimed;
    for (let i = 0; i < 3; i++) {
      if ((await write(userId, id, next, gh, expected)) != null) {
        return { ok: true, account, token: issued.accessToken };
      }
      const current = await accounts.readToken(userId, id, new Date(now()));
      if (current == null || pullRequestGrants.parse(current.token).lineage !== grant.lineage) {
        return fail('pending');
      }
      expected = current.raw;
    }
    throw new Error('The refreshed grant could not be stored');
  }

  /** Restarts the retention at most once a day, so it runs from the last use. */
  async function extend(
    userId: string,
    id: string,
    row: { raw: string; expiresAt: Date },
    grant: PullRequestGrant,
    gh: GitHubIntegration,
  ): Promise<void> {
    if (grant.leaseUntil != null) return;
    if (grant.refreshToken == null && grant.accessExpiresAt != null) return;
    const left = row.expiresAt.getTime() - now();
    const keep = retentionMs(gh);
    /** Rewritten near the deadline, and at once when the configured retention got shorter. */
    if (left <= keep && left > keep - Math.min(DAY_MS, keep / 2)) return;
    const { v: _v, ...same } = grant;
    await write(userId, id, same, gh, row.raw);
  }

  /** The user's live `pr_oauth` grant on the configured host, as the pull request flow reads it. */
  async function legacyGrant(userId: string, gh: Pick<GitHubIntegration, 'host'>) {
    const scope = `${PULL_REQUEST_OAUTH_TYPE}:${userId}:github:${gh.host}`;
    const row = await store.findToken({ scope });
    if (row == null) return null;
    if (row.expiresAt != null && new Date(row.expiresAt).getTime() <= now()) return null;
    const record = pullRequestGrants.parse(await decryptV2(row.token));
    if (pullRequestGrants.isRefused(record)) return null;
    if (record.refreshToken == null && !isLive(record, 0)) return null;
    if (record.generation !== (await legacyGeneration(userId))) return null;
    return { scope, record, raw: row.token };
  }

  /** Refresh can rotate the ciphertext without replacing the sign-in. Never follow a new lineage. */
  async function unlink(scope: string, lineage: string, raw: string): Promise<void> {
    let token = raw;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await store.deleteTokens({ scope, token });
      if (isRecord(result) && result.deletedCount === 1) return;
      const current = await store.findToken({ scope });
      if (current == null) return;
      const grant = pullRequestGrants.parse(await decryptV2(current.token));
      if (grant.lineage !== lineage) return;
      token = current.token;
    }
    throw new Error('The pull request grant changed during disconnect');
  }

  // Compare immutable GitHub ids when this sign-in predates the lineage pin or
  // a newer sign-in replaced it. A failed lookup must leave both grants alone.
  async function previous(
    user: string,
    { account, credential }: Held,
    gh: GitHubIntegration | null,
  ) {
    if (credential.type !== 'integration_oauth') return null;
    let prior = await legacyGrant(user, account);
    if (!prior || prior.record.clientId !== account.clientId) return null;
    if (credential.legacyLineage === prior.record.lineage) return prior;
    // Another account already owns this sign-in, even if its access token expired.
    if (await accounts.linked(user, prior.record.lineage)) return null;
    // With the integration off there is nothing to ask GitHub with, now or later. The older
    // sign-in is left alone and listed as its own, so only the account asked about goes.
    if (gh == null) return null;
    if (gh.host !== account.host || gh.clientId !== prior.record.clientId) {
      throw new Error('Cannot identify the previous GitHub sign-in');
    }
    if (prior.record.refreshToken && !isLive(prior.record, 0)) {
      // Only the pull request flow may rotate its grant. Check the generation again
      // before using the refreshed token to identify this particular sign-in.
      const pulls = createPullRequestOAuth({
        store,
        fetchFn,
        secret: requireSecret(),
        redirectUri,
        now,
      });
      const access = await pulls.token(user, { ...gh, requestTimeoutSeconds: gh.requestSeconds });
      const fresh = await legacyGrant(user, account);
      if (fresh == null || fresh.record.lineage !== prior.record.lineage) return null;
      if (!access || fresh.record.accessToken !== access)
        throw new Error('Previous sign-in changed');
      prior = fresh;
    }
    try {
      const profile = await fetchGitHubProfile(fetchFn, gh, prior.record.accessToken);
      return profile.account.id === account.account.id ? prior : null;
    } catch (error) {
      // GitHub has rejected this token and there is no way for it to become live again.
      if (error instanceof TokenRejectedError && !prior.record.refreshToken) return null;
      throw error;
    }
  }

  /** Links the pull request grant without copying it (same row, pinned lineage), unless the same
   *  GitHub account was connected through this flow. True when an account was written. */
  async function link(
    userId: string,
    gh: GitHubIntegration,
    held: Held[],
    { scope, record }: NonNullable<Awaited<ReturnType<typeof legacyGrant>>>,
  ): Promise<{ id: string } | 'same' | 'limit' | 'changed'> {
    const { account, scopes } = await fetchGitHubProfile(fetchFn, gh, record.accessToken);
    const same = held.find(
      (h) => h.account.host === gh.host && h.account.account.id === account.id,
    );
    if (same != null && same.credential.type !== PULL_REQUEST_OAUTH_TYPE) return 'same';
    const fallback = record.refreshToken != null ? 'github_app' : 'oauth_app';
    const result = await accounts.upsert(
      {
        user: userId,
        provider: 'github',
        host: gh.host,
        account,
        client: record.clientId === gh.clientId ? gh.client : fallback,
        clientId: record.clientId,
        credential: {
          type: PULL_REQUEST_OAUTH_TYPE,
          scope,
          identifier: `github:${gh.host}`,
          lineage: record.lineage,
          generation: record.generation,
        },
        scopes: scopes ?? [],
        features: { pulls: true },
        status: 'active',
        reason: null,
        checkedAt: new Date(now()),
      },
      { limit: gh.maxAccounts },
    );
    if (!result.ok) return result.error.code === 'conflict' ? 'changed' : 'limit';
    /** A disconnect during the profile read deleted the grant: do not bring its account back. */
    const still = await legacyGrant(userId, gh);
    if (still?.record.lineage !== record.lineage) {
      if (result.created) await accounts.remove(userId, result.value.id, record.lineage);
      return 'limit';
    }
    await ensureDefaults(userId, result.value, ['pulls']);
    return { id: result.value.id };
  }

  async function ensureDefaults(
    userId: string,
    account: IntegrationAccount,
    features: readonly IntegrationFeature[],
  ): Promise<void> {
    for (const feature of features) {
      const current = await accounts.getDefault(userId, account.provider, account.host, feature);
      if (current == null) await accounts.setDefault(userId, account.id, feature);
    }
  }

  /** The account's access token, refreshed when about to expire, or a typed failure. */
  async function token(
    userId: string,
    id: string,
    gh: GitHubIntegration,
    mode?: TokenMode,
  ): Promise<IntegrationTokenResult> {
    // Neither a read-only preview nor a removal can share a normal refresh in flight.
    if (mode != null) return resolve(userId, id, gh, mode);
    const key = `${userId}\0${id}`;
    const pending = reading.get(key);
    if (pending != null) return pending;
    const started = resolve(userId, id, gh);
    reading.set(key, started);
    try {
      return await started;
    } finally {
      if (reading.get(key) === started) reading.delete(key);
    }
  }

  return {
    hasNotice(user: string): Promise<boolean> {
      return accounts.hasNotice(user);
    },
    noticeId(user: string): Promise<string | null> {
      return accounts.noticeId(user);
    },
    clearNotice(user: string, id?: string): Promise<string | null> {
      return accounts.clearNotice(user, id);
    },
    async expectedAccount(userId: string, accountId: string): Promise<string | null> {
      const account = await accounts.get(userId, accountId);
      if (account == null || account.disconnecting) return null;
      return account.account.login ?? account.account.name ?? null;
    },
    async authorizationUrl(
      user: { id: string; tenantId?: string },
      gh: GitHubIntegration,
      options: ConnectOptions,
    ): Promise<{ url: string; flowId: string } | null> {
      const features = options.features.filter((f) => gh.features[f]);
      if (features.length === 0) return null;
      const target = options.accountId ? await accounts.get(user.id, options.accountId) : null;
      if (options.accountId && (target == null || target.disconnecting || target.host !== gh.host))
        return null;
      const nonce = randomBytes(16).toString('base64url');
      const state = jwt.sign(
        {
          sub: user.id,
          h: gh.host,
          k: gh.client,
          f: features,
          pv: options.privateRepos === true,
          n: nonce,
          ...(target != null ? { a: target.id } : {}),
          ...(user.tenantId ? { t: user.tenantId } : {}),
        },
        requireSecret(),
        { audience: STATE_AUDIENCE, expiresIn: gh.flowMinutes * 60 },
      );
      const scopes = authorizationScopes(
        {
          provider: 'github',
          client: gh.client,
          features: toFlags(features),
          privateRepos: options.privateRepos === true,
          overrides: gh.overrides,
        },
        target?.scopes ?? [],
      );
      const challenge = createHash('sha256').update(verifierOf(nonce)).digest('base64url');
      const query = new URLSearchParams({
        client_id: gh.clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(scopes.length > 0 ? { scope: formatScopeParam('github', scopes) } : {}),
        /** Re-consent signs in as that account; adding one shows the account picker. */
        ...(target?.account.login ? { login: target.account.login } : { prompt: 'select_account' }),
      });
      const authorize = oauthEndpoints('github', gh.host).authorize;
      return { url: `${authorize}?${query.toString()}`, flowId: flowIdOf(user.id, nonce) };
    },

    verifyState(state: string): IntegrationState | null {
      let claims: unknown;
      try {
        claims = jwt.verify(state, requireSecret(), { audience: STATE_AUDIENCE });
      } catch {
        return null;
      }
      if (
        !isRecord(claims) ||
        typeof claims.sub !== 'string' ||
        typeof claims.h !== 'string' ||
        typeof claims.n !== 'string' ||
        (claims.k !== 'oauth_app' && claims.k !== 'github_app') ||
        !Array.isArray(claims.f) ||
        !claims.f.every((f) => (integrationFeatures as readonly unknown[]).includes(f)) ||
        (claims.t !== undefined && typeof claims.t !== 'string') ||
        (claims.a !== undefined && typeof claims.a !== 'string')
      ) {
        return null;
      }
      return {
        userId: claims.sub,
        host: claims.h,
        client: claims.k,
        features: claims.f as IntegrationFeature[],
        privateRepos: claims.pv === true,
        nonce: claims.n,
        flowId: flowIdOf(claims.sub, claims.n),
        ...(typeof claims.a === 'string' ? { accountId: claims.a } : {}),
        ...(typeof claims.t === 'string' ? { tenantId: claims.t } : {}),
      };
    },

    /** Exchanges the code, then creates or updates the account and stores its token. */
    async complete(
      state: IntegrationState,
      code: string,
      gh: GitHubIntegration,
    ): Promise<IntegrationAccount> {
      const { userId } = state;
      if (!(await store.isAgentTriggerPrincipalActive(userId))) throw new Error('Inactive user');
      let target: IntegrationAccount | null = null;
      if (state.accountId) {
        target = await accounts.get(userId, state.accountId);
        if (!target || target.disconnecting) throw new Error('The account is no longer connected');
      }
      const issued = await requestGitHubGrant(
        fetchFn,
        gh,
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: verifierOf(state.nonce),
        },
        now(),
      );
      const profile = await fetchGitHubProfile(fetchFn, gh, issued.accessToken);
      const existing = await accounts.get(userId, {
        provider: 'github',
        host: gh.host,
        accountId: profile.account.id,
      });
      /** A re-consent whose account was disconnected meanwhile must not bring it back. */
      if (
        existing?.disconnecting ||
        (state.accountId != null && existing?.id !== state.accountId)
      ) {
        // Only this uncommitted token belongs to the rejected callback.
        await revokeGitHubGrant(fetchFn, gh, issued.accessToken, true).catch((error: unknown) =>
          logger.warn(
            '[Integrations] Rejected consent could not be revoked',
            getSafeErrorMetadata(error),
          ),
        );
        if (target != null && profile.account.id !== target.account.id) {
          const current = await accounts.get(userId, target.id);
          if (current != null && !current.disconnecting) {
            throw new AccountMismatchError(current.id);
          }
        }
        throw new Error('The account to re-consent is no longer connected');
      }
      const prior = existing ? await accounts.credential(userId, existing.id) : null;
      if (existing != null && prior == null) throw new Error('The account is no longer connected');
      const features = state.features.filter((f) => gh.features[f]);
      // Only event setup consumes the popup id. A pulls-only re-consent can finish
      // before the events popup reads the list, but must not take over its setup.
      let flowId = features.includes('events') ? state.flowId : undefined;
      if (
        flowId == null &&
        prior?.account.features.events &&
        prior.credential.type === 'integration_oauth'
      ) {
        const previous = await accounts.readToken(userId, prior.account.id, new Date(now()));
        if (previous != null) {
          const grant = pullRequestGrants.parse(previous.token);
          if (!pullRequestGrants.isRefused(grant) && grant.clientId === gh.clientId)
            flowId = grant.flowId;
        }
      }
      const record = {
        v: randomUUID(),
        usedAt: now(),
        accessToken: issued.accessToken,
        ...(issued.refreshToken != null ? { refreshToken: issued.refreshToken } : {}),
        ...(issued.accessExpiresAt != null ? { accessExpiresAt: issued.accessExpiresAt } : {}),
        clientId: gh.clientId,
        lineage: randomUUID(),
        flowId,
      };
      const result = await accounts.consent(
        {
          user: userId,
          provider: 'github',
          host: gh.host,
          account: profile.account,
          client: gh.client,
          clientId: gh.clientId,
          scopes: gh.client === 'oauth_app' ? (issued.scopes ?? profile.scopes ?? []) : [],
          features: toFlags(features),
          status: 'active',
          reason: null,
          checkedAt: new Date(now()),
        },
        prior,
        {
          limit: gh.maxAccounts,
          token: JSON.stringify(record),
          expiresInSeconds: ttlSeconds(record, gh),
        },
      );
      if (!result.ok) {
        throw new Error(
          result.error.code === 'limit'
            ? 'Account limit reached'
            : 'The account changed during sign-in',
        );
      }
      const account = result.value;
      reading.delete(`${userId}\0${account.id}`);
      await ensureDefaults(userId, account, features);
      /** A user deletion or disconnect that started during the flow wins: undo what it stored. */
      const lost = state.accountId != null && (await accounts.get(userId, account.id)) == null;
      if (lost || !(await store.isAgentTriggerPrincipalActive(userId))) {
        await accounts.remove(userId, account.id);
        throw new Error(
          lost ? 'The account to re-consent is no longer connected' : 'Inactive user',
        );
      }
      return account;
    },

    token(
      userId: string,
      id: string,
      gh: GitHubIntegration,
      mode?: TokenMode,
    ): Promise<IntegrationTokenResult> {
      return token(userId, id, gh, mode);
    },

    /** The token of the account that serves `feature` by default; `not_connected` without one. */
    async tokenFor(
      userId: string,
      feature: IntegrationFeature,
      gh: GitHubIntegration,
      preview = false,
    ): Promise<IntegrationTokenResult> {
      if (!gh.features[feature]) return fail('not_connected');
      const account = await accounts.getDefault(userId, 'github', gh.host, feature);
      if (account == null) return fail('not_connected');
      return token(userId, account.id, gh, preview ? 'preview' : undefined);
    },

    /** A refused access token can still be renewed. Only end a grant that cannot refresh. */
    async reject(
      userId: string,
      id: string,
      gh: GitHubIntegration,
      refusedToken: string,
    ): Promise<void> {
      const held = await accounts.credential(userId, id);
      if (held == null) return;
      // A retention write may race the refusal. Never replace a newer token or a refresh claim.
      for (let attempt = 0; attempt < 3; attempt++) {
        const row = await accounts.readToken(userId, id, new Date(now()));
        if (row == null) return;
        const record = pullRequestGrants.parse(row.token);
        if (pullRequestGrants.isRefused(record) || record.accessToken !== refusedToken) return;
        if (record.refreshToken != null) {
          if (!isLive(record, REFRESH_SKEW_MS)) return;
          const { v: _v, ...grant } = record;
          if ((await write(userId, id, { ...grant, accessExpiresAt: 0 }, gh, row.raw)) != null)
            return;
          continue;
        }
        const ended = await write(userId, id, pullRequestGrants.refusalOf(record), gh, row.raw);
        if (ended == null) continue;
        await mark(userId, held, 'expired', 'unauthorized');
        return;
      }
      throw new Error('The rejected grant could not be updated');
    },

    /** The owner's accounts, after linking an existing pull request grant. */
    async list(userId: string, gh: GitHubIntegration | null): Promise<IntegrationAccountView[]> {
      const all = await accounts.list(userId);
      const held = (await Promise.all(all.map((a) => accounts.credential(userId, a.id)))).filter(
        (h): h is Held => h != null,
      );
      const legacy = gh != null ? await legacyGrant(userId, gh) : undefined;
      let linked: string | undefined;
      let changed = false;
      if (gh != null && legacy != null) {
        const lineage = legacy.record.lineage;
        /** Keyed by token too: a rejected token that is later refreshed gets another try. */
        const tag = createHash('sha256').update(legacy.record.accessToken).digest('base64url');
        // A matching account can disappear on another server while Settings polls.
        const ids = held.map(({ account }) => account.id).join(',');
        const key = `${userId}\0${lineage}\0${tag}\0${ids}`;
        /** An expired token is linked once the pull request flow has refreshed it. */
        const ready = isLive(legacy.record, 0) && !unlinked.has(key);
        if (ready && !held.some((h) => h.credential.lineage === lineage)) {
          const outcome = await link(userId, gh, held, legacy).catch((error: unknown) => {
            if (error instanceof TokenRejectedError) return 'same' as const;
            if (held.some(({ account }) => account.disconnecting || account.disconnectFailed))
              return 'limit' as const;
            throw error;
          });
          if (typeof outcome === 'object') linked = outcome.id;
          changed = outcome === 'changed';
          /** A full account list frees up on disconnect, so only lasting outcomes are cached. */
          if (outcome === 'same') skip(key);
        }
      }
      const credentials = new Map(held.map((h) => [h.account.id, h.credential]));
      const rows = linked != null || changed ? await accounts.list(userId) : all;
      /** A token past its retention is gone even though the account still reads active. */
      const at = new Date(now());
      const gone = new Set<string>();
      const flows = new Map<string, string>();
      await Promise.all(
        held.map(async ({ account, credential }) => {
          if (account.disconnecting || credential.type === PULL_REQUEST_OAUTH_TYPE) return;
          const row = await accounts.readToken(userId, account.id, at);
          if (row == null) {
            gone.add(account.id);
            return;
          }
          const grant = pullRequestGrants.parse(row.token);
          if (!pullRequestGrants.isRefused(grant) && grant.flowId != null)
            flows.set(account.id, grant.flowId);
        }),
      );
      return rows.map((account) => {
        const cred = credentials.get(account.id);
        if (account.id === linked) return { ...viewAccount(account, gh), linked: true };
        if (gone.has(account.id)) {
          return viewAccount(account, gh, { status: 'expired', reason: 'revoked' });
        }
        if (legacy === undefined || cred?.type !== PULL_REQUEST_OAUTH_TYPE) {
          const flowId = flows.get(account.id);
          return { ...viewAccount(account, gh), ...(flowId != null && { flowId }) };
        }
        if (legacy == null)
          return viewAccount(account, gh, { status: 'expired', reason: 'revoked' });
        return cred.lineage === legacy.record.lineage
          ? { ...viewAccount(account, gh), linked: true }
          : viewAccount(account, gh, { status: 'reconnect', reason: 'revoked' });
      });
    },

    async prepareRemoval(
      user: string,
      id: string,
      gh: GitHubIntegration | null,
      until: Date,
    ): Promise<boolean> {
      const held = await accounts.credential(user, id);
      if (held == null) return false;
      let prior;
      try {
        prior = await previous(user, held, gh);
      } catch (error) {
        logger.warn('[Integrations] Previous sign-in not confirmed', getSafeErrorMetadata(error));
        await accounts.prepareRemoval(user, id, until, { ok: false });
        return false;
      }
      return accounts.prepareRemoval(user, id, until, { ok: true, lineage: prior?.record.lineage });
    },

    /** Revokes at GitHub when this client made it, removes token and account, and hands its
     *  defaults to another account. Null for an account the user does not hold. */
    async disconnect(
      userId: string,
      id: string,
      gh: GitHubIntegration | null,
      cleanup?: { hooksRemoved: boolean; erasing: boolean },
    ): Promise<{ revoked: boolean } | null> {
      const held = await accounts.credential(userId, id);
      if (held == null) return null;
      const { account, credential } = held;
      const read = async () => {
        const row = await accounts.readToken(userId, id, new Date(now()));
        try {
          return { row, record: row != null ? pullRequestGrants.parse(row.token) : null };
        } catch {
          throw new UnreadableIntegrationToken();
        }
      };
      // Query failures leave the durable job and its token for recovery. Only a
      // persistently undecodable credential can finish without a successful read.
      const grant = async () => {
        try {
          return await read();
        } catch (error) {
          if (!cleanup || !(error instanceof UnreadableIntegrationToken)) throw error;
          if (!cleanup.erasing && (await accounts.deferUnreadable(userId, id))) throw error;
          logger.warn('[Integrations] Grant unavailable on removal', getSafeErrorMetadata(error));
          return 'unreadable' as const;
        }
      };
      let result = await grant();
      let record = result === 'unreadable' ? null : result.record;
      // A pulls-only account may have no hooks to refresh an idle GitHub App grant.
      if (
        gh?.revoke &&
        record &&
        !pullRequestGrants.isRefused(record) &&
        record.refreshToken &&
        !isLive(record, 0)
      ) {
        await token(userId, id, gh, 'cleanup').catch((error: unknown) =>
          logger.warn(
            '[Integrations] Could not renew before revocation',
            getSafeErrorMetadata(error),
          ),
        );
        result = await grant();
        record = result === 'unreadable' ? null : result.record;
      }
      const row = result === 'unreadable' ? null : result.row;
      /** A shared `pr_oauth` row that now holds another sign-in is not this account's to end. */
      const ours = credential.lineage == null || record?.lineage === credential.lineage;
      // An integration consent can supersede a linked pulls sign-in without
      // replacing its token. Leaving it behind would link the account on the next read.
      let confirmed = result !== 'unreadable';
      let superseded: string | undefined;
      if (credential.type === 'integration_oauth') {
        try {
          const prior =
            cleanup && !cleanup.erasing
              ? await legacyGrant(userId, account)
              : await previous(userId, held, gh);
          if (
            prior &&
            (!cleanup || cleanup.erasing || credential.legacyLineage === prior.record.lineage)
          ) {
            await unlink(prior.scope, prior.record.lineage, prior.raw);
            superseded = prior.record.accessToken;
          }
        } catch (error) {
          confirmed = false;
          logger.warn('[Integrations] Previous sign-in not confirmed', getSafeErrorMetadata(error));
        }
      }
      let revoked = false;
      if (
        gh?.revoke === true &&
        ours &&
        record != null &&
        !pullRequestGrants.isRefused(record) &&
        record.clientId === gh.clientId &&
        configMismatch(account, gh) == null
      ) {
        try {
          // Fail conservatively if the database cannot establish exclusivity.
          // Links created before the generation field still identify this exact
          // sign-in by lineage. A later sign-in in the same slot must be protected.
          const departing =
            credential.type === PULL_REQUEST_OAUTH_TYPE &&
            record.generation &&
            credential.lineage === record.lineage
              ? { scope: credential.scope, generation: record.generation }
              : undefined;
          const shared = await accounts.shared(account, departing).catch((error: unknown) => {
            logger.warn(
              '[Integrations] Grant ownership not confirmed',
              getSafeErrorMetadata(error),
            );
            return 'unknown' as const;
          });
          if (shared === 'unknown') confirmed = false;
          revoked = await revokeGitHubGrant(fetchFn, gh, record.accessToken, shared !== false);
          if (shared !== false && superseded && superseded !== record.accessToken) {
            if (!(await revokeGitHubGrant(fetchFn, gh, superseded, true))) confirmed = false;
          }
        } catch (error) {
          logger.warn('[Integrations] Grant not revoked at GitHub', getSafeErrorMetadata(error));
        }
      }
      if (
        cleanup &&
        !cleanup.erasing &&
        (!confirmed || !cleanup.hooksRemoved || (!revoked && gh?.revoke !== false))
      ) {
        await accounts.notice(
          userId,
          new Date(now() + (gh?.retentionDays ?? DEFAULT_INTEGRATION_RETENTION_DAYS) * 86_400_000),
        );
      }
      if (credential.type === PULL_REQUEST_OAUTH_TYPE && ours && row != null && record != null) {
        await unlink(credential.scope, record.lineage, row.raw);
      }
      reading.delete(`${userId}\0${id}`);
      await accounts.remove(userId, id);
      const rest = await accounts.list(userId, { provider: account.provider, host: account.host });
      for (const feature of integrationFeatures) {
        if (!account.defaults[feature]) continue;
        const next = rest.find((a) => !a.disconnecting && a.features[feature]);
        if (next != null) await accounts.setDefault(userId, next.id, feature);
      }
      return { revoked };
    },

    /** Only an account with the feature on can serve it by default. */
    async setDefault(
      userId: string,
      id: string,
      feature: IntegrationFeature,
    ): Promise<IntegrationDefaultResult> {
      const account = await accounts.get(userId, id);
      if (account?.features[feature] !== true) return { ok: false, error: { code: 'missing' } };
      return accounts.setDefault(userId, id, feature);
    },
  };
}

export type IntegrationService = ReturnType<typeof createIntegrationService>;
