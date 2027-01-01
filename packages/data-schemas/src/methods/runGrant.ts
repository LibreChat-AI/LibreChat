import { randomUUID } from 'node:crypto';
import {
  runGrantToolPinSchema,
  agentKeyMCPIdentitySchema,
  agentKeyMCPEnrollmentSchema,
  scheduledMCPEnrollmentSchema,
  subscriptionEnrollmentSchema,
  MAX_RUN_GRANT_SERVER_TOOLS,
  grantLifetime,
} from 'librechat-data-provider';
import type {
  CodeWorkspaceSelection,
  RunGrantIdentity,
  RunGrant,
  RunGrantFailureReason,
  AgentKeyMCPIdentity,
  ScheduledMCPIdentity,
  SubscriptionIdentity,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';

export interface RunGrantSnapshot<Identity extends RunGrantIdentity = ScheduledMCPIdentity> {
  compatible?: boolean;
  agentId: string;
  enabled: boolean;
  /** Not enabled because the server stopped it, where its owner did not turn it off. */
  suspended?: boolean;
  configRevision: number;
  enrollment: RunGrant<Identity> | null;
  /** The owner edited this schedule without ever authorizing it. */
  required?: boolean;
  /** With no grant: the owner chose that its runs have no tools. */
  bare?: boolean;
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
  /** The grant may predate the workspaces the subject names now, so only its owner's own review renews it. */
  review?: boolean;
  /** Why `enrollment` is absent, where a stored grant is read as none. */
  lapsed?: RunGrantFailureReason;
}
export type ScheduleConsentSnapshot = RunGrantSnapshot<ScheduledMCPIdentity>;

/** A grant embedded in the document of the subject it acts for: a schedule, or an API key. */
export interface RunGrantStorage<Identity extends RunGrantIdentity = ScheduledMCPIdentity> {
  readRunGrant: (identity: Identity) => Promise<RunGrantSnapshot<Identity> | null>;
  confirmRunGrant: (input: {
    identity: Identity;
    expectedConfigRevision: number;
    expectedRevision: string | null;
    enrollment: RunGrant<Identity>;
    /**
     * The stored grant the new one was built from. The write is refused when a run has added
     * a pin or a mark to it since, so the caller reads again instead of dropping the addition.
     */
    basis?: RunGrant<Identity> | null;
  }) => Promise<boolean>;
  revokeRunGrant: (identity: Identity, revision: string) => Promise<boolean>;
  admitRunGrant: (input: {
    identity: Identity;
    expectedConfigRevision: number;
    revision: string;
    consentId: string;
    requireEnabled?: boolean;
    /**
     * The live definition digest of each tool about to be used. Admission is refused when one
     * of them is marked as changed or pinned to another digest at the moment of the write.
     */
    definitions?: Readonly<Record<string, string>>;
  }) => Promise<boolean>;
  /**
   * Records the definition an allowed tool had on first use. False when the tool already has
   * a pin or the grant is no longer the live one; the caller reads again to tell which.
   */
  pinRunGrantTool: (input: {
    identity: Identity;
    revision: string;
    consentId: string;
    tool: string;
    digest: string;
  }) => Promise<boolean>;
  /** Marks a pinned tool as changed. The mark stays until the owner confirms again. */
  flagRunGrantTool: (input: {
    identity: Identity;
    revision: string;
    consentId: string;
    tool: string;
  }) => Promise<boolean>;
}
export type ScheduleMCPConsentStorage = RunGrantStorage<ScheduledMCPIdentity>;

/** Where a grant's end can be moved on, for a subject whose owner's sign-in renews it. */
export interface RunGrantExtension<Identity extends RunGrantIdentity = ScheduledMCPIdentity> {
  /**
   * Moves when a stored grant ends to a later time, and changes nothing else: its revision,
   * tools, recipients, pins and marks stay, so a run under it goes on. False where `basis` is no
   * longer the grant in force for its subject's configuration, or already ends as late.
   */
  extendRunGrant: (input: {
    identity: Identity;
    basis: RunGrant<Identity>;
    grantedAtMs: number;
    absoluteExpiresAtMs: number;
  }) => Promise<boolean>;
}

type Filter = Record<string, unknown>;
type Row = Record<string, unknown>;

/** What differs between the documents a grant can live in. The writes are the same. */
interface GrantHolder<Identity extends RunGrantIdentity> {
  model: () => Model<Row>;
  /** Where the grant sits inside the holder's document. */
  path: (identity: Identity) => string;
  /** Which document, and that it is still live. */
  scope: (identity: Identity) => Filter;
  /** What must also hold for the grant to be written or used. */
  fence: (
    identity: Identity,
    input: { expectedConfigRevision?: number; requireEnabled?: boolean },
  ) => Filter;
  select: string;
  versions?: number[];
  parse: (value: unknown) => RunGrant<Identity> | undefined;
  sameIdentity: (stored: Identity, expected: Identity) => boolean;
  describe: (row: Row) => Pick<
    RunGrantSnapshot,
    'enabled' | 'suspended' | 'configRevision' | 'required' | 'codeWorkspaces' | 'review'
  > & {
    agentId?: string;
  };
  /** Whether the holder's schema validates the grant on write. */
  runValidators: boolean;
}

/** A revocation that keeps losing to pin writes gives up; pins per grant are bounded. */
const REVOKE_ATTEMPTS = 4;

/**
 * Matches while no pin or mark has been added to `basis`. Both lists only ever grow within a
 * grant revision, so an element at the old length is the whole difference.
 */
function untouchedSince(
  path: string,
  basis: RunGrant<RunGrantIdentity> | null | undefined,
): Filter {
  if (!basis?.consents.length) return {};
  return {
    $and: basis.consents.map((consent) => ({
      [`${path}.consents`]: {
        $elemMatch: {
          id: consent.id,
          [`definitions.${consent.definitions?.length ?? 0}`]: { $exists: false },
          [`changedTools.${consent.changedTools?.length ?? 0}`]: { $exists: false },
        },
      },
    })),
  };
}

/**
 * Matches a document whose stored grant is still `basis`, with no pin or mark added to it
 * since. A grant decided against `basis` may replace it only then: a revocation or another
 * confirmation moves the revision, and a run's pin or mark grows a list. `null` is a
 * document with no grant. `path` is where the document holds it, a schedule's by default.
 */
export function unchangedRunGrant(
  basis: RunGrant<RunGrantIdentity> | null,
  path = 'mcpConsent',
): Filter {
  if (basis == null) return { [path]: { $exists: false } };
  return {
    [`${path}.version`]: basis.version,
    [`${path}.revision`]: basis.revision,
    ...untouchedSince(path, basis),
  };
}

/** Matches a consent in which none of the tools is marked or pinned to a different digest. */
function unchangedDefinitions(definitions: Readonly<Record<string, string>> | undefined): Filter {
  const live = Object.entries(definitions ?? {});
  if (live.length === 0) return {};
  return {
    changedTools: { $nin: live.map(([tool]) => tool) },
    $nor: live.map(([tool, digest]) => ({
      definitions: { $elemMatch: { tool, digest: { $ne: digest } } },
    })),
  };
}

/** Reads a path such as `mcpConsent` or `grants.<agentId>` out of a lean document. */
function stored(row: Row, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        value != null && typeof value === 'object' ? (value as Row)[key] : undefined,
      row,
    );
}

