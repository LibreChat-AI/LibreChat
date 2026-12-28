import { createHash, randomUUID } from 'node:crypto';
import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  webhookSecretSchema,
  connectionNameSchema,
} from 'librechat-data-provider';
import type { ConnectionStatus, ConnectionHook, Connection } from 'librechat-data-provider';
import type {
  StoredCredentials,
  ConnectionRecord,
  SealedSecret,
  StoredHook,
} from '~/models/connection';
import type { IntegrationAccountRecord } from '~/models/integrationAccount';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createIntegrationAccountModel } from '~/models/integrationAccount';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createAgentEventConnectionModel } from '~/models/connection';
import { createChannelIndexGate } from './channelIndexes';
import { createAclEntryModel } from '~/models/aclEntry';
import { permissionBitSupersets } from './aclEntry';
import { decryptV3, encryptV3 } from '~/crypto';

const DUPLICATE_KEY = 11000;

/**
 * A provider install as the provider reports it, and the user binding it. A webhook source is
 * no install: it is made with `source`. `credentials` are an app-actor install's tokens, saved
 * encrypted in the same write, so such a connection never exists without them.
 */
export type ConnectionBinding = Pick<Connection, 'installation' | 'account' | 'createdBy'> & {
  provider: Exclude<Connection['provider'], 'webhook'>;
  credentials?: HeldCredentials;
  providerState?: { status: ConnectionStatus; at: Date };
};

/** A webhook source to add: its display name, its first secret, and the user adding it. */
export interface SourceDraft {
  name: string;
  /** A `whsec_` secret, generated here or shown by the sender. Stored encrypted, never read back. */
  secret: string;
  createdBy: string;
}

/**
 * Whether a source's secrets changed:
 * - `missing`: the caller's side has no webhook source by that id.
 * - `full`: it already holds two secrets, so one has to be retired before another is added.
 * - `single`: it holds one secret, which cannot be retired: a source with none verifies nothing.
 */
export type Rotated =
  | { ok: true; value: Connection }
  | { ok: false; error: { code: 'missing' | 'full' } };
export type Retired =
  | { ok: true; value: Connection }
  | { ok: false; error: { code: 'missing' | 'single' } };

/** Whether a source was added: `full` when the caller's side already holds as many as it may. */
export type Added = { ok: true; value: Connection } | { ok: false; error: { code: 'full' } };

/** One of the caller's webhook sources and how many secrets it holds: two while rotating. */
export interface Listed {
  connection: Connection;
  held: number;
}

/** A webhook source and the secrets a delivery to it may be signed with, oldest first. */
export interface Held {
  connection: Connection;
  secrets: string[];
}

/**
 * A GitHub account's own token to add as a connection: the account it belongs to as GitHub
 * names it, the token, the secret its webhooks are signed with, and the user adding it.
 */
export interface TokenDraft {
  account: { id: string; name: string };
  /**
   * Stored encrypted, never read back but by the trusted caller that asks GitHub with it. Absent
   * for one backed by an `IntegrationAccount` (`integration`), whose token is read from there.
   */
  token?: string;
  /** The creator's GitHub `IntegrationAccount` whose token the connection asks GitHub with. */
  integration?: string;
  /** The secret every webhook the connection's subscriptions need is signed with. */
  secret: string;
  name?: string;
  createdBy: string;
}

/**
 * A token connection as stored: its own token in the clear, or none when an `IntegrationAccount`
 * (`connection.integration`) holds it. For trusted callers only.
 */
export interface StoredToken extends Omit<HeldToken, 'token'> {
  token?: string;
}

/** A token connection with its token in the clear and its webhooks. For trusted callers only. */
export interface HeldToken {
  connection: Connection;
  token: string;
  /** The secret its webhooks are signed with, which a webhook is made or changed to carry. */
  secret: string;
  hooks: StoredHook[];
  /** The wanted revision when this was read, which a pass marks applied once it is done. */
  revision: number;
  /** When a removal last deleted the webhooks it knew of; see the tombstone in `remove`. */
  removedAt?: Date;
}

/** A token connection being removed. */
export interface Withdrawn {
  connection: Connection;
  /** How many webhooks it may still have at its provider; 0 once a removal deleted them. */
  hooks: number;
}

/** `taken`: the install is already bound somewhere the caller cannot see. */
export type ConnectionBound =
  | { ok: true; value: ConnectionView }
  | { ok: false; error: { code: 'taken' } };

/** An install's state as the provider reports it: held, released, or gone. */
export type InstallState = ConnectionStatus | 'removed';

/**
 * Whether `record` applied a provider's answer:
 * - `missing`: no connection by that id on the caller's side (gone already, or never there).
 * - `newer`: an answer from a lookup sent at the same time or later is recorded; `status` is
 *   what it recorded.
 */
export type Recorded =
  | { ok: true }
  | { ok: false; error: { code: 'missing' } | { code: 'newer'; status: ConnectionStatus } };

/** What names a connection before its tenant is known: its id, or the install it holds. */
export type ConnectionRef = { id: string } | Pick<Connection, 'provider' | 'installation'>;

type CredentialRef =
  | ConnectionRef
  | { binding: Pick<Connection, 'id' | 'provider' | 'installation' | 'tenantId'> };

/** An app-actor install's tokens in the clear, as a provider's client uses them. */
export interface HeldCredentials {
  access: string;
  refresh: string;
  /** When the access token lapses. */
  expiresAt: Date;
  scopes: string[];
  /** The app's own user in the install. */
  user?: string;
}

/** A connection whose access token lapses soon, as the renewing job needs it. */
export interface Lapsing {
  id: string;
  installation: string;
  /** When its access token lapses. */
  expiresAt: Date;
  /** Renewals in a row that failed since its tokens were last saved. */
  failures: number;
  /** When the first renewal in a row whose outcome was lost was sent, if the last one was. */
  lostAt?: Date;
}

