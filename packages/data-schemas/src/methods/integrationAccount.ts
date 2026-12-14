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
import { createIntegrationAccountModel } from '~/models/integrationAccount';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { decryptV2, decryptV3, encryptV3 } from '~/crypto';
import { createChannelIndexGate } from './channelIndexes';
import { createTokenModel } from '~/models/token';

const DUPLICATE_KEY = 11000;
const DEFAULT_TRIES = 3;
const EMPTY_FLAGS: IntegrationFeatureFlags = { pulls: false, events: false, tools: false };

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

export type IntegrationAccountRef =
  | string
  | { provider: IntegrationProvider; host?: string; accountId: string };

export type IntegrationAccountUpsertResult =
  | { ok: true; value: IntegrationAccount; created: boolean }
  | { ok: false; error: { code: 'limit' } };

export type IntegrationDefaultResult =
  | { ok: true; value: IntegrationAccount }
  | { ok: false; error: { code: 'missing' } };

export interface IntegrationAccountWithCredential {
  account: IntegrationAccount;
  credential: IntegrationCredentialRef;
}

export interface ReadIntegrationToken {
  token: string;
  raw: string;
  expiresAt: Date;
}

export type WriteIntegrationTokenResult =
  | { ok: true; raw: string; expiresAt: Date }
  | { ok: false; error: { code: 'missing' | 'conflict' } };

export interface IntegrationAccounts {
  upsert(
    draft: IntegrationAccountDraft,
    options?: { limit?: number },
  ): Promise<IntegrationAccountUpsertResult>;
  get(user: string, ref: IntegrationAccountRef): Promise<IntegrationAccount | null>;
  list(
    user: string,
    filter?: { provider?: IntegrationProvider; host?: string },
  ): Promise<IntegrationAccount[]>;
  getDefault(
    user: string,
    provider: IntegrationProvider,
    host: string | undefined,
    feature: IntegrationFeature,
  ): Promise<IntegrationAccount | null>;
  setDefault(
    user: string,
    id: string,
    feature: IntegrationFeature,
  ): Promise<IntegrationDefaultResult>;
  update(
    user: string,
    id: string,
    patch: IntegrationAccountPatch,
  ): Promise<IntegrationAccount | null>;
  remove(user: string, id: string): Promise<IntegrationAccountWithCredential | null>;
  credential(user: string, id: string): Promise<IntegrationAccountWithCredential | null>;
  writeToken(
    user: string,
    id: string,
    plaintext: string,
    expiresInSeconds: number,
    expectedRaw?: string | null,
  ): Promise<WriteIntegrationTokenResult>;
  readToken(user: string, id: string, now?: Date): Promise<ReadIntegrationToken | null>;
  deleteToken(user: string, id: string): Promise<boolean>;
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
  if (s.length > INTEGRATION_PROFILE_FIELD_MAX_LENGTH)
    throw new Error(`${field} exceeds max length`);
  return s;
};
const normScopes = (s?: readonly string[]): string[] =>
  Array.from(new Set((s ?? []).map((x) => x.trim()).filter(Boolean)));
const toFlags = (f?: Partial<IntegrationFeatureFlags>): IntegrationFeatureFlags => ({
  pulls: f?.pulls === true,
  events: f?.events === true,
  tools: f?.tools === true,
});

function normAccount(a: IntegrationProviderAccount): IntegrationProviderAccount {
  const id = a.id.trim();
  if (!id || id.length > INTEGRATION_ACCOUNT_ID_MAX_LENGTH) throw new Error('Invalid account.id');
  const login = cleanText(a.login, 'account.login');
  const name = cleanText(a.name, 'account.name');
  const avatar = cleanText(a.avatar, 'account.avatar');
  return { id, ...(login && { login }), ...(name && { name }), ...(avatar && { avatar }) };
}

function normCred(c: IntegrationCredentialRef): IntegrationCredentialRef {
  if (!(integrationTokenTypes as readonly string[]).includes(c.type)) {
    throw new Error(`Invalid token type "${c.type}"`);
  }
  const scope = c.scope.trim();
  const identifier = c.identifier.trim();
  if (!scope || !identifier) throw new Error('Credential scope and identifier are required');
  return { type: c.type, scope, identifier };
}

function buildUpdateDoc(patch: IntegrationAccountPatch, fullAccount?: IntegrationProviderAccount) {
  const set: Record<string, unknown> = fullAccount ? { account: fullAccount } : {};
  const unset: Record<string, 1> = {};
  if (!fullAccount && patch.account) {
    for (const f of ['login', 'name', 'avatar'] as const) {
      if (patch.account[f] === undefined) continue;
      const v = cleanText(patch.account[f], `account.${f}`);
      if (v === undefined) unset[`account.${f}`] = 1;
      else set[`account.${f}`] = v;
    }
  }
  if (patch.client !== undefined) set.client = patch.client;
  if (patch.clientId === null || (patch.client === 'token' && patch.clientId === undefined)) {
    unset.clientId = 1;
  } else if (patch.clientId !== undefined) {
    const v = cleanText(patch.clientId, 'clientId');
    if (v === undefined) unset.clientId = 1;
    else set.clientId = v;
  }
  if (patch.credential !== undefined) set.credential = normCred(patch.credential);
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
  const hasSet = Object.keys(set).length > 0;
  const hasUnset = Object.keys(unset).length > 0;
  return hasSet || hasUnset
    ? { ...(hasSet && { $set: set }), ...(hasUnset && { $unset: unset }) }
    : null;
}