/** The grant a holder's document carries, as `identity` reads it. */
function snapshotOf<Identity extends RunGrantIdentity>(
  holder: GrantHolder<Identity>,
  row: Row,
  identity: Identity,
): RunGrantSnapshot<Identity> {
  const grant = stored(row, holder.path(identity));
  const enrollment = holder.parse(grant);
  const { agentId, required, ...described } = holder.describe(row);
  return {
    ...described,
    agentId: agentId ?? identity.agentId,
    enrollment: enrollment ?? null,
    compatible: grant === undefined || enrollment !== undefined,
    ...(required === true && { required: true }),
  };
}

function createEmbeddedGrantStorage<Identity extends RunGrantIdentity>(
  holder: GrantHolder<Identity>,
  now: () => number,
): RunGrantStorage<Identity> & RunGrantExtension<Identity> {
  const revisionFilter = (path: string, revision: string | null): Filter =>
    revision == null
      ? { [path]: { $exists: false } }
      : {
          [`${path}.version`]: holder.versions ? { $in: holder.versions } : 1,
          [`${path}.revision`]: revision,
        };
  return {
    async readRunGrant(identity) {
      const row = await holder
        .model()
        .findOne(holder.scope(identity))
        .select(holder.select)
        .read('primary')
        .lean<Row>();
      return row ? snapshotOf(holder, row, identity) : null;
    },
    async confirmRunGrant(input) {
      const enrollment = holder.parse(input.enrollment);
      if (
        !enrollment ||
        enrollment.scheduleRevision !== input.expectedConfigRevision ||
        enrollment.consents.some(
          (consent) =>
            !holder.sameIdentity(consent.identity, input.identity) ||
            consent.identity.invocationMode !== 'delegated' ||
            consent.revision !== enrollment.revision ||
            consent.revokedAtMs != null,
        ) ||
        enrollment.revokedAtMs != null
      )
        throw new Error('Invalid scheduled MCP enrollment binding');
      if (
        enrollment.consents.some((consent) => consent.absoluteExpiresAtMs <= now()) ||
        grantLifetime(enrollment).expiresAtMs <= now()
      )
        return false;
      const path = holder.path(input.identity);
      const result = await holder.model().updateOne(
        {
          ...holder.scope(input.identity),
          ...holder.fence(input.identity, {
            expectedConfigRevision: input.expectedConfigRevision,
          }),
          ...revisionFilter(path, input.expectedRevision),
          ...untouchedSince(path, input.basis),
        },
        { $set: { [path]: enrollment } },
        { runValidators: holder.runValidators },
      );
      return result.matchedCount === 1;
    },
    async revokeRunGrant(identity, revision) {
      const path = holder.path(identity);
      const filter = { ...holder.scope(identity), ...revisionFilter(path, revision) };
      // The grant is rewritten whole. A pin or mark a run adds between the read and the write
      // would be dropped, and the next grant would carry one pin fewer, so read again instead.
      for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
        const snapshot = await holder
          .model()
          .findOne(filter)
          .select(holder.select)
          .read('primary')
          .lean<Row>();
        const current = snapshot ? holder.parse(stored(snapshot, path)) : undefined;
        if (!current) return false;
        const revokedRevision = randomUUID();
        const revokedAtMs = now();
        const enrollment = {
          ...current,
          revision: revokedRevision,
          // On the grant itself too: one that allows no MCP server has no consent to carry it.
          revokedAtMs: current.revokedAtMs ?? revokedAtMs,
          consents: current.consents.map((consent) => ({
            ...consent,
            revision: revokedRevision,
            revokedAtMs: consent.revokedAtMs ?? revokedAtMs,
          })),
        };
        const result = await holder
          .model()
          .updateOne(
            { ...filter, ...untouchedSince(path, current) },
            { $set: { [path]: enrollment } },
            { runValidators: holder.runValidators },
          );
        if (result.matchedCount === 1) return true;
      }
      return false;
    },
    async extendRunGrant({ identity, basis, grantedAtMs, absoluteExpiresAtMs }) {
      const path = holder.path(identity);
      const earlier = { $lt: absoluteExpiresAtMs };
      const filter: Filter = {
        ...holder.scope(identity),
        ...holder.fence(identity, { expectedConfigRevision: basis.scheduleRevision }),
        ...revisionFilter(path, basis.revision),
        [`${path}.scheduleRevision`]: basis.scheduleRevision,
        [`${path}.revokedAtMs`]: null,
        [`${path}.consents.${basis.consents.length}`]: { $exists: false },
      };
      const lifetime: Row = {};
      // A grant made before it held its own lifetime keeps that on its consents alone.
      const holders = [
        ...(basis.absoluteExpiresAtMs != null ? [path] : []),
        ...basis.consents.map((_consent, index) => `${path}.consents.${index}`),
      ];
      for (const at of holders) {
        filter[`${at}.revokedAtMs`] = null;
        filter[`${at}.absoluteExpiresAtMs`] = earlier;
        lifetime[`${at}.grantedAtMs`] = grantedAtMs;
        lifetime[`${at}.absoluteExpiresAtMs`] = absoluteExpiresAtMs;
      }
      const result = await holder
        .model()
        .updateOne(filter, { $set: lifetime }, { timestamps: false });
      return result.matchedCount === 1;
    },
    async admitRunGrant(input) {
      const path = holder.path(input.identity);
      const result = await holder.model().updateOne(
        {
          ...holder.scope(input.identity),
          ...holder.fence(input.identity, {
            expectedConfigRevision: input.expectedConfigRevision,
            requireEnabled: input.requireEnabled !== false,
          }),
          ...revisionFilter(path, input.revision),
          [`${path}.consents`]: {
            $elemMatch: {
              id: input.consentId,
              revision: input.revision,
              revokedAtMs: null,
              ...unchangedDefinitions(input.definitions),
            },
          },
          [`${path}.consents.0`]: { $exists: true },
          $nor: [
            {
              [`${path}.consents`]: {
                $elemMatch: {
                  $or: [{ revokedAtMs: { $ne: null } }, { absoluteExpiresAtMs: { $lte: now() } }],
                },
              },
            },
          ],
        },
        { $set: { [`${path}.revision`]: input.revision } },
        { timestamps: false },
      );
      return result.matchedCount === 1;
    },
    async pinRunGrantTool(input) {
      const pin = runGrantToolPinSchema.parse({ tool: input.tool, digest: input.digest });
      const path = holder.path(input.identity);
      const result = await holder.model().updateOne(
        {
          ...holder.scope(input.identity),
          ...holder.fence(input.identity, {}),
          ...revisionFilter(path, input.revision),
          [`${path}.consents`]: {
            $elemMatch: {
              id: input.consentId,
              revision: input.revision,
              revokedAtMs: null,
              // No entry for this tool yet, and room for one more.
              'definitions.tool': { $ne: pin.tool },
              [`definitions.${MAX_RUN_GRANT_SERVER_TOOLS - 1}`]: { $exists: false },
            },
          },
        },
        { $push: { [`${path}.consents.$.definitions`]: pin } },
        { timestamps: false },
      );
      return result.matchedCount === 1;
    },
    async flagRunGrantTool(input) {
      const path = holder.path(input.identity);
      const result = await holder.model().updateOne(
        {
          ...holder.scope(input.identity),
          ...revisionFilter(path, input.revision),
          [`${path}.consents`]: {
            $elemMatch: { id: input.consentId, 'definitions.tool': input.tool },
          },
        },
        { $addToSet: { [`${path}.consents.$.changedTools`]: input.tool } },
        { timestamps: false },
      );
      return result.matchedCount === 1;
    },
  };
}