/**
 * Why a renewal was not saved: the connection is gone (`missing`), or the refresh token it
 * holds is no longer the one spent (`spent`), because another renewal saved first.
 */
export type Renewed = { ok: true } | { ok: false; error: { code: 'missing' | 'spent' } };

/** Outcome of linking a `github_token` connection to an `IntegrationAccount` in the same tenant. */
export type LinkedIntegration =
  | { ok: true; value: ConnectionView }
  | { ok: false; error: { code: 'missing_connection' | 'missing_account' | 'invalid_provider' } };

/**
 * Every method but `resolve` acts on one side only: the calling tenant's connections, or the
 * ones with no tenant when the caller has none. A caller with no tenant is never shown a
 * tenant's connection, even where other collections would let it through.
 */
export type Connections = {
  /**
   * Binds a provider install to the caller's side. Binding it again from the same side
   * refreshes the account, and the credentials when given, and keeps the connection's id,
   * status and first binder.
   */
  bind: (binding: ConnectionBinding) => Promise<ConnectionBound>;
  /** One of the caller's connections, or `null` when it has none by that id. */
  get: (id: string) => Promise<ConnectionView | null>;
  /** The caller's connections, newest first. */
  list: () => Promise<ConnectionView[]>;
  /**
   * Every tenant's connections never given an owner yet, with who made each: those bound
   * before connections were shared credentials, or by a replica on an earlier release. It
   * reads across tenants, for the migration that adopts them. Adoption is the connection's own
   * mark, not its ACL, so one whose owner is deleted later is not adopted, and shared, again.
   */
  unowned: (
    resourceIds?: string[],
  ) => Promise<
    Array<{ resourceId: string; createdBy: string; tenantId?: string; kind?: Connection['kind'] }>
  >;
  /**
   * Adds a GitHub account's own token to the caller's side as a connection of kind
   * `github_token`. Like a source, it stands in both of an install's places itself and is
   * addressed by its own id; its token and its webhooks' secret are stored encrypted.
   */
  token: (draft: TokenDraft) => Promise<Connection & { reused?: true }>;
  /**
   * The token connection an id names, with its token and webhooks, whichever tenant holds it;
   * `null` when no token connection has that id. For the trusted callers that ask GitHub with it.
   */
  held: (id: string) => Promise<StoredToken | null>;
  /**
   * Saves a token connection's webhooks as a reconcile left them, and marks `revision` applied
   * when it is still the wanted one: `false` when another change was asked for meanwhile, which
   * the next pass then applies.
   */
  settle: (id: string, hooks: StoredHook[], revision: number) => Promise<boolean>;
  /** Asks for a token connection's webhooks to be brought in line again: its wanted revision + 1. */
  bump: (id: string) => Promise<boolean>;
  /**
   * Marks one of the caller's token connections for removal: it takes no deliveries from now on,
   * and the reconcile job deletes its webhooks and then the connection. `null` when it has none.
   */
  withdraw: (id: string) => Promise<Connection | null>;
  /**
   * Withdraws, as `withdraw` does, every token connection a user added, whichever tenant holds it,
   * for an account being deleted. Answers how many; one already withdrawn is left as it is.
   */
  withdrawAdded: (userId: string) => Promise<number>;
  /** Only the departing person's withdrawn token connections, including legacy rows. */
  withdrawnBy: (userId: string) => Promise<Connection[]>;
  /**
   * Withdraws, as `withdraw` does, the caller's token connections a user backed with one of their
   * `IntegrationAccount`s, for that account being disconnected. Includes prior withdrawals for retry.
   */
  withdrawIntegration: (userId: string, integrationId: string) => Promise<string[]>;
  /** Move an unavailable grant behind other work without overwriting concurrent hook changes. */
  deferHooks: (id: string) => Promise<void>;
  /** A disconnect may start while GitHub is listing the target. */
  canChangeHooks: (id: string, creating?: string) => Promise<boolean>;
  /** Checks the owner and disconnect fence on the primary after inserting a connection. */
  acceptsEvents: (userId: string, integrationId: string, accountId: string) => Promise<boolean>;
  /**
   * Every tenant's token connections whose webhooks are behind what is wanted, or which are being
   * removed, the ones reconciled longest ago first, at most `limit`.
   */
  pending: (limit: number, refreshMs?: number, graceMs?: number) => Promise<string[]>;
  /**
   * Marks a withdrawn token connection's webhooks as deleted for now, keeping it as a tombstone:
   * it is taken again only after `graceMs` (see `pending`), for a sweep by address.
   */
  tombstone: (id: string) => Promise<void>;
  /** Every tenant's token connections being removed, whatever is left to clean up, at most `limit`. */
  withdrawn: (limit: number) => Promise<Withdrawn[]>;
  /** The webhooks of the caller's token connections among `ids`, by connection id. */
  hooks: (ids: string[]) => Promise<Map<string, ConnectionHook[]>>;
  /**
   * Claims a connection's adoption: true for the one caller that marks it, false when it was
   * marked already. Only the claimant writes its first grants, so a slower replica can never
   * write them over a share narrowed since.
   */
  claim: (resourceId: string) => Promise<boolean>;
  /** Completes a claim once its grants are written: the connection is adopted for good. */
  adopted: (resourceId: string) => Promise<void>;
  /** Takes back a claim whose grants could not be written, so it is adopted again later. */
  release: (resourceId: string) => Promise<void>;
  /** The user each connection's current owner ACL entry names, by resource id, where one does. */
  owners: (resourceIds: string[]) => Promise<Map<string, string>>;
  /**
   * The connection a ref names, whichever tenant holds it, or `null` when none does. This
   * is how a delivery's tenant is found, so it is for trusted callers only: an id taken from
   * an ingress URL, or an install taken from a delivery whose signature was verified.
   */
  resolve: (ref: ConnectionRef) => Promise<Connection | null>;
  /** Records an operator holding or restoring an install. `null` when there is none by that id. */
  mark: (id: string, status: ConnectionStatus) => Promise<ConnectionView | null>;
  /** Unbinds an install. Its record is deleted; `false` when there was none by that id. */
  remove: (id: string) => Promise<boolean>;
  /**
   * Records an install's state as the provider reported it to a lookup sent at `at`, marking or
   * removing the connection. It applies only when no answer from a lookup sent at `at` or later
   * is recorded yet, so answers that arrive out of order cannot undo a newer one; a refusal
   * says what is recorded, so the caller can tell the same answer again from a conflict.
   */
  record: (id: string, state: InstallState, at: Date) => Promise<Recorded>;
  /**
   * Adds a webhook source to the caller's side, holding one secret. The connection that comes
   * back, like every connection read anywhere, carries no secret: the caller already has the
   * one it passed in, and that is the only time it is in hand.
   */
  source: (draft: SourceDraft) => Promise<Connection>;
  /**
   * Adds a webhook source like `source`, while the caller's side holds fewer than `limit`.
   * Each source holds one of its tenant's numbered places and a unique index refuses a second
   * taker, so adds made at the same time on any servers cannot exceed the limit.
   */
  add: (draft: SourceDraft, limit: number) => Promise<Added>;
  /**
   * The caller's webhook sources, newest first, each with how many secrets it holds. The
   * secrets themselves are counted where they are stored and never loaded.
   */
  sources: () => Promise<Listed[]>;
  /**
   * Gives one of the caller's sources a second secret, so the sender can change over with no
   * gap: deliveries signed with either pass until the older one is retired.
   */
  rotate: (id: string, secret: string) => Promise<Rotated>;
  /** Drops the older of a source's two secrets, which ends a rotation. */
  retire: (id: string) => Promise<Retired>;
  /**
   * The source an ingress URL names and its secrets in the clear, whichever tenant holds it,
   * or `null` when no webhook source has that id. For the one caller that verifies a delivery
   * before anything else is known about it; the secrets must go no further than that check.
   */
  secrets: (id: string) => Promise<Held | null>;
  /**
   * Stores an install's tokens on one of the caller's connections, replacing any it held.
   * `false` when the caller has no connection by that id.
   */
  grant: (id: string, credentials: HeldCredentials) => Promise<boolean>;
  /**
   * The tokens the connection a ref names holds, in the clear, whichever tenant holds it, or
   * `null` when it holds none. For trusted callers only, as `resolve` is: a provider's client
   * acting for an install a verified delivery named, or the job that renews tokens.
   * Pass a binding to match its id, provider, installation and tenant in the same read.
   */
  credentials: (ref: CredentialRef) => Promise<HeldCredentials | null>;
  /**
   * Replaces a connection's tokens with `next`, only while the refresh token it holds is still
   * `spent`, whichever tenant holds it. A refresh token works once, so of two renewals that
   * spent the same one, only the first is saved.
   */
  renew: (id: string, spent: string, next: HeldCredentials) => Promise<Renewed>;
  /**
   * The connections of `provider` to renew now, at most `limit`, whichever tenant holds them.
   * First those recovering a renewal whose answer was lost and due again at `now` (the system
   * clock when omitted), the longest recovering first, since each has a deadline; then those
   * whose access token lapses before `before`, soonest first. One whose last renewal failed is
   * left out until the time it was deferred to has come.
   */
  lapsing: (
    provider: Connection['provider'],
    before: Date,
    limit: number,
    now?: Date,
  ) => Promise<Lapsing[]>;
  /**
   * Puts off renewing a connection's tokens until `until`, after a renewal that failed, so it
   * does not take a place in every pass. A refusal (no `lost`) counts as a failure and ends any
   * run of lost outcomes. A renewal whose outcome was lost, as when the request may have
   * reached the provider and its answer did not come back, passes when it was sent as `lost`:
   * the earliest of a run is kept and the failure count is left alone. Saving new tokens ends
   * all of it. `false` when the connection is gone or holds no tokens. Whichever tenant holds
   * it.
   */
  defer: (id: string, until: Date, lost?: Date) => Promise<boolean>;
  /**
   * The soonest time a connection of `provider` that is recovering a renewal whose answer was
   * lost is to be tried again, whichever tenant holds it; `null` when none is. Stored, so a
   * process that restarts, or a replica that comes to lead, keeps the deadline.
   */
  recovering: (provider: Connection['provider']) => Promise<Date | null>;
  /** Links a `github_token` connection to a GitHub `IntegrationAccount` in the same tenant. */
  linkIntegration: (
    id: string,
    integrationId: string,
    expectedUser?: string,
  ) => Promise<LinkedIntegration>;
};