const iso = (d?: Date) => (d != null ? new Date(d).toISOString() : undefined);

function view(r: IntegrationAccountRecord): IntegrationAccount {
  const checkedAt = iso(r.checkedAt);
  const createdAt = iso(r.createdAt);
  const updatedAt = iso(r.updatedAt);
  return {
    id: r.id,
    user: r.user,
    ...(r.tenantId != null && { tenantId: r.tenantId }),
    provider: r.provider,
    host: r.host,
    account: {
      id: r.account.id,
      ...(r.account.login != null && { login: r.account.login }),
      ...(r.account.name != null && { name: r.account.name }),
      ...(r.account.avatar != null && { avatar: r.account.avatar }),
    },
    client: r.client,
    ...(r.clientId != null && { clientId: r.clientId }),
    scopes: [...(r.scopes ?? [])],
    features: toFlags(r.features),
    defaults: toFlags(r.defaults),
    status: r.status,
    ...(r.reason != null && { reason: r.reason }),
    ...(checkedAt && { checkedAt }),
    ...(createdAt && { createdAt }),
    ...(updatedAt && { updatedAt }),
  };
}

const withCred = (r: IntegrationAccountRecord | null): IntegrationAccountWithCredential | null =>
  r == null ? null : { account: view(r), credential: { ...r.credential } };