export function createScheduleMCPConsentStorage(
  mongoose: typeof import('mongoose'),
  options: { now?: () => number } = {},
): ScheduleMCPConsentStorage & RunGrantExtension {
  return createEmbeddedGrantStorage<ScheduledMCPIdentity>(
    {
      model: () => mongoose.models.Schedule as unknown as Model<Row>,
      path: () => 'mcpConsent',
      scope: (identity) => ({
        id: identity.scheduleId,
        user: identity.ownerId,
        tenantId: identity.tenantId,
        deleting: { $ne: true },
        erased: { $ne: true },
        deletionSuspension: { $exists: false },
      }),
      fence: (identity, { expectedConfigRevision, requireEnabled }) => ({
        ...(expectedConfigRevision === 0 && {
          $or: [{ configRevision: 0 }, { configRevision: { $exists: false } }],
        }),
        ...(expectedConfigRevision != null &&
          expectedConfigRevision !== 0 && { configRevision: expectedConfigRevision }),
        agent_id: identity.agentId,
        ...(requireEnabled === true && { enabled: true }),
      }),
      select:
        'agent_id enabled configRevision mcpConsent mcpConsentRequired toolless codeWorkspaces',
      versions: [1, 2],
      parse: (value) => {
        const parsed = scheduledMCPEnrollmentSchema.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      },
      sameIdentity: (stored, expected) =>
        stored.scheduleId === expected.scheduleId &&
        stored.ownerId === expected.ownerId &&
        stored.tenantId === expected.tenantId &&
        stored.agentId === expected.agentId,
      describe: (row) => ({
        agentId: row.agent_id as string,
        enabled: row.enabled as boolean,
        configRevision: (row.configRevision as number | undefined) ?? 0,
        required: row.mcpConsentRequired === true,
        ...(row.toolless === true && { bare: true }),
        ...(row.codeWorkspaces !== undefined && {
          codeWorkspaces: row.codeWorkspaces as ScheduleConsentSnapshot['codeWorkspaces'],
        }),
      }),
      runValidators: true,
    },
    options.now ?? Date.now,
  );
}

