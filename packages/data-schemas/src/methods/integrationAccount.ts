import { randomUUID } from 'node:crypto';
import {
  integrationFeatures,
  integrationTokenTypes,
  normalizeIntegrationHost,
  INTEGRATION_ACCOUNT_ID_MAX_LENGTH,
  INTEGRATION_PROFILE_FIELD_MAX_LENGTH,
} from 'librechat-data-provider';
import type {
  IntegrationProviderAccount,
  IntegrationAccountStatus,
  IntegrationAccountReason,
  IntegrationCredentialRef,
  IntegrationFeatureFlags,
  IntegrationProvider,
  IntegrationAccount,
  IntegrationFeature,
  IntegrationClient,
} from 'librechat-data-provider';
import type { IntegrationAccountRecord } from '~/models/integrationAccount';
import type { IToken } from '~/types';
import {
  createIntegrationAccountModel,
  createIntegrationNoticeModel,
} from '~/models/integrationAccount';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { decryptV2, decryptV3, encryptV2, encryptV3 } from '~/crypto';
import { createChannelIndexGate } from './channelIndexes';
import { createTokenModel } from '~/models/token';

const DUPLICATE_KEY = 11000;
const SLOT_TRIES = 8;
const DEFAULT_TRIES = 3;
const EMPTY_FLAGS: IntegrationFeatureFlags = { pulls: false, events: false, tools: false };
const LIMIT_ERR = { ok: false, error: { code: 'limit' } } as const;
const MISSING_ERR = { ok: false, error: { code: 'missing' } } as const;
const CONFLICT_ERR = { ok: false, error: { code: 'conflict' } } as const;

type Row = IntegrationAccountRecord;

/** The token exists but could not be decoded. A failed query is a separate, retryable error. */
export class UnreadableIntegrationToken extends Error {
  constructor() {
    super('The integration credential could not be decoded');
    this.name = 'UnreadableIntegrationToken';
  }
}

export type IntegrationAccountRef =
  | string
  | { provider: IntegrationProvider; host?: string; accountId: string };
export type IntegrationAccountUpsertResult =
  | { ok: true; value: IntegrationAccount; created: boolean }
  | { ok: false; error: { code: 'limit' | 'conflict' } };
export type IntegrationDefaultResult =
  | { ok: true; value: IntegrationAccount }
  | { ok: false; error: { code: 'missing' } };
export type WriteIntegrationTokenResult =
  | { ok: true; raw: string; expiresAt: Date }
  | { ok: false; error: { code: 'missing' | 'conflict' } };