const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Tokens as stored: both encrypted, with the digest a renewal is checked against. */
function sealed(credentials: HeldCredentials): StoredCredentials {
  return {
    access: encryptV3(credentials.access),
    refresh: encryptV3(credentials.refresh),
    spent: digest(credentials.refresh),
    expiresAt: credentials.expiresAt,
    scopes: [...credentials.scopes],
    ...(credentials.user != null && { user: credentials.user }),
  };
}

function opened(stored: StoredCredentials): HeldCredentials {
  return {
    access: decryptV3(stored.access),
    refresh: decryptV3(stored.refresh),
    expiresAt: stored.expiresAt,
    scopes: [...(stored.scopes ?? [])],
    ...(stored.user != null && { user: stored.user }),
  };
}

/** A connection may report the operator hold separately when the provider is paused. */
export type ConnectionView = Connection & { operatorSuspended?: boolean };

function view(row: ConnectionRecord): ConnectionView {
  return {
    id: row.id,
    ...(row.tenantId != null && { tenantId: row.tenantId }),
    provider: row.provider,
    installation: row.installation,
    account: { id: row.account.id, name: row.account.name },
    ...(row.name != null && { name: row.name }),
    status: row.operatorSuspended || row.providerStatus === 'suspended' ? 'suspended' : row.status,
    ...(row.providerStatus === 'suspended' && {
      operatorSuspended: row.operatorSuspended === true,
    }),
    createdBy: row.createdBy,
    resourceId: String((row as ConnectionRecord & { _id: unknown })._id),
    ...(row.kind != null && { kind: row.kind }),
    ...(row.removing === true && { removing: true }),
    ...(row.integration != null && { integration: row.integration }),
  };
}