/**
 * Grants of an API key, one per agent the key may run, on the key's own document. A grant
 * dies with its key: deleting or expiring the key removes it, and a bound key holds none.
 */
export function createAgentKeyMCPConsentStorage(
  mongoose: typeof import('mongoose'),
  options: { now?: () => number } = {},
): RunGrantStorage<AgentKeyMCPIdentity> {
  const now = options.now ?? Date.now;
  return createEmbeddedGrantStorage<AgentKeyMCPIdentity>(
    {
      model: () => mongoose.models.AgentApiKey as unknown as Model<Row>,
      // The agent id becomes part of a field path, so it is checked against the id shape first.
      path: (identity) => `mcpGrants.${agentKeyMCPGrantPathSegment(identity.agentId)}`,
      scope: (identity) => ({
        _id: agentKeyMCPIdentitySchema.parse(identity).keyId,
        userId: identity.ownerId,
        tenantId: identity.tenantId,
        binding: { $exists: false },
        $or: [
          { expiresAt: { $exists: false } },
          { expiresAt: null },
          { expiresAt: { $gt: new Date(now()) } },
        ],
      }),
      fence: () => ({}),
      select: 'mcpGrants',
      parse: (value) => {
        const parsed = agentKeyMCPEnrollmentSchema.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      },
      sameIdentity: (stored, expected) =>
        stored.keyId === expected.keyId &&
        stored.ownerId === expected.ownerId &&
        stored.tenantId === expected.tenantId &&
        stored.agentId === expected.agentId,
      describe: () => ({ enabled: true, configRevision: 0 }),
      runValidators: false,
    },
    now,
  );
}