export interface IntegrationAccountWithCredential {
  account: IntegrationAccount;
  credential: IntegrationCredentialRef;
}
export interface ReadIntegrationToken {
  token: string;
  raw: string;
  expiresAt: Date;
}
export interface IntegrationAccountPatch {
  account?: Partial<Omit<IntegrationProviderAccount, 'id'>>;
  client?: IntegrationClient;
  clientId?: string | null;
  credential?: IntegrationCredentialRef;
  scopes?: readonly string[];
  features?: Partial<IntegrationFeatureFlags>;
  status?: IntegrationAccountStatus;
  reason?: IntegrationAccountReason | null;
  checkedAt?: Date;
}
export interface IntegrationAccountDraft
  extends Omit<IntegrationAccountPatch, 'account' | 'client' | 'clientId'> {
  user: string;
  provider: IntegrationProvider;
  host?: string;
  account: IntegrationProviderAccount;
  client: IntegrationClient;
  clientId?: string;
}
export interface IntegrationAccounts {
  beginRemoval(user: string, id: string): Promise<boolean>;
  claimRemoval(user: string, id: string, until: Date): Promise<'check' | 'ready' | 'busy'>;
  prepareRemoval(
    user: string,
    id: string,
    until: Date,
    result: { ok: true; lineage?: string } | { ok: false },
  ): Promise<boolean>;
  pendingRemovals(limit: number): Promise<IntegrationAccount[]>;
  deferUnreadable(user: string, id: string): Promise<boolean>;
  shared(
    account: IntegrationAccount,
    departing?: { scope: string; generation: string },
  ): Promise<boolean | 'unknown'>;
  linked(user: string, lineage: string): Promise<boolean>;
  notice(user: string, expiresAt: Date): Promise<void>;
  hasNotice(user: string): Promise<boolean>;
  noticeId(user: string): Promise<string | null>;
  clearNotice(user: string, id?: string): Promise<string | null>;
  upsert(
    d: IntegrationAccountDraft,
    o?: { limit?: number; prior?: IntegrationAccountWithCredential | null },
  ): Promise<IntegrationAccountUpsertResult>;
  consent(
    draft: IntegrationAccountDraft,
    prior: IntegrationAccountWithCredential | null,
    grant: { token: string; expiresInSeconds: number; limit: number },
  ): Promise<IntegrationAccountUpsertResult>;
  get(user: string, ref: IntegrationAccountRef): Promise<IntegrationAccount | null>;
  list(
    user: string,
    f?: { provider?: IntegrationProvider; host?: string },
  ): Promise<IntegrationAccount[]>;
  getDefault(
    u: string,
    p: IntegrationProvider,
    h: string | undefined,
    f: IntegrationFeature,
  ): Promise<IntegrationAccount | null>;
  setDefault(u: string, id: string, f: IntegrationFeature): Promise<IntegrationDefaultResult>;
  update(
    u: string,
    id: string,
    patch: IntegrationAccountPatch,
    expected?: IntegrationCredentialRef,
  ): Promise<IntegrationAccount | null>;
  remove(
    user: string,
    id: string,
    legacyLineage?: string,
  ): Promise<IntegrationAccountWithCredential | null>;
  credential(user: string, id: string): Promise<IntegrationAccountWithCredential | null>;
  writeToken(
    u: string,
    id: string,
    text: string,
    ttl: number,
    exp?: string | null,
  ): Promise<WriteIntegrationTokenResult>;
  readToken(user: string, id: string, now?: Date): Promise<ReadIntegrationToken | null>;
  /** With `expectedRaw`, deletes only while the row still holds that ciphertext. */
  deleteToken(user: string, id: string, expectedRaw?: string): Promise<boolean>;
  deleteForUser(user: string, tenantId?: string): Promise<{ deletedCount?: number }>;
}
export interface IntegrationAccountMethods {
  deleteUserIntegrationAccounts(
    user: string,
    tenantId?: string,
  ): Promise<{ deletedCount?: number }>;
}

const isDup = (e: unknown): boolean => (e as { code?: number } | null)?.code === DUPLICATE_KEY;
const assertMutable = (op: string): void => {
  if (getTenantId() === SYSTEM_TENANT_ID) throw new Error(`${op} requires a tenant scope`);
};
const requireUser = (u: string): string => {
  const s = u.trim();
  if (!s) throw new Error('IntegrationAccount user id is required');
  return s;
};
const cleanText = (v: string | undefined, field: string): string | undefined => {
  const s = v?.trim();
  if (!s) return undefined;
  if (s.length > INTEGRATION_PROFILE_FIELD_MAX_LENGTH) throw new Error(`${field} too long`);
  return s;
};
const normScopes = (s?: readonly string[]): string[] =>
  Array.from(new Set((s ?? []).map((x) => x.trim()).filter(Boolean)));
const toFlags = (f?: Partial<IntegrationFeatureFlags>): IntegrationFeatureFlags => ({
  pulls: f?.pulls === true,
  events: f?.events === true,
  tools: f?.tools === true,
});
const iso = (d?: Date) => (d != null ? new Date(d).toISOString() : undefined);
const optional = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null)) as Partial<T>;