export function createIntegrationAccounts(
  mongoose: typeof import('mongoose'),
): IntegrationAccounts {
  const Model = createIntegrationAccountModel(mongoose);
  const TokenModel = createTokenModel(mongoose);
  const indexed = createChannelIndexGate(() => [Model, TokenModel]);
  const mine = () => tenantPartitionFilter('IntegrationAccount');
  const tokenMine = () => tenantPartitionFilter('Token');

  async function credential(user: string, id: string) {
    const row = await Model.findOne({ id, user: requireUser(user), ...mine() })
      .select('+credential')
      .lean<IntegrationAccountRecord>();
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

  const updateRow = (filter: Record<string, unknown>, doc: Record<string, unknown>) =>
    Model.findOneAndUpdate(filter, doc, {
      returnDocument: 'after',
      runValidators: true,
    }).lean<IntegrationAccountRecord>();

  return {
    async upsert(draft, options) {
      assertMutable('Upserting an integration account');
      const user = requireUser(draft.user);
      const host = normalizeIntegrationHost(draft.provider, draft.host);
      if (host == null) throw new Error(`Invalid host for provider "${draft.provider}"`);
      const account = normAccount(draft.account);
      const clientId = cleanText(draft.clientId, 'clientId');
      const limit = options?.limit ?? Number.POSITIVE_INFINITY;
      await indexed();

      const acctFilter = {
        user,
        provider: draft.provider,
        host,
        'account.id': account.id,
        ...mine(),
      };
      const updateDoc = buildUpdateDoc(draft, account)!;
      const existing = await updateRow(acctFilter, updateDoc);
      if (existing != null) return { ok: true, value: view(existing), created: false };
      if (limit < 1) return { ok: false, error: { code: 'limit' } };
      if (Number.isFinite(limit)) {
        const count = await Model.countDocuments({
          user,
          provider: draft.provider,
          host,
          ...mine(),
        });
        if (count >= limit) return { ok: false, error: { code: 'limit' } };
      }

      const id = `acct_${randomUUID()}`;
      const cred = draft.credential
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
          ...(clientId !== undefined && { clientId }),
          credential: cred,
          scopes: normScopes(draft.scopes),
          features: toFlags(draft.features),
          defaults: { ...EMPTY_FLAGS },
          status: draft.status ?? 'active',
          ...(draft.reason != null && { reason: draft.reason }),
          ...(draft.checkedAt != null && { checkedAt: draft.checkedAt }),
        });
        return { ok: true, value: view(doc.toObject()), created: true };
      } catch (err) {
        if (!isDup(err)) throw err;
        const raced = await updateRow(acctFilter, updateDoc);
        if (raced != null) return { ok: true, value: view(raced), created: false };
        throw err;
      }
    },

    async get(user, ref) {
      const owner = requireUser(user);
      if (typeof ref === 'string') {
        const row = await Model.findOne({
          id: ref,
          user: owner,
          ...mine(),
        }).lean<IntegrationAccountRecord>();
        return row == null ? null : view(row);
      }
      const norm = normalizeIntegrationHost(ref.provider, ref.host);
      if (norm == null) return null;
      const row = await Model.findOne({
        user: owner,
        provider: ref.provider,
        host: norm,
        'account.id': ref.accountId.trim(),
        ...mine(),
      }).lean<IntegrationAccountRecord>();
      return row == null ? null : view(row);
    },

    async list(user, filter) {
      const q: Record<string, unknown> = { user: requireUser(user), ...mine() };
      if (filter?.provider !== undefined) {
        q.provider = filter.provider;
        if (filter.host !== undefined) {
          const norm = normalizeIntegrationHost(filter.provider, filter.host);
          if (norm == null) return [];
          q.host = norm;
        }
      } else if (filter?.host !== undefined) {
        q.host = filter.host.trim().toLowerCase();
      }
      return (await Model.find(q).sort({ updatedAt: -1 }).lean<IntegrationAccountRecord[]>()).map(
        view,
      );
    },

    async getDefault(user, provider, host, feature) {
      const norm = normalizeIntegrationHost(provider, host);
      if (norm == null) return null;
      const row = await Model.findOne({
        user: requireUser(user),
        provider,
        host: norm,
        [`defaults.${feature}`]: true,
        ...mine(),
      }).lean<IntegrationAccountRecord>();
      return row == null ? null : view(row);
    },

    async setDefault(user, id, feature) {
      assertMutable('Setting default integration account');
      const owner = requireUser(user);
      await indexed();
      const target = await Model.findOne(
        { id, user: owner, ...mine() },
        { id: 1, provider: 1, host: 1 },
      ).lean<Pick<IntegrationAccountRecord, 'id' | 'provider' | 'host'>>();
      if (target == null) return { ok: false, error: { code: 'missing' } };
      const field = `defaults.${feature}`;
      const scope = { user: owner, provider: target.provider, host: target.host, ...mine() };
      for (let i = 0; i < DEFAULT_TRIES; i++) {
        await Model.updateMany(
          { ...scope, id: { $ne: target.id }, [field]: true },
          { $set: { [field]: false } },
        );
        try {
          const row = await updateRow({ id: target.id, ...scope }, { $set: { [field]: true } });
          return row == null
            ? { ok: false, error: { code: 'missing' } }
            : { ok: true, value: view(row) };
        } catch (err) {
          if (!isDup(err) || i === DEFAULT_TRIES - 1) throw err;
        }
      }
      return { ok: false, error: { code: 'missing' } };
    },

    async update(user, id, patch) {
      assertMutable('Updating an integration account');
      const owner = requireUser(user);
      const doc = buildUpdateDoc(patch);
      const row = doc
        ? await updateRow({ id, user: owner, ...mine() }, doc)
        : await Model.findOne({ id, user: owner, ...mine() }).lean<IntegrationAccountRecord>();
      return row == null ? null : view(row);
    },

    async remove(user, id) {
      assertMutable('Removing an integration account');
      const row = await Model.findOneAndDelete({ id, user: requireUser(user), ...mine() })
        .select('+credential')
        .lean<IntegrationAccountRecord>();
      return withCred(row);
    },

    credential,

    async writeToken(user, id, plaintext, expiresInSeconds, expectedRaw) {
      assertMutable('Writing an integration token');
      if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0 || !plaintext) {
        throw new Error('Integration token requires non-empty payload and positive expiry');
      }
      await indexed();
      const t = await tokenTarget(user, id);
      if (t == null) return { ok: false, error: { code: 'missing' } };
      const now = new Date();
      const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000);
      const sealed = encryptV3(plaintext);
      const data = {
        userId: t.userId,
        type: t.type,
        scope: t.scope,
        identifier: t.identifier,
        token: sealed,
        createdAt: now,
        expiresAt,
      };
      const insertOnly = expectedRaw === null;
      const compare = typeof expectedRaw === 'string';
      let filter: Record<string, unknown> = t.base;
      if (insertOnly) filter = { ...t.base, token: sealed };
      else if (compare) filter = { ...t.base, token: expectedRaw };
      try {
        const saved = await TokenModel.findOneAndUpdate(
          filter,
          insertOnly ? { $setOnInsert: data } : { $set: data },
          {
            returnDocument: 'after',
            upsert: !compare,
            runValidators: true,
            setDefaultsOnInsert: !compare,
          },
        ).lean<IToken>();
        return saved == null
          ? { ok: false, error: { code: 'conflict' } }
          : { ok: true, raw: sealed, expiresAt };
      } catch (err) {
        if (isDup(err)) return { ok: false, error: { code: 'conflict' } };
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
      const token = row.token.startsWith('v3:') ? decryptV3(row.token) : await decryptV2(row.token);
      return { token, raw: row.token, expiresAt };
    },

    async deleteToken(user, id) {
      assertMutable('Deleting an integration token');
      const t = await tokenTarget(user, id);
      if (t == null) return false;
      return ((await TokenModel.deleteMany(t.base)).deletedCount ?? 0) > 0;
    },
  };
}