/** A stored webhook as a list shows it: never its id at GitHub, and never a secret. */
const shown = (hook: StoredHook): ConnectionHook => ({
  target: hook.target,
  events: [...(hook.events ?? [])],
  status: hook.status,
  ...(hook.error != null && { error: hook.error }),
  ...(hook.need != null && { need: hook.need }),
});

const found = (row: ConnectionRecord | null): ConnectionView | null =>
  row == null ? null : view(row);

/** How long a replica's claim on adopting a connection holds before another may take it. */
const ADOPTION_LEASE_MS = 5 * 60 * 1000;

export function createConnections(mongoose: typeof import('mongoose')): Connections {
  const Model = createAgentEventConnectionModel(mongoose);
  const AccountModel = createIntegrationAccountModel(mongoose);
  // The install index decides who holds an install, with automatic indexing on or off.
  const indexed = createChannelIndexGate(() => [Model]);
  /** The caller's side, spelled out: the tenant plugin alone lets a caller with no tenant see all. */
  const mine = () => tenantPartitionFilter('Connection');
  const accountMine = () => tenantPartitionFilter('IntegrationAccount');

  async function bind(binding: ConnectionBinding): Promise<ConnectionBound> {
    if (getTenantId() === SYSTEM_TENANT_ID) {
      throw new Error('Binding a connection requires a tenant scope');
    }
    if ((binding.provider as Connection['provider']) === 'webhook') {
      throw new Error('A webhook source is added with source, not bound as an install');
    }
    const install = { provider: binding.provider, installation: binding.installation };
    const account = { id: binding.account.id, name: binding.account.name };
    const held = binding.credentials == null ? {} : { credentials: sealed(binding.credentials) };
    await indexed();
    try {
      const doc = await Model.create({
        ...install,
        ...held,
        account,
        id: `conn_${randomUUID()}`,
        status: binding.providerState?.status ?? 'active',
        ...(binding.providerState != null && {
          providerStatus: binding.providerState.status,
          stateAt: binding.providerState.at,
        }),
        createdBy: binding.createdBy,
      });
      return { ok: true, value: view(doc.toObject()) };
    } catch (error) {
      if ((error as { code?: number }).code !== DUPLICATE_KEY) throw error;
    }
    // The install index refused the insert, so the install is already held. Only a row on
    // the caller's own side is refreshed; one held elsewhere is not seen.
    const row = await Model.findOneAndUpdate(
      { ...install, ...mine() },
      { $set: { account, ...held } },
      { returnDocument: 'after', runValidators: true },
    ).lean<ConnectionRecord>();
    if (row == null) {
      return { ok: false, error: { code: 'taken' } };
    }
    if (binding.providerState != null) {
      const { status, at } = binding.providerState;
      await record(row.id, status, at);
      const current = await get(row.id);
      if (current == null) {
        return { ok: false, error: { code: 'taken' } };
      }
      return { ok: true, value: current };
    }
    return { ok: true, value: view(row) };
  }

  async function get(id: string): Promise<ConnectionView | null> {
    return found(await Model.findOne({ id, ...mine() }).lean<ConnectionRecord>());
  }

  async function list(): Promise<ConnectionView[]> {
    const rows = await Model.find(mine()).sort({ createdAt: -1 }).lean<ConnectionRecord[]>();
    return rows.map(view);
  }

  async function unowned(
    resourceIds?: string[],
  ): Promise<Array<{ resourceId: string; createdBy: string; tenantId?: string }>> {
    if (resourceIds?.length === 0) return [];
    return runAsSystem(async () => {
      const filter = {
        ...unclaimed(),
        ...(resourceIds && { _id: { $in: resourceIds } }),
      };
      const rows = await Model.find(filter, { _id: 1, createdBy: 1, tenantId: 1, kind: 1 }).lean<
        Array<{
          _id: unknown;
          createdBy: string;
          tenantId?: string | null;
          kind?: Connection['kind'];
        }>
      >();
      return rows.map((row) => ({
        resourceId: String(row._id),
        createdBy: row.createdBy,
        ...(row.tenantId != null && { tenantId: row.tenantId }),
        ...(row.kind != null && { kind: row.kind }),
      }));
    });
  }

  /**
   * Not adopted, and not being adopted: never claimed, or claimed longer ago than the lease, as
   * a replica that stopped between its claim and its grants leaves it.
   */
  const unclaimed = () => ({
    adoptedAt: { $exists: false },
    $or: [
      { adoptingAt: { $exists: false } },
      { adoptingAt: { $lt: new Date(Date.now() - ADOPTION_LEASE_MS) } },
    ],
  });

  async function claim(resourceId: string): Promise<boolean> {
    const claimed = await runAsSystem(async () =>
      Model.findOneAndUpdate(
        { _id: resourceId, ...unclaimed() },
        { $set: { adoptingAt: new Date() } },
        { projection: { _id: 1 } },
      ).lean(),
    );
    return claimed != null;
  }

  async function adopted(resourceId: string): Promise<void> {
    await runAsSystem(async () =>
      Model.updateOne(
        { _id: resourceId },
        { $set: { adoptedAt: new Date() }, $unset: { adoptingAt: 1 } },
      ),
    );
  }

  async function release(resourceId: string): Promise<void> {
    await runAsSystem(async () =>
      Model.updateOne(
        { _id: resourceId, adoptedAt: { $exists: false } },
        { $unset: { adoptingAt: 1 } },
      ),
    );
  }

  async function owners(resourceIds: string[]): Promise<Map<string, string>> {
    if (resourceIds.length === 0) return new Map();
    const entries = await createAclEntryModel(mongoose)
      .find(
        {
          resourceType: ResourceType.EVENT_CONNECTION,
          resourceId: { $in: resourceIds },
          principalType: PrincipalType.USER,
          permBits: { $in: permissionBitSupersets(PermissionBits.SHARE) },
        },
        { resourceId: 1, principalId: 1 },
      )
      .sort({ grantedAt: 1 })
      .lean<Array<{ resourceId: unknown; principalId: unknown }>>();
    const found = new Map<string, string>();
    for (const entry of entries) {
      const id = String(entry.resourceId);
      if (!found.has(id)) found.set(id, String(entry.principalId));
    }
    return found;
  }

  async function resolve(ref: ConnectionRef): Promise<Connection | null> {
    const filter =
      'id' in ref ? { id: ref.id } : { provider: ref.provider, installation: ref.installation };
    return runAsSystem(async () => found(await Model.findOne(filter).lean<ConnectionRecord>()));
  }

  async function mark(id: string, status: ConnectionStatus): Promise<ConnectionView | null> {
    const filter = { id, ...mine() };
    if (status !== 'active') {
      return found(
        await Model.findOneAndUpdate(
          filter,
          { $set: { status, operatorSuspended: status === 'suspended' } },
          { returnDocument: 'after', runValidators: true },
        ).lean<ConnectionRecord>(),
      );
    }
    // Match the provider state in the write, so a concurrent provider pause cannot be lost.
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const providerStatus of ['suspended', 'active'] as const) {
        const row = await Model.findOneAndUpdate(
          {
            ...filter,
            providerStatus: providerStatus === 'active' ? { $ne: 'suspended' } : 'suspended',
          },
          { $set: { status: providerStatus, operatorSuspended: false } },
          { returnDocument: 'after', runValidators: true },
        ).lean<ConnectionRecord>();
        if (row != null) return view(row);
      }
    }
    if (await Model.exists(filter)) {
      throw new Error('Connection provider state changed concurrently');
    }
    return null;
  }

  async function remove(id: string): Promise<boolean> {
    const { deletedCount } = await Model.deleteOne({ id, ...mine() });
    return deletedCount === 1;
  }

  async function record(id: string, state: InstallState, at: Date): Promise<Recorded> {
    // The caller's connection, while no answer from a lookup sent at `at` or later is recorded.
    const older = {
      $and: [{ id }, mine(), { $or: [{ stateAt: { $exists: false } }, { stateAt: { $lt: at } }] }],
    };
    // Older rows did not distinguish provider and operator suspensions. Preserve any
    // ambiguous hold until an operator explicitly resumes it.
    const hold = {
      $or: [
        { operatorSuspended: true },
        {
          operatorSuspended: { $exists: false },
          providerStatus: { $exists: false },
          status: 'suspended' as const,
        },
      ],
    };
    const provider = { providerStatus: state, stateAt: at };
    const applied =
      state === 'removed'
        ? (await Model.deleteOne(older)).deletedCount === 1
        : (
            await Model.updateOne(
              { $and: [older, { $nor: [hold] }] },
              { $set: { ...provider, status: state } },
              { runValidators: true },
            )
          ).matchedCount === 1 ||
          (
            await Model.updateOne(
              { $and: [older, hold] },
              { $set: { ...provider, status: 'suspended', operatorSuspended: true } },
              { runValidators: true },
            )
          ).matchedCount === 1;
    if (applied) {
      return { ok: true };
    }
    // Refused: read what is recorded, which only a refusal needs.
    const row = await Model.findOne(
      { id, ...mine() },
      { status: 1, providerStatus: 1 },
    ).lean<ConnectionRecord>();
    return row == null
      ? { ok: false, error: { code: 'missing' } }
      : { ok: false, error: { code: 'newer', status: row.providerStatus ?? row.status } };
  }

  /** A secret as stored. One that is not a `whsec_` secret is the caller's error. */
  function seal(secret: string): SealedSecret {
    if (!webhookSecretSchema.safeParse(secret).success) {
      throw new Error('A webhook secret is whsec_ followed by 24 to 64 bytes in base64');
    }
    return { value: encryptV3(secret), createdAt: new Date() };
  }

  /** One of the caller's webhook sources. */
  const sourced = (id: string) => ({ id, provider: 'webhook' as const, ...mine() });

  /** The most tries an add makes when other adds keep taking the place it picked. */
  const TRIES = 8;

  async function add(draft: SourceDraft, limit: number): Promise<Added> {
    if (getTenantId() === SYSTEM_TENANT_ID) {
      throw new Error('Adding a webhook source requires a tenant scope');
    }
    const name = connectionNameSchema.parse(draft.name);
    const sealed = seal(draft.secret);
    const full: Added = { ok: false, error: { code: 'full' } };
    await indexed();
    // Each try takes the lowest free place; the unique place index refuses a second taker,
    // so two adds on any servers cannot both take the last one. A lost place is read again.
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const held = await Model.find({ provider: 'webhook', ...mine() }, { slot: 1 }).lean<
        Array<Pick<ConnectionRecord, 'slot'>>
      >();
      if (held.length >= limit) {
        return full;
      }
      const taken = new Set(held.map((row) => row.slot));
      let slot = 0;
      while (taken.has(slot)) slot += 1;
      if (slot >= limit) {
        return full;
      }
      const id = `conn_${randomUUID()}`;
      try {
        // A source is no install of anything, so it stands in both of an install's places
        // itself: its own id keeps the install index unique, and its name is what a picker
        // shows.
        const doc = await Model.create({
          id,
          provider: 'webhook',
          installation: id,
          account: { id, name },
          name,
          status: 'active',
          createdBy: draft.createdBy,
          secrets: [sealed],
          slot,
        });
        return { ok: true, value: view(doc.toObject()) };
      } catch (error) {
        if ((error as { code?: number }).code !== DUPLICATE_KEY) throw error;
      }
    }
    throw new Error('Adding a webhook source kept losing its place to other adds');
  }

  async function source(draft: SourceDraft): Promise<Connection> {
    const added = await add(draft, Number.POSITIVE_INFINITY);
    if (!added.ok) {
      throw new Error('A webhook source was refused with no limit set');
    }
    return added.value;
  }

  async function sources(): Promise<Listed[]> {
    const rows = await Model.aggregate<ConnectionRecord & { held: number }>([
      { $match: { provider: 'webhook', ...mine() } },
      { $sort: { createdAt: -1 } },
      { $addFields: { held: { $size: { $ifNull: ['$secrets', []] } } } },
      { $project: { secrets: 0 } },
    ]);
    return rows.map((row) => ({ connection: view(row), held: row.held }));
  }

  /** Whether the caller's side has that source: asked only when a change did not apply. */
  const exists = async (id: string): Promise<boolean> => (await Model.exists(sourced(id))) != null;

  async function rotate(id: string, secret: string): Promise<Rotated> {
    const sealed = seal(secret);
    // Applies only while a second place is free, so two rotations at once cannot make three.
    const row = await Model.findOneAndUpdate(
      { ...sourced(id), 'secrets.1': { $exists: false } },
      { $push: { secrets: sealed } },
      { returnDocument: 'after' },
    ).lean<ConnectionRecord>();
    if (row != null) {
      return { ok: true, value: view(row) };
    }
    return { ok: false, error: { code: (await exists(id)) ? 'full' : 'missing' } };
  }

  async function retire(id: string): Promise<Retired> {
    // Applies only while there are two, so the last secret is never the one removed.
    const row = await Model.findOneAndUpdate(
      { ...sourced(id), 'secrets.1': { $exists: true } },
      { $pop: { secrets: -1 } },
      { returnDocument: 'after' },
    ).lean<ConnectionRecord>();
    if (row != null) {
      return { ok: true, value: view(row) };
    }
    return { ok: false, error: { code: (await exists(id)) ? 'single' : 'missing' } };
  }

  async function secrets(id: string): Promise<Held | null> {
    // A webhook source, or a token connection, whose webhooks are signed with its own secret.
    const row = await runAsSystem(async () =>
      Model.findOne({ id, $or: [{ provider: 'webhook' }, { kind: 'github_token' }] })
        .select('+secrets')
        .lean<ConnectionRecord>(),
    );
    if (row == null) {
      return null;
    }
    return {
      connection: view(row),
      secrets: (row.secrets ?? []).map((sealed) => decryptV3(sealed.value)),
    };
  }

  async function token(draft: TokenDraft): Promise<Connection & { reused?: true }> {
    if (getTenantId() === SYSTEM_TENANT_ID) {
      throw new Error('Adding a token connection requires a tenant scope');
    }
    const name = draft.name == null ? undefined : connectionNameSchema.parse(draft.name);
    const own = draft.token != null && draft.token.length > 0;
    if (draft.secret.length < 16 || own === (draft.integration != null)) {
      throw new Error(
        'A token connection needs either its token or an integration account, and a secret of ' +
          'at least 16 characters',
      );
    }
    await indexed();
    // Legacy links without a removal flag predate the partial unique index. Reuse
    // them as well, leaving their webhook secrets and any pasted token intact.
    const linked =
      draft.integration == null
        ? null
        : {
            kind: 'github_token' as const,
            integration: draft.integration,
            createdBy: draft.createdBy,
            'account.id': draft.account.id,
            removing: { $ne: true },
            ...mine(),
          };
    if (linked != null) {
      const existing = await Model.findOne(linked).read('primary').lean<ConnectionRecord>();
      if (existing != null) return { ...view(existing), reused: true };
    }
    const id = `conn_${randomUUID()}`;
    const data = {
      id,
      provider: 'github',
      kind: 'github_token',
      installation: id,
      account: { id: draft.account.id, name: draft.account.name },
      ...(name != null && { name }),
      status: 'active',
      createdBy: draft.createdBy,
      // GitHub signs with any secret string, not a `whsec_` one; it is sealed all the same.
      secrets: [{ value: encryptV3(draft.secret), createdAt: new Date() }],
      ...(draft.token != null && own ? { token: encryptV3(draft.token) } : {}),
      ...(draft.integration != null && { integration: draft.integration, removing: false }),
    } satisfies Partial<ConnectionRecord>;
    try {
      const doc = await Model.create(data);
      return view(doc.toObject());
    } catch (error) {
      if (linked == null || (error as { code?: number }).code !== DUPLICATE_KEY) throw error;
      const existing = await Model.findOne(linked).read('primary').lean<ConnectionRecord>();
      if (existing == null) throw error;
      return { ...view(existing), reused: true };
    }
  }

  async function held(id: string): Promise<StoredToken | null> {
    const row = await runAsSystem(async () =>
      Model.findOne({ id, kind: 'github_token' })
        .select('+token +secrets')
        .read('primary')
        .lean<ConnectionRecord>(),
    );
    const latest = row?.secrets?.[row.secrets.length - 1];
    if (row == null || (row.token == null && row.integration == null) || latest == null) {
      return null;
    }
    return {
      connection: view(row),
      ...(row.token != null && { token: decryptV3(row.token) }),
      secret: decryptV3(latest.value),
      hooks: row.hooks ?? [],
      revision: row.desired ?? 0,
      ...(row.removedAt != null && { removedAt: row.removedAt }),
    };
  }

  async function settle(id: string, hooks: StoredHook[], revision: number): Promise<boolean> {
    return runAsSystem(async () => {
      // The webhooks as GitHub now holds them are kept whatever happened meanwhile; only the
      // revision they were brought in line with advances by compare-and-set.
      await Model.updateOne(
        { id, kind: 'github_token' },
        { $set: { hooks, hooksAt: new Date() } },
        { runValidators: true },
      );
      const { modifiedCount } = await Model.updateOne(
        { id, kind: 'github_token', desired: revision },
        { $set: { applied: revision } },
      );
      return modifiedCount === 1;
    });
  }

  async function bump(id: string): Promise<boolean> {
    const { matchedCount } = await runAsSystem(async () =>
      Model.updateOne({ id, kind: 'github_token' }, { $inc: { desired: 1 } }),
    );
    return matchedCount === 1;
  }

  // Suspended in the same write: a delivery queued or a run paused before it cannot start
  // through it, whatever is left to clean up at GitHub.
  const WITHDRAWN = {
    $set: { removing: true, status: 'suspended' },
    $inc: { desired: 1 },
  } as const;

  async function withdraw(id: string): Promise<Connection | null> {
    const row = await Model.findOneAndUpdate({ id, kind: 'github_token', ...mine() }, WITHDRAWN, {
      returnDocument: 'after',
    }).lean<ConnectionRecord>();
    return found(row);
  }

  async function withdrawAdded(userId: string): Promise<number> {
    const { modifiedCount } = await runAsSystem(async () =>
      Model.updateMany(
        { kind: 'github_token', createdBy: userId, removing: { $ne: true } },
        WITHDRAWN,
      ),
    );
    return modifiedCount;
  }

  async function withdrawIntegration(userId: string, integrationId: string): Promise<string[]> {
    await AccountModel.updateOne(
      { id: integrationId, user: userId, provider: 'github', ...accountMine() },
      { $set: { disconnecting: true } },
    );
    const filter = {
      kind: 'github_token' as const,
      integration: integrationId,
      createdBy: userId,
      ...mine(),
    };
    await Model.updateMany({ ...filter, removing: { $ne: true } }, WITHDRAWN);
    const rows = await Model.find({ ...filter, removing: true }, { id: 1 }).lean<
      Pick<ConnectionRecord, 'id'>[]
    >();
    return rows.map(({ id }) => id);
  }

  async function tombstone(id: string): Promise<void> {
    await runAsSystem(async () =>
      Model.updateOne(
        { id, kind: 'github_token', removing: true },
        { $set: { removedAt: new Date(), hooksAt: new Date() } },
      ),
    );
  }

  // The account worker owns every target until it records the final cleanup outcome.
  // A normal pass must not discard the only copy of those targets while a lease expires.
  async function independent() {
    const ids = await AccountModel.distinct('id', { disconnecting: true }).read('primary');
    return ids.length ? { integration: { $nin: ids } } : {};
  }

  async function pending(limit: number, refreshMs?: number, graceMs = 0): Promise<string[]> {
    if (limit < 1) return [];
    const stale = refreshMs == null ? [] : [{ hooksAt: { $lt: new Date(Date.now() - refreshMs) } }];
    const rows = await runAsSystem(async () =>
      Model.find(
        {
          kind: 'github_token',
          ...(await independent()),
          // A suspended one waits until it is resumed, unless it is being removed.
          $or: [
            // A tombstone waits out its grace before it is swept again.
            {
              removing: true,
              $or: [
                { removedAt: { $exists: false } },
                { removedAt: { $lt: new Date(Date.now() - graceMs) } },
              ],
            },
            {
              status: 'active',
              $or: [
                { $expr: { $gt: [{ $ifNull: ['$desired', 0] }, { $ifNull: ['$applied', 0] }] } },
                ...stale,
              ],
            },
          ],
        },
        { id: 1 },
      )
        .sort({ hooksAt: 1 })
        .limit(limit)
        .lean<Array<{ id: string }>>(),
    );
    return rows.map((row) => row.id);
  }

  async function withdrawn(limit: number): Promise<Withdrawn[]> {
    if (limit < 1) return [];
    const rows = await runAsSystem(async () =>
      Model.find({ kind: 'github_token', removing: true, ...(await independent()) })
        .sort({ hooksAt: 1 })
        .limit(limit)
        .lean<ConnectionRecord[]>(),
    );
    return rows.map((row) => ({
      connection: view(row),
      hooks: row.removedAt == null ? (row.hooks?.length ?? 0) : 0,
    }));
  }

  async function hooks(ids: string[]): Promise<Map<string, ConnectionHook[]>> {
    const held = new Map<string, ConnectionHook[]>();
    if (ids.length === 0) return held;
    const rows = await Model.find(
      { id: { $in: ids }, kind: 'github_token', ...mine() },
      { id: 1, hooks: 1 },
    ).lean<Array<Pick<ConnectionRecord, 'id' | 'hooks'>>>();
    for (const row of rows) held.set(row.id, (row.hooks ?? []).map(shown));
    return held;
  }

  async function grant(id: string, credentials: HeldCredentials): Promise<boolean> {
    const { matchedCount } = await Model.updateOne(
      { id, ...mine() },
      { $set: { credentials: sealed(credentials) } },
      { runValidators: true },
    );
    return matchedCount === 1;
  }

  async function credentials(ref: CredentialRef): Promise<HeldCredentials | null> {
    const lookup = 'binding' in ref ? ref.binding : ref;
    const filter = {
      ...('id' in lookup
        ? { id: lookup.id }
        : { provider: lookup.provider, installation: lookup.installation }),
      ...('binding' in ref && {
        provider: ref.binding.provider,
        installation: ref.binding.installation,
        tenantId: ref.binding.tenantId ?? null,
      }),
    };
    const row = await runAsSystem(async () =>
      Model.findOne(filter).select('+credentials').lean<ConnectionRecord>(),
    );
    return row?.credentials == null ? null : opened(row.credentials);
  }

  async function renew(id: string, spent: string, next: HeldCredentials): Promise<Renewed> {
    const { matchedCount } = await runAsSystem(async () =>
      Model.updateOne(
        { id, 'credentials.spent': digest(spent) },
        { $set: { credentials: sealed(next) } },
        { runValidators: true },
      ),
    );
    if (matchedCount === 1) {
      return { ok: true };
    }
    const held = await runAsSystem(async () => Model.exists({ id }).exec());
    return { ok: false, error: { code: held == null ? 'missing' : 'spent' } };
  }

  async function lapsing(
    provider: Connection['provider'],
    before: Date,
    limit: number,
    now: Date = new Date(),
  ): Promise<Lapsing[]> {
    const fields = {
      id: 1,
      installation: 1,
      'credentials.expiresAt': 1,
      'credentials.failures': 1,
      'credentials.lostAt': 1,
    };
    const [recovering, rest] = await runAsSystem(async () =>
      Promise.all([
        Model.find(
          {
            provider,
            'credentials.lostAt': { $exists: true },
            'credentials.retryAt': { $lte: now },
          },
          fields,
        )
          .sort({ 'credentials.lostAt': 1 })
          .limit(limit)
          .lean<ConnectionRecord[]>(),
        Model.find(
          {
            provider,
            'credentials.expiresAt': { $lt: before },
            'credentials.lostAt': { $exists: false },
            $or: [
              { 'credentials.retryAt': { $exists: false } },
              { 'credentials.retryAt': { $lte: now } },
            ],
          },
          fields,
        )
          .sort({ 'credentials.expiresAt': 1 })
          .limit(limit)
          .lean<ConnectionRecord[]>(),
      ]),
    );
    const rows = [...recovering, ...rest].slice(0, limit);
    return rows.flatMap((row) =>
      row.credentials == null
        ? []
        : [
            {
              id: row.id,
              installation: row.installation,
              expiresAt: row.credentials.expiresAt,
              failures: row.credentials.failures ?? 0,
              ...(row.credentials.lostAt != null && { lostAt: row.credentials.lostAt }),
            },
          ],
    );
  }

  async function defer(id: string, until: Date, lost?: Date): Promise<boolean> {
    const update =
      lost == null
        ? {
            $set: { 'credentials.retryAt': until },
            $inc: { 'credentials.failures': 1 },
            $unset: { 'credentials.lostAt': 1 },
          }
        : { $set: { 'credentials.retryAt': until }, $min: { 'credentials.lostAt': lost } };
    const { matchedCount } = await runAsSystem(async () =>
      Model.updateOne({ id, credentials: { $exists: true } }, update),
    );
    return matchedCount === 1;
  }

  async function recovering(provider: Connection['provider']): Promise<Date | null> {
    const row = await runAsSystem(async () =>
      Model.findOne(
        { provider, 'credentials.lostAt': { $exists: true } },
        { 'credentials.retryAt': 1 },
      )
        .sort({ 'credentials.retryAt': 1 })
        .lean<ConnectionRecord>(),
    );
    return row?.credentials?.retryAt ?? null;
  }

  async function linkIntegration(
    id: string,
    integrationId: string,
    expectedUser?: string,
  ): Promise<LinkedIntegration> {
    if (getTenantId() === SYSTEM_TENANT_ID) {
      throw new Error('Linking a connection to an integration account requires a tenant scope');
    }
    const [connection, account] = await Promise.all([
      Model.findOne({ id, kind: 'github_token', ...mine() }, { id: 1, tenantId: 1 }).lean<
        Pick<ConnectionRecord, 'id' | 'tenantId'>
      >(),
      AccountModel.findOne(
        { id: integrationId, ...accountMine() },
        { id: 1, tenantId: 1, provider: 1, user: 1 },
      ).lean<Pick<IntegrationAccountRecord, 'id' | 'tenantId' | 'provider' | 'user'>>(),
    ]);
    if (connection == null) return { ok: false, error: { code: 'missing_connection' } };
    if (
      account == null ||
      (connection.tenantId ?? null) !== (account.tenantId ?? null) ||
      (expectedUser != null && account.user !== expectedUser.trim())
    ) {
      return { ok: false, error: { code: 'missing_account' } };
    }
    if (account.provider !== 'github') return { ok: false, error: { code: 'invalid_provider' } };
    const updated = await Model.findOneAndUpdate(
      { id, kind: 'github_token', ...mine() },
      { $set: { integration: account.id } },
      { returnDocument: 'after', runValidators: true },
    ).lean<ConnectionRecord>();
    return updated == null
      ? { ok: false, error: { code: 'missing_connection' } }
      : { ok: true, value: view(updated) };
  }

  return {
    bind,
    get,
    list,
    unowned,
    claim,
    adopted,
    release,
    owners,
    resolve,
    mark,
    remove,
    record,
    source,
    add,
    sources,
    rotate,
    retire,
    secrets,
    token,
    held,
    settle,
    bump,
    withdraw,
    withdrawAdded,
    withdrawnBy: (userId) =>
      runAsSystem(async () => {
        const rows = await Model.find({ createdBy: userId, kind: 'github_token', removing: true })
          .read('primary')
          .lean<ConnectionRecord[]>();
        return rows.map(view);
      }),
    withdrawIntegration,
    async deferHooks(id) {
      await runAsSystem(async () => {
        await Model.updateOne({ id, kind: 'github_token' }, { $set: { hooksAt: new Date() } });
      });
    },
    async canChangeHooks(id, creating) {
      return runAsSystem(async () => {
        const active = {
          id,
          kind: 'github_token' as const,
          status: 'active' as const,
          removing: { $ne: true },
        };
        if (creating == null) return (await Model.exists(active).read('primary')) != null;
        // Fence the POST and record it in the same write, including a recreation
        // of a previously active hook that was deleted outside LibreChat.
        const result = await Model.updateOne(
          { ...active, 'hooks.target': creating },
          { $set: { 'hooks.$.status': 'pending' } },
        );
        return result.matchedCount === 1;
      });
    },
    async acceptsEvents(userId, integrationId, accountId) {
      return (
        (await AccountModel.exists({
          id: integrationId,
          user: userId,
          provider: 'github',
          'account.id': accountId,
          'features.events': true,
          disconnecting: { $ne: true },
          ...accountMine(),
        }).read('primary')) != null
      );
    },
    pending,
    tombstone,
    withdrawn,
    hooks,
    grant,
    credentials,
    renew,
    lapsing,
    defer,
    recovering,
    linkIntegration,
  };
}