function normAccount(a: IntegrationProviderAccount): IntegrationProviderAccount {
  const id = a.id.trim();
  if (!id || id.length > INTEGRATION_ACCOUNT_ID_MAX_LENGTH) throw new Error('Invalid account.id');
  const fields = {
    login: cleanText(a.login, 'account.login'),
    name: cleanText(a.name, 'account.name'),
    avatar: cleanText(a.avatar, 'account.avatar'),
  };
  return { id, ...optional(fields) };
}

function normCred(c: IntegrationCredentialRef): IntegrationCredentialRef {
  if (!(integrationTokenTypes as readonly string[]).includes(c.type))
    throw new Error(`Invalid token type "${c.type}"`);
  const [scope, identifier] = [c.scope.trim(), c.identifier.trim()];
  if (!scope || !identifier) throw new Error('Credential scope and identifier are required');
  const lineage = c.lineage?.trim();
  const legacyLineage = c.legacyLineage?.trim();
  return {
    type: c.type,
    scope,
    identifier,
    ...(lineage ? { lineage } : {}),
    ...(c.generation ? { generation: c.generation } : {}),
    ...(legacyLineage ? { legacyLineage } : {}),
  };
}

function buildUpdateDoc(patch: IntegrationAccountPatch, fullAccount?: IntegrationProviderAccount) {
  const set: Record<string, unknown> = fullAccount ? { account: fullAccount } : {};
  const unset: Record<string, 1> = {};
  const put = (k: string, v: string | undefined) =>
    v === undefined ? (unset[k] = 1) : (set[k] = v);
  if (!fullAccount && patch.account) {
    for (const f of ['login', 'name', 'avatar'] as const) {
      if (patch.account[f] !== undefined) put(`account.${f}`, cleanText(patch.account[f], f));
    }
  }
  if (patch.client !== undefined) set.client = patch.client;
  if (patch.clientId === null || (patch.client === 'token' && patch.clientId === undefined)) {
    unset.clientId = 1;
  } else if (patch.clientId !== undefined) {
    put('clientId', cleanText(patch.clientId, 'clientId'));
  }
  if (patch.credential !== undefined) {
    set.credential = normCred(patch.credential);
    unset.disconnectFailed = 1;
  }
  if (patch.scopes !== undefined) set.scopes = normScopes(patch.scopes);
  if (patch.features !== undefined) {
    for (const f of integrationFeatures) {
      if (patch.features[f] !== undefined) set[`features.${f}`] = patch.features[f] === true;
    }
  }
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.reason === null || (patch.status === 'active' && patch.reason === undefined)) {
    unset.reason = 1;
  } else if (patch.reason !== undefined) {
    set.reason = patch.reason;
  }
  if (patch.checkedAt !== undefined) set.checkedAt = patch.checkedAt;
  const [hasSet, hasUnset] = [Object.keys(set).length > 0, Object.keys(unset).length > 0];
  return hasSet || hasUnset
    ? { ...(hasSet && { $set: set }), ...(hasUnset && { $unset: unset }) }
    : null;
}

function view(r: Row): IntegrationAccount {
  const { id, user, provider, host, client, status } = r;
  return {
    id,
    user,
    provider,
    host,
    client,
    status,
    account: {
      id: r.account.id,
      ...optional({ login: r.account.login, name: r.account.name, avatar: r.account.avatar }),
    },
    scopes: [...(r.scopes ?? [])],
    ...(r.disconnecting && { disconnecting: true }),
    ...(r.disconnectFailed && { disconnectFailed: true }),
    features: toFlags(r.features),
    defaults: toFlags(r.defaults),
    ...optional({
      tenantId: r.tenantId,
      clientId: r.clientId,
      reason: r.reason,
      checkedAt: iso(r.checkedAt),
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
    }),
  };
}

const maybeView = (r: Row | null): IntegrationAccount | null => (r == null ? null : view(r));
const withCred = (r: Row | null): IntegrationAccountWithCredential | null =>
  r == null ? null : { account: view(r), credential: { ...r.credential } };