/**
 * The grant of an event subscription, on the subscription's own document: one subscription is
 * for one agent, so it holds one. A grant dies with its subscription, and is made for one
 * revision of it: an edit moves the revision, and the grant made before it allows nothing.
 */
/** A grant on one of an owner's subscriptions, with who it is read as. */
export interface OwnedRunGrant {
  identity: SubscriptionIdentity;
  snapshot: RunGrantSnapshot<SubscriptionIdentity>;
}

export interface SubscriptionGrantStorage
  extends RunGrantStorage<SubscriptionIdentity>,
    RunGrantExtension<SubscriptionIdentity> {
  /**
   * The grant every subscription of one owner holds, in one read: the same documents
   * `readRunGrant` would find one by one, as their owner within their tenant reads them.
   */
  readOwnedRunGrants: (owner: {
    ownerId: string;
    tenantId: string | null;
  }) => Promise<OwnedRunGrant[]>;
}

export function createSubscriptionGrantStorage(
  mongoose: typeof import('mongoose'),
  options: { now?: () => number } = {},
): SubscriptionGrantStorage {
  const model = () => mongoose.models.AgentEventSubscription as unknown as Model<Row>;
  const holder: GrantHolder<SubscriptionIdentity> = {
    model,
    path: () => 'grant',
    scope: (identity) => ({
      id: identity.subscriptionId,
      user: identity.ownerId,
      tenantId: identity.tenantId,
    }),
    fence: (identity, { expectedConfigRevision, requireEnabled }) => ({
      ...(expectedConfigRevision != null && { revision: expectedConfigRevision }),
      agentId: identity.agentId,
      ...(requireEnabled === true && { enabled: true }),
    }),
    select: 'agentId enabled suspended revision grant codeWorkspaces',
    parse: (value) => {
      const parsed = subscriptionEnrollmentSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
    sameIdentity: (stored, expected) =>
      stored.subscriptionId === expected.subscriptionId &&
      stored.ownerId === expected.ownerId &&
      stored.tenantId === expected.tenantId &&
      stored.agentId === expected.agentId,
    describe: (row) => ({
      agentId: row.agentId as string,
      enabled: row.enabled as boolean,
      ...(row.suspended != null && { suspended: true }),
      configRevision: row.revision as number,
      ...(row.codeWorkspaces != null &&
        stored(row, 'grant.scheduleRevision') !== row.revision && { review: true }),
    }),
    runValidators: true,
  };
  return {
    ...createEmbeddedGrantStorage<SubscriptionIdentity>(holder, options.now ?? Date.now),
    async readOwnedRunGrants({ ownerId, tenantId }) {
      const rows = await model()
        .find({ user: ownerId, tenantId })
        .select(`id ${holder.select}`)
        .read('primary')
        .lean<Row[]>();
      return rows.map((row) => {
        const identity: SubscriptionIdentity = {
          subscriptionId: row.id as string,
          ownerId,
          tenantId,
          agentId: row.agentId as string,
          invocationMode: 'delegated',
        };
        return { identity, snapshot: snapshotOf(holder, row, identity) };
      });
    },
  };
}

/** Agent ids are generated from this alphabet. Anything else cannot name a grant. */
function agentKeyMCPGrantPathSegment(agentId: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(agentId)) throw new Error('Invalid agent id for an MCP grant');
  return agentId;
}