export function createIntegrationAccounts(
  mongoose: typeof import('mongoose'),
): IntegrationAccounts {
  const Model = createIntegrationAccountModel(mongoose);
  const Notice = createIntegrationNoticeModel(mongoose);
  const TokenModel = createTokenModel(mongoose);
  const indexed = createChannelIndexGate(() => [Model, TokenModel]);
  const mine = () => tenantPartitionFilter('IntegrationAccount');
  const tokenMine = () => tenantPartitionFilter('Token');
  const findOne = (q: Record<string, unknown>) => Model.findOne(q).lean<Row>();
  const updateRow = (q: Record<string, unknown>, doc: Record<string, unknown>) =>
    Model.findOneAndUpdate(q, doc, { returnDocument: 'after', runValidators: true }).lean<Row>();

  async function credential(user: string, id: string) {
    const row = await Model.findOne({ id, user: requireUser(user), ...mine() })
      .select('+credential')
      .lean<Row>();
    return withCred(row);
  }

  async function tokenTarget(user: string, id: string) {
    const owner = requireUser(user);
    if (!mongoose.isObjectIdOrHexString(owner)) {
      throw new Error('Token operations require an ObjectId user id');
    }
    const held = await credential(owner, id);
    if (held == null) return null;
    const userId = new mongoose.Types.ObjectId(owner);
    const { type, scope, identifier } = held.credential;
    return { userId, type, scope, identifier, base: { scope, userId, type, ...tokenMine() } };
  }

  const pending = () => ({
    disconnecting: true,
    $or: [{ claimedUntil: null }, { claimedUntil: { $lte: new Date() } }],
  });
  const accounts: IntegrationAccounts = {
    async beginRemoval(user, id) {
      assertMutable('Disconnecting an integration account');
      const result = await Model.updateOne(
        { user: requireUser(user), id, provider: 'github', ...mine() },
        { $set: { disconnecting: true }, $unset: { disconnectFailed: 1 } },
      );
      return result.matchedCount === 1;
    },
    async claimRemoval(user, id, until) {
      const claimed = await updateRow(
        { user: requireUser(user), id, $and: [mine(), pending()] },
        { $set: { claimedUntil: until } },
      );
      if (!claimed) return 'busy';
      return claimed.removalReady ? 'ready' : 'check';
    },
    async prepareRemoval(user, id, until, result) {
      // Only the current claimant may roll back, and only before any hook is withdrawn.
      const saved = await Model.updateOne(
        {
          user: requireUser(user),
          id,
          claimedUntil: until,
          removalReady: { $ne: true },
          ...mine(),
        },
        result.ok
          ? {
              $set: {
                removalReady: true,
                ...(result.lineage && { 'credential.legacyLineage': result.lineage }),
              },
            }
          : { $set: { disconnectFailed: true }, $unset: { disconnecting: 1, claimedUntil: 1 } },
      );
      return saved.matchedCount === 1;
    },
    async deferUnreadable(user, id) {
      // Give a different worker a chance to read the credential after this lease expires.
      const result = await Model.updateOne(
        {
          user: requireUser(user),
          id,
          disconnecting: true,
          removalReady: true,
          unreadableGrant: { $ne: true },
          ...mine(),
        },
        { $set: { unreadableGrant: true } },
      );
      return result.modifiedCount === 1;
    },
    async pendingRemovals(limit) {
      return runAsSystem(async () =>
        (await Model.find(pending()).sort({ claimedUntil: 1 }).limit(limit).lean<Row[]>()).map(
          view,
        ),
      );
    },
    async linked(user, lineage) {
      return (
        (await Model.exists({
          user: requireUser(user),
          'credential.type': 'pr_oauth',
          'credential.lineage': lineage,
          ...mine(),
        }).read('primary')) != null
      );
    },
    // GitHub grants span tenants. Expose only whether revoking a grant could affect a peer.
    async shared(account, departing) {
      return runAsSystem(async () => {
        const now = new Date();
        const peer = await Model.aggregate([
          {
            $match: {
              id: { $ne: account.id },
              provider: account.provider,
              host: account.host,
              'account.id': account.account.id,
              status: { $ne: 'expired' },
              $or: [{ clientId: account.clientId }, { clientId: null }],
            },
          },
          {
            $lookup: {
              from: 'tokens',
              localField: 'credential.scope',
              foreignField: 'scope',
              as: 'token',
            },
          },
          { $match: { 'token.expiresAt': { $gt: now } } },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ]).read('primary');
        if (peer.length > 0) return true;
        // A sign-in reuses the scope, even when the GitHub identity changes. Only
        // a link to the current generation identifies it without opening a peer's grant.
        const legacy = await TokenModel.aggregate([
          {
            $match: {
              type: 'pr_oauth',
              identifier: `${account.provider}:${account.host}`,
              expiresAt: { $gt: now },
            },
          },
          {
            $project: {
              scope: 1,
              generation: { $concat: ['pr_oauth_generation:', { $toString: '$userId' }] },
            },
          },
          {
            $lookup: {
              from: 'tokens',
              localField: 'generation',
              foreignField: 'scope',
              as: 'current',
            },
          },
          {
            $lookup: {
              from: 'integrationaccounts',
              localField: 'scope',
              foreignField: 'credential.scope',
              as: 'linked',
            },
          },
          {
            $match: {
              ...(departing && {
                $nor: [{ scope: departing.scope, 'current.token': departing.generation }],
              }),
              $expr: {
                $eq: [
                  {
                    $size: {
                      $setIntersection: ['$current.token', '$linked.credential.generation'],
                    },
                  },
                  0,
                ],
              },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ]).read('primary');
        return legacy.length > 0 ? 'unknown' : false;
      });
    },
    async notice(user, expiresAt) {
      await Notice.updateOne(
        { user: requireUser(user), ...mine() },
        { $set: { expiresAt, id: randomUUID() } },
        { upsert: true },
      );
    },
    async noticeId(user) {
      const row = await Notice.findOne(
        { user: requireUser(user), ...mine(), expiresAt: { $gt: new Date() } },
        { id: 1 },
      )
        .read('primary')
        .lean<{ _id: unknown; id?: string }>();
      if (row == null) return null;
      return row.id ?? String(row._id);
    },
    async hasNotice(user) {
      return (await accounts.noticeId(user)) != null;
    },
    async clearNotice(user, id) {
      assertMutable('Clearing an integration notice');
      const base = { user: requireUser(user), ...mine() };
      const filter = id
        ? {
            ...base,
            $or: [
              { id },
              ...(mongoose.Types.ObjectId.isValid(id)
                ? [{ id: { $exists: false }, _id: new mongoose.Types.ObjectId(id) }]
                : []),
            ],
          }
        : base;
      const removed = await Notice.deleteOne(filter);
      if ((removed.deletedCount ?? 0) > 0 || !id) return null;
      return accounts.noticeId(user);
    },
    async consent(draft, prior, { token, expiresInSeconds, limit }) {
      assertMutable('Storing an integration grant');
      const user = requireUser(draft.user);
      const host = normalizeIntegrationHost(draft.provider, draft.host);
      if (host == null || !token || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
        throw new Error('Invalid integration grant');
      }
      await indexed();
      // Stage the grant under a fresh scope. Only the account update makes it readable.
      const userId = new mongoose.Types.ObjectId(user);
      const type = 'integration_oauth';
      const scope = `integration_oauth:${randomUUID()}`;
      const identifier = `${draft.provider}:${host}:${draft.account.id}`;
      const base = { userId, type, ...tokenMine() };
      const sealed = encryptV3(token);
      const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
      await TokenModel.findOneAndUpdate(
        { ...base, scope },
        { $setOnInsert: { userId, type, scope, identifier, token: sealed, expiresAt } },
        { upsert: true, runValidators: true, setDefaultsOnInsert: true },
      );
      const legacyLineage = prior?.credential.lineage ?? prior?.credential.legacyLineage;
      let result: IntegrationAccountUpsertResult;
      try {
        result = await accounts.upsert(
          { ...draft, credential: { type, scope, identifier, legacyLineage } },
          { limit, prior },
        );
      } catch (error) {
        // A lost acknowledgement can hide a committed write. Never discard a live grant.
        const linked = await Model.exists({ user, 'credential.scope': scope, ...mine() }).read(
          'primary',
        );
        if (!linked) await TokenModel.deleteOne({ ...base, scope, token: sealed });
        throw error;
      }
      if (!result.ok) {
        await TokenModel.deleteOne({ ...base, scope, token: sealed });
      } else if (prior?.credential.type === type) {
        await TokenModel.deleteOne({ ...base, scope: prior.credential.scope });
      }
      return result;
    },

    async upsert(draft, options) {
      assertMutable('Upserting an integration account');
      const user = requireUser(draft.user);
      const host = normalizeIntegrationHost(draft.provider, draft.host);
      if (host == null) throw new Error(`Invalid host for provider "${draft.provider}"`);
      const account = normAccount(draft.account);
      const clientId = cleanText(draft.clientId, 'clientId');
      const limit = options?.limit ?? Number.POSITIVE_INFINITY;
      await indexed();

      const scope = { user, provider: draft.provider, host, ...mine() };
      const acctFilter = { ...scope, 'account.id': account.id };
      const updateDoc = buildUpdateDoc(draft, account)!;
      // Re-consent must replace the exact grant it observed, never recreate a removed account.
      if (options?.prior != null) {
        const { account: previous, credential } = options.prior;
        const row = await updateRow(
          {
            ...acctFilter,
            disconnecting: { $ne: true },
            id: previous.id,
            'credential.scope': credential.scope,
          },
          updateDoc,
        );
        return row == null ? CONFLICT_ERR : { ok: true, value: view(row), created: false };
      }
      // Every retry must respect a sign-in that completed during the legacy profile lookup.
      const legacy = draft.credential?.type === 'pr_oauth';
      const refusals: Record<string, unknown>[] = [{ disconnecting: true }];
      if (legacy) refusals.push({ 'credential.type': { $ne: 'pr_oauth' } });
      const update = async (): Promise<IntegrationAccountUpsertResult | null> => {
        if (options?.prior === null) {
          return (await Model.exists(acctFilter)) ? CONFLICT_ERR : null;
        }
        const filter = legacy ? { ...acctFilter, 'credential.type': 'pr_oauth' } : acctFilter;
        const row = await updateRow({ ...filter, disconnecting: { $ne: true } }, updateDoc);
        if (row != null) return { ok: true, value: view(row), created: false };
        // Another sign-in may have added the row since: only one that refuses the update conflicts.
        const refused = await Model.exists({ ...acctFilter, $and: [{ $or: refusals }] });
        return refused ? CONFLICT_ERR : null;
      };
      const existing = await update();
      if (existing != null) return existing;
      if (limit < 1) return LIMIT_ERR;

      for (let i = 0; i < SLOT_TRIES; i++) {
        const held = await Model.find(scope, { slot: 1 }).lean<Array<{ slot?: number }>>();
        const taken = new Set(held.map((r) => r.slot));
        let slot = 0;
        while (taken.has(slot)) slot += 1;
        if (held.length >= limit || slot >= limit) {
          return (await update()) ?? LIMIT_ERR;
        }

        const id = `acct_${randomUUID()}`;
        const credential = draft.credential
          ? normCred(draft.credential)
          : {
              type: 'integration_oauth' as const,
              scope: `integration_oauth:${id}`,
              identifier: `${draft.provider}:${host}:${account.id}`,
            };
        try {
          const doc = await Model.create({
            id,
            user,
            provider: draft.provider,
            host,
            account,
            client: draft.client,
            credential,
            scopes: normScopes(draft.scopes),
            features: toFlags(draft.features),
            defaults: { ...EMPTY_FLAGS },
            status: draft.status ?? 'active',
            slot,
            ...optional({
              clientId,
              reason: draft.reason ?? undefined,
              checkedAt: draft.checkedAt,
            }),
          });
          return { ok: true, value: view(doc.toObject()), created: true };
        } catch (err) {
          if (!isDup(err)) throw err;
          const raced = await update();
          if (raced != null) return raced;
        }
      }
      throw new Error('Creating an integration account kept losing its slot');
    },

    async get(user, ref) {
      const owner = requireUser(user);
      if (typeof ref === 'string')
        return maybeView(await findOne({ id: ref, user: owner, ...mine() }));
      const host = normalizeIntegrationHost(ref.provider, ref.host);
      if (host == null) return null;
      const q = {
        user: owner,
        provider: ref.provider,
        host,
        'account.id': ref.accountId.trim(),
        ...mine(),
      };
      return maybeView(await findOne(q));
    },

    async list(user, filter) {
      const q: Record<string, unknown> = { user: requireUser(user), ...mine() };
      if (filter?.provider !== undefined) q.provider = filter.provider;
      if (filter?.host !== undefined) {
        const host = normalizeIntegrationHost(filter.provider ?? 'github', filter.host);
        if (host == null) return [];
        q.host = host;
      }
      return (await Model.find(q).sort({ updatedAt: -1 }).lean<Row[]>()).map(view);
    },

    async getDefault(user, provider, host, feature) {
      const norm = normalizeIntegrationHost(provider, host);
      if (norm == null) return null;
      const q = {
        user: requireUser(user),
        provider,
        host: norm,
        [`defaults.${feature}`]: true,
        ...mine(),
      };
      return maybeView(await findOne(q));
    },

    async setDefault(user, id, feature) {
      assertMutable('Setting default integration account');
      const owner = requireUser(user);
      await indexed();
      const target = await Model.findOne(
        { id, user: owner, ...mine() },
        { id: 1, provider: 1, host: 1 },
      ).lean<Pick<Row, 'id' | 'provider' | 'host'>>();
      if (target == null) return MISSING_ERR;
      const field = `defaults.${feature}`;
      const scope = { user: owner, provider: target.provider, host: target.host, ...mine() };
      for (let i = 0; i < DEFAULT_TRIES; i++) {
        const previous = await Model.findOneAndUpdate(
          { ...scope, id: { $ne: target.id }, [field]: true },
          { $set: { [field]: false } },
          { projection: { id: 1 }, returnDocument: 'before' },
        ).lean<Pick<Row, 'id'>>();
        // A failed switch must not clear the default. The unique index protects newer choices.
        const restore = async () => {
          if (previous == null) return;
          try {
            await updateRow({ id: previous.id, ...scope }, { $set: { [field]: true } });
          } catch (err) {
            if (!isDup(err)) throw err;
          }
        };
        try {
          const row = await updateRow({ id: target.id, ...scope }, { $set: { [field]: true } });
          if (row != null) return { ok: true, value: view(row) };
        } catch (err) {
          await restore();
          if (!isDup(err) || i === DEFAULT_TRIES - 1) throw err;
          continue;
        }
        await restore();
        return MISSING_ERR;
      }
      return MISSING_ERR;
    },

    async update(user, id, patch, expected) {
      assertMutable('Updating an integration account');
      const q = {
        id,
        user: requireUser(user),
        ...mine(),
        ...(expected && {
          'credential.scope': expected.scope,
          'credential.lineage': expected.lineage ?? null,
        }),
      };
      const doc = buildUpdateDoc(patch);
      return maybeView(doc ? await updateRow(q, doc) : await findOne(q));
    },

    async remove(user, id, legacyLineage) {
      assertMutable('Removing an integration account');
      const owner = requireUser(user);
      const legacy =
        legacyLineage == null
          ? {}
          : { 'credential.type': 'pr_oauth' as const, 'credential.lineage': legacyLineage };
      const removed = await Model.findOneAndDelete({ id, user: owner, ...mine(), ...legacy })
        .select('+credential')
        .lean<Row>();
      // Close the account first so an in-flight writer either precedes this sweep or sees it gone.
      if (
        removed?.credential.type === 'integration_oauth' &&
        mongoose.isObjectIdOrHexString(owner)
      ) {
        await TokenModel.deleteOne({
          userId: new mongoose.Types.ObjectId(owner),
          type: removed.credential.type,
          scope: removed.credential.scope,
          ...tokenMine(),
        });
      }
      return withCred(removed);
    },

    credential,

    async writeToken(user, id, plaintext, expiresInSeconds, expectedRaw) {
      assertMutable('Writing an integration token');
      if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0 || !plaintext) {
        throw new Error('Integration token requires non-empty payload and positive expiry');
      }
      await indexed();
      const t = await tokenTarget(user, id);
      if (t == null) return MISSING_ERR;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000);
      // Shared `pr_oauth` rows stay on v2 until the legacy pull-request reader migrates.
      const sealed = t.type === 'pr_oauth' ? await encryptV2(plaintext) : encryptV3(plaintext);
      const { userId, type, scope, identifier, base } = t;
      const data = { userId, type, scope, identifier, token: sealed, createdAt: now, expiresAt };
      const insertOnly = expectedRaw === null;
      const compare = typeof expectedRaw === 'string';
      let filter: Record<string, unknown> = base;
      if (insertOnly) filter = { ...base, token: sealed };
      else if (compare) filter = { ...base, token: expectedRaw };
      const opts = {
        returnDocument: 'after' as const,
        upsert: !compare,
        runValidators: true,
        setDefaultsOnInsert: !compare,
      };
      try {
        const saved = await TokenModel.findOneAndUpdate(
          filter,
          insertOnly ? { $setOnInsert: data } : { $set: data },
          opts,
        ).lean<IToken>();
        return saved == null ? CONFLICT_ERR : { ok: true, raw: sealed, expiresAt };
      } catch (err) {
        if (isDup(err)) return CONFLICT_ERR;
        throw err;
      }
    },

    async readToken(user, id, now = new Date()) {
      const t = await tokenTarget(user, id);
      if (t == null) return null;
      const row = await TokenModel.findOne(t.base).lean<IToken>();
      if (row?.expiresAt == null) return null;
      const expiresAt = new Date(row.expiresAt);
      if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime())
        return null;
      try {
        const token = row.token.startsWith('v3:')
          ? decryptV3(row.token)
          : await decryptV2(row.token);
        return { token, raw: row.token, expiresAt };
      } catch {
        throw new UnreadableIntegrationToken();
      }
    },

    async deleteToken(user, id, expectedRaw) {
      assertMutable('Deleting an integration token');
      const t = await tokenTarget(user, id);
      if (t == null) return false;
      const filter = expectedRaw == null ? t.base : { ...t.base, token: expectedRaw };
      return ((await TokenModel.deleteMany(filter)).deletedCount ?? 0) > 0;
    },

    async deleteForUser(user, tenantId) {
      // Plain erasure can run outside the target tenant context. Keep any ambient filter too.
      const partition = tenantId ? { $and: [{ tenantId }] } : mine();
      await Notice.deleteMany({ user: requireUser(user), ...partition });
      return Model.deleteMany({ user: requireUser(user), ...partition });
    },
  };
  return accounts;
}

export function createIntegrationAccountMethods(
  mongoose: typeof import('mongoose'),
): IntegrationAccountMethods {
  const accounts = createIntegrationAccounts(mongoose);
  return {
    deleteUserIntegrationAccounts: (user, tenantId) => accounts.deleteForUser(user, tenantId),
  };
}
