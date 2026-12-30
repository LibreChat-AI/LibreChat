import { randomUUID } from 'node:crypto';
import { subscriptionEnrollmentSchema } from 'librechat-data-provider';
import type {
  RunGrant,
  Connection,
  Subscription,
  SubscriptionUpdate,
  SubscriptionIdentity,
} from 'librechat-data-provider';
import type { SubscriptionRecord } from '~/models/subscription';
import type { DuplicateKeyError } from './triggerRun';
import { SUBSCRIPTION_SLOT_INDEX, createAgentEventSubscriptionModel } from '~/models/subscription';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createAgentEventConnectionModel } from '~/models/connection';
import { createAgentEventWatchModel } from '~/models/watch';
import { createChannelIndexGate } from './channelIndexes';
import { runAsSystem } from '~/config/tenantContext';
import { unchangedRunGrant } from './runGrant';
import { endWaitingRuns } from './waitingRuns';
import { DUPLICATE_KEY } from './triggerRun';

/** What an owner may edit. Replacing a removed connection is handled separately. */
const EDITABLE = [
  'events',
  'filters',
  'when',
  'target',
  'group',
  'after',
  'prompt',
  'actors',
  'bots',
  'cap',
  'window',
  'codeWorkspaces',
  'chatProjectId',
  'enabled',
  'watch',
] as const;

/** A subscription before it is stored: every field the store does not assign. */
export type SubscriptionDraft = Omit<
  Subscription,
  'id' | 'user' | 'tenantId' | 'revision' | 'watch'
> & {
  /** Left out, the agent may not follow pull requests under it. */
  watch?: boolean;
};

/** An owner's edit. A `null` clears a field that may be left out. */
export type SubscriptionPatch = Omit<SubscriptionUpdate, 'expectedRevision' | 'authorization'>;

/** A grant to store with an edit, and the stored one it was decided against. */
export interface SubscriptionRenewal {
  enrollment: RunGrant<SubscriptionIdentity>;
  basis: RunGrant<SubscriptionIdentity>;
}

/**
 * `missing`: the owner has no subscription by that id. `conflict`: it was edited after the
 * revision the edit was made from.
 */
export type SubscriptionWrite =
  | { ok: true; value: Subscription }
  | { ok: false; error: { code: 'missing' | 'conflict' | 'occupied' } };

export type Subscriptions = {
  /** Stores a subscription without admission, for internal callers. */
  create: (owner: string, draft: SubscriptionDraft) => Promise<Subscription>;
  /**
   * Admits a new subscription in the caller's tenant, or returns 'limit'. A `grant` its owner
   * made with it is stored in the same insert.
   */
  createWithSlot: (
    owner: string,
    draft: SubscriptionDraft,
    max: number,
    grant?: RunGrant<SubscriptionIdentity>,
  ) => Promise<Subscription | 'limit'>;
  /**
   * The subscription the `subscribe` tool's watches run under for this owner, agent and
   * connection: the one it made before, whatever the owner did with it since, or `draft`
   * stored as it. 'limit' when the owner may hold no more subscriptions. The draft's `cap` is
   * applied to one the owner never edited, and only ever lowers one they did.
   */
  adopt: (owner: string, draft: SubscriptionDraft, max: number) => Promise<Subscription | 'limit'>;
  /**
   * A subscription by id, or `null` when there is none. With an owner, only that owner's.
   */
  get: (id: string, owner?: string) => Promise<Subscription | null>;
  watched(id: string, owner: string): Promise<string[]>;
  /** An owner's subscriptions, for one agent or for all, most recently edited first. */
  list: (owner: string, agentId?: string, includeConnections?: boolean) => Promise<Subscription[]>;
  /**
   * Applies an owner's edit and moves the revision forward by one. Given the revision the
   * edit was made from, it is refused when the stored one has moved since.
   *
   * The grant the subscription holds was made for one revision. An edit that only turns the
   * subscription on or off takes the grant along, so it still stands for the new revision.
   * Any other edit leaves it behind: it allows nothing until the owner grants again, unless
   * the edit carries its `renewal`. That one is stored in the same write, which is refused as
   * a conflict when the subscription or its grant has changed since the renewal was decided.
   */
  update: (
    id: string,
    owner: string,
    patch: SubscriptionPatch,
    expected?: number,
    renewal?: SubscriptionRenewal,
    previousConnection?: string,
  ) => Promise<SubscriptionWrite>;
  /** Deletes an owner's subscription and its watches; `false` when the owner had none by that id. */
  remove: (id: string, owner: string) => Promise<boolean>;
  /** Deletes every subscription and watch an owner has, and answers how many subscriptions there were. */
  purge: (owner: string) => Promise<number>;
  /**
   * The enabled subscriptions on a connection that listen for an event type. It reads the
   * connection's own tenant whatever scope the caller is in, because a delivery arrives
   * before any tenant is in scope, and so that a subscription naming another tenant's
   * connection is never matched to that connection's deliveries. One the `subscribe` tool made
   * is left out while it starts no chats of its own: only its watches can bring it an event.
   */
  match: (
    connection: Pick<Connection, 'id' | 'tenantId'>,
    event: string,
  ) => Promise<Subscription[]>;
  /**
   * Takes one run of the clock hour `at` falls in, while fewer than `perHour` were taken in it.
   * Only takes a run while the admitted subscription revision is still enabled. The count restarts
   * with each hour, so up to twice `perHour` runs can start within sixty minutes that span
   * the turn of an hour.
   */
  take: (
    id: string,
    owner: string,
    perHour: number,
    revision: number,
    at?: Date,
  ) => Promise<'taken' | 'capped' | 'stale'>;
  /** Takes a manual run only while the exact grant and configuration are still live. */
  takeManual: (
    identity: SubscriptionIdentity,
    binding: { revision: number; grant: string; expiresAtMs: number },
    perHour: number,
  ) => Promise<'taken' | 'capped' | 'stale'>;
  /**
   * Counts a finished run into the subscription's failure streak: a success ends the streak,
   * a failure lengthens it. Once `threshold` runs in a row have failed, the subscription is
   * turned off with the reason and count, and `suspended` answers `true` for the run that did
   * it. A run is counted once by its delivery key among the last runs counted, so a replayed
   * count adds nothing, and an older run's replay neither lengthens nor ends a newer streak; the
   * turning off is asked again on a replay, so a crash between the two is recovered. A
   * `threshold` of 0 never turns it off. Given the revision the run started under, a run of
   * an earlier revision counts for nothing: the owner has edited or turned the subscription
   * back on since, which starts the streak over.
   */
  tally: (
    id: string,
    owner: string,
    run: { key: string; failed: boolean; revision?: number },
    threshold: number,
    at?: Date,
  ) => Promise<{ suspended: boolean }>;
  /**
   * How many subscriptions listen to a connection, every owner's, on or off. Like `match`, it
   * reads the connection's own tenant whatever scope the caller is in.
   */
  count: (connection: Pick<Connection, 'id' | 'tenantId'>) => Promise<number>;
  /**
   * Every enabled subscription on a connection, whatever it listens for: what a token
   * connection's webhooks have to deliver. Like `match`, it reads the connection's own tenant
   * whatever scope the caller is in.
   */
  listening: (connection: Pick<Connection, 'id' | 'tenantId'>) => Promise<Subscription[]>;
  /** All subscription IDs on the connection, including disabled subscriptions with live runs. */
  stopSubjects: (connection: Pick<Connection, 'id' | 'tenantId'>) => Promise<string[]>;
};

function view(row: SubscriptionRecord): Subscription {
  return {
    id: row.id,
    user: String(row.user),
    ...(row.tenantId != null && { tenantId: row.tenantId }),
    connection: row.connection,
    agentId: row.agentId,
    events: row.events,
    ...(row.filters != null && { filters: row.filters }),
    ...(row.when != null && { when: row.when }),
    target: row.target,
    ...(row.group != null && { group: row.group }),
    ...(row.after != null && row.after.length > 0 && { after: row.after }),
    prompt: row.prompt,
    actors: row.actors,
    bots: row.bots,
    ...(row.cap != null && { cap: row.cap }),
    ...(row.window != null && { window: row.window }),
    ...(row.codeWorkspaces != null && { codeWorkspaces: row.codeWorkspaces }),
    ...(row.chatProjectId != null && { chatProjectId: row.chatProjectId }),
    enabled: row.enabled,
    watch: row.watch === true,
    ...(row.madeBy != null && { madeBy: row.madeBy }),
    revision: row.revision,
    ...(row.suspended != null && {
      suspended: {
        reason: row.suspended.reason,
        at: new Date(row.suspended.at).toISOString(),
        failures: row.suspended.failures,
      },
    }),
  };
}

/**
 * How many runs' keys a subscription remembers as counted. A run replayed after this many
 * newer ones were counted would be counted again; a replay arrives long before that.
 */
const COUNTED = 50;

/** The start of the clock hour a time falls in. */
function hourOf(at: Date): Date {
  const hour = new Date(at.getTime());
  hour.setUTCMinutes(0, 0, 0);
  return hour;
}

export function createSubscriptions(mongoose: typeof import('mongoose')): Subscriptions {
  const Model = createAgentEventSubscriptionModel(mongoose);
  const Watches = createAgentEventWatchModel(mongoose);
  const indexed = createChannelIndexGate(() => [Model]);

  async function insert(
    owner: string,
    draft: SubscriptionDraft,
    slot?: number,
    grant?: RunGrant<SubscriptionIdentity>,
  ): Promise<Subscription> {
    // A consent names the subscription it is for, which has no id before this.
    if (grant && (grant.scheduleRevision !== 0 || grant.consents.length > 0))
      throw new Error('A grant stored with a new subscription must be for its first revision');
    const doc = await Model.create({
      id: `sub_${randomUUID()}`,
      user: owner,
      ...(slot != null && { slot }),
      connection: draft.connection,
      agentId: draft.agentId,
      events: draft.events,
      filters: draft.filters,
      when: draft.when,
      target: draft.target,
      group: draft.group,
      after: draft.after,
      prompt: draft.prompt,
      actors: draft.actors,
      bots: draft.bots,
      cap: draft.cap,
      window: draft.window,
      codeWorkspaces: draft.codeWorkspaces,
      chatProjectId: draft.chatProjectId,
      enabled: draft.enabled,
      watch: draft.watch === true,
      madeBy: draft.madeBy,
      revision: 0,
      ...(grant && { grant: subscriptionEnrollmentSchema.parse(grant) }),
    });
    return view(doc.toObject());
  }

  async function create(owner: string, draft: SubscriptionDraft): Promise<Subscription> {
    await indexed();
    return insert(owner, draft);
  }

  async function createWithSlot(
    owner: string,
    draft: SubscriptionDraft,
    max: number,
    grant?: RunGrant<SubscriptionIdentity>,
  ): Promise<Subscription | 'limit'> {
    if (max === 0) return 'limit';
    const filter = { user: owner, ...tenantPartitionFilter('Subscription admission') };
    await indexed();
    for (let attempt = 0; attempt < max; attempt++) {
      const used = await Model.find(filter)
        .read('primary')
        .select({ slot: 1, _id: 0 })
        .limit(max)
        .lean<Array<{ slot?: number }>>();
      if (used.length >= max) return 'limit';

      const taken = new Set<number>();
      let end = max;
      for (const { slot } of used) {
        if (slot == null) end--;
        else taken.add(slot);
      }
      // Legacy and out-of-range rows consume capacity without occupying a slot in the
      // admissible range. Walk high slots first as shrinking the range can expose more.
      for (const slot of [...taken].sort((a, b) => b - a)) {
        if (slot < end) break;
        end--;
      }
      let slot = 0;
      while (taken.has(slot)) slot++;
      if (slot >= end) return 'limit';
      try {
        return await insert(owner, draft, slot, grant);
      } catch (error) {
        const conflict = error as DuplicateKeyError;
        if (conflict?.code !== DUPLICATE_KEY) throw error;
        // DocumentDB can omit keyPattern. Retry only this index, not an unrelated duplicate.
        const duplicate =
          conflict.keyPattern != null
            ? conflict.keyPattern.slot === 1
            : /\bindex:\s+(\S+)/.exec(conflict.errmsg || conflict.message || '')?.[1] ===
              SUBSCRIPTION_SLOT_INDEX;
        if (!duplicate) throw error;
      }
    }
    return 'limit';
  }

  async function adopt(
    owner: string,
    draft: SubscriptionDraft,
    max: number,
  ): Promise<Subscription | 'limit'> {
    const made = {
      user: owner,
      agentId: draft.agentId,
      connection: draft.connection,
      madeBy: 'agent' as const,
    };
    const held = async (): Promise<Subscription | null> => {
      const row = await Model.findOne(made).read('primary').lean<SubscriptionRecord>();
      if (row == null) return null;
      const wanted = draft.cap?.perHour;
      const current = row.cap?.perHour;
      const stands =
        row.revision === 0
          ? wanted === current
          : wanted == null || (current != null && current <= wanted);
      if (stands) return view(row);
      // Not an edit of the owner's, so the revision stays, and with it the events already
      // queued. An edit made meanwhile wins: the filter then finds nothing to write.
      const updated = await Model.findOneAndUpdate(
        { ...made, revision: row.revision },
        wanted == null ? { $unset: { cap: 1 } } : { $set: { cap: { perHour: wanted } } },
        { returnDocument: 'after', runValidators: true },
      ).lean<SubscriptionRecord>();
      return view(updated ?? row);
    };
    const existing = await held();
    if (existing != null) return existing;
    try {
      const result = await createWithSlot(owner, { ...draft, madeBy: 'agent' }, max);
      return result === 'limit' ? ((await held()) ?? 'limit') : result;
    } catch (error) {
      if ((error as DuplicateKeyError)?.code !== DUPLICATE_KEY) throw error;
      // Another call made it first.
      const raced = await held();
      if (raced == null) throw error;
      return raced;
    }
  }

  // The replacement and its source are committed in the same revision. A crash
  // between writes is repaired by the next owner read or webhook reconciliation.
  async function relink(row: SubscriptionRecord) {
    if (!row.previousConnection) return;
    const { id, user, connection, previousConnection } = row;
    await Watches.updateMany(
      { subscription: id, user, connection: previousConnection, expiresAt: { $gt: new Date() } },
      { $set: { connection } },
    );
    await createAgentEventConnectionModel(mongoose).updateOne(
      { id: connection, kind: 'github_token' },
      { $inc: { desired: 1 } },
    );
    await Model.updateOne(
      { id, user, connection, previousConnection },
      { $unset: { previousConnection: 1 } },
    );
  }

  async function get(id: string, owner?: string): Promise<Subscription | null> {
    const row = await Model.findOne({
      id,
      ...(owner != null && { user: owner }),
    }).lean<SubscriptionRecord>();
    if (row?.previousConnection) await relink(row);
    return row == null ? null : view(row);
  }

  async function list(
    owner: string,
    agentId?: string,
    includeConnections = false,
  ): Promise<Subscription[]> {
    const rows = await Model.find({ user: owner, ...(agentId != null && { agentId }) })
      .sort({ updatedAt: -1 })
      .lean<SubscriptionRecord[]>();
    if (!includeConnections) return rows.map(view);
    for (const row of rows) if (row.previousConnection) await relink(row);
    const candidates = rows.filter((row) =>
      row.events.some((event) => event.startsWith('github.')),
    );
    if (!candidates.length) return rows.map(view);
    const held = await createAgentEventConnectionModel(mongoose).distinct('id', {
      id: { $in: candidates.map((row) => row.connection) },
      removing: { $ne: true },
    });
    const removed = new Set(candidates.map((row) => row.connection));
    for (const id of held) removed.delete(id);
    // Reply actions require a GitHub App installation. A personal token cannot replace it.
    return rows.map((row) =>
      removed.has(row.connection) && !row.after?.some((action) => action.kind === 'reply')
        ? { ...view(row), connectionRemoved: true }
        : view(row),
    );
  }

  async function update(
    id: string,
    owner: string,
    patch: SubscriptionPatch,
    expected?: number,
    renewal?: SubscriptionRenewal,
    previousConnection?: string,
  ): Promise<SubscriptionWrite> {
    if (renewal && (expected == null || renewal.enrollment.scheduleRevision !== expected + 1))
      throw new Error('A renewed grant must be for the revision its edit makes');
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    if (patch.replacement != null) {
      if (expected == null || !previousConnection)
        throw new Error('Replacing a connection requires its source and revision');
      set.previousConnection = previousConnection;
      set.connection = patch.replacement;
    }
    for (const field of EDITABLE) {
      const value = patch[field];
      if (value === null) unset[field] = 1;
      else if (value !== undefined) set[field] = value;
    }
    /** Turning it on or off, or letting the agent follow pull requests under it, changes nothing
     * the owner granted against: the same agent runs under the same grant either way. */
    const activation =
      renewal == null &&
      Object.keys(unset).length === 0 &&
      Object.keys(set).every((field) => field === 'enabled' || field === 'watch');
    // An owner turning it on takes back what the server turned off, and starts the streak over.
    if (set.enabled === true) {
      unset.suspended = 1;
      unset.failures = 1;
    }
    if (renewal) set.grant = subscriptionEnrollmentSchema.parse(renewal.enrollment);
    const mine = { id, user: owner };
    const fenced = {
      ...mine,
      ...(expected !== undefined && { revision: expected }),
      // Never replace a second time until the prior move has committed its watches.
      ...(patch.replacement != null && {
        connection: previousConnection,
        previousConnection: null,
      }),
    };
    const write = (holds: Record<string, unknown>, along: Record<string, 1>) =>
      Model.findOneAndUpdate(
        { ...fenced, ...holds },
        // The only writer of `revision`: an edit moves it in the same write that applies it.
        { $set: set, $unset: unset, $inc: { revision: 1, ...along } },
        { returnDocument: 'after', runValidators: true },
      ).lean<SubscriptionRecord>();
    // Both numbers move by one, so a grant made for this revision is made for the next, and
    // one already left behind stays behind. Two writes, because a path that is not there
    // cannot be moved: the first matches only a subscription that holds a grant. A grant
    // stored between the two is left one revision behind, and so allows nothing.
    let row;
    try {
      row = activation
        ? ((await write({ grant: { $exists: true } }, { 'grant.scheduleRevision': 1 })) ??
          (await write({}, {})))
        : await write(renewal ? unchangedRunGrant(renewal.basis, 'grant') : {}, {});
    } catch (error) {
      // Only one agent-made trigger per owner, agent and connection.
      if (patch.replacement != null && (error as DuplicateKeyError)?.code === DUPLICATE_KEY)
        return { ok: false, error: { code: 'occupied' } };
      throw error;
    }
    if (row != null) {
      const { revision, enabled } = row;
      const code = enabled ? 'START_CHANGED' : 'START_OFF';
      await endWaitingRuns(mongoose, { user: owner, source: id, before: revision }, code);
      if (row.previousConnection) await relink(row);
      return { ok: true, value: view(row) };
    }
    // Nothing matched: the owner has no such subscription, or its revision has moved.
    const exists = await Model.exists(mine);
    return { ok: false, error: { code: exists == null ? 'missing' : 'conflict' } };
  }

  async function remove(id: string, owner: string): Promise<boolean> {
    const { deletedCount } = await Model.deleteOne({ id, user: owner });
    // Its watches follow pull requests under its grant; without it they can continue nothing.
    if (deletedCount !== 1) return false;
    await Watches.deleteMany({ subscription: id, user: owner });
    await endWaitingRuns(mongoose, { user: owner, source: id }, 'START_OFF');
    return true;
  }

  async function purge(owner: string): Promise<number> {
    const { deletedCount } = await Model.deleteMany({ user: owner });
    await Watches.deleteMany({ user: owner });
    return deletedCount;
  }

  async function match(
    connection: Pick<Connection, 'id' | 'tenantId'>,
    event: string,
  ): Promise<Subscription[]> {
    // The caller's scope is set aside and the connection's tenant is named in the filter. A
    // connection with no tenant reads only rows with none, not every tenant's.
    return runAsSystem(async () => {
      const rows = await Model.find({
        connection: connection.id,
        enabled: true,
        events: event,
        $nor: [{ madeBy: 'agent', 'group.only': true }],
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Subscription match')),
      }).lean<SubscriptionRecord[]>();
      return rows.map(view);
    });
  }

  async function stopSubjects(connection: Pick<Connection, 'id' | 'tenantId'>): Promise<string[]> {
    return runAsSystem(async () =>
      Model.distinct('id', {
        connection: connection.id,
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Subscription Stop')),
      }).exec(),
    );
  }

  async function listening(
    connection: Pick<Connection, 'id' | 'tenantId'>,
  ): Promise<Subscription[]> {
    return runAsSystem(async () => {
      const rows = await Model.find({
        connection: connection.id,
        enabled: true,
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Subscription listening')),
      }).lean<SubscriptionRecord[]>();
      for (const row of rows) if (row.previousConnection) await relink(row);
      return rows.map(view);
    });
  }

  async function take(
    id: string,
    owner: string,
    perHour: number,
    revision: number,
    at = new Date(),
  ): Promise<'taken' | 'capped' | 'stale'> {
    if (perHour < 1) return 'capped';
    const hour = hourOf(at);
    const mine = { id, user: owner, revision, enabled: true };
    // A run that finds the hour turning over while another starts it again asks once more.
    for (let attempt = 0; attempt < 3; attempt++) {
      // This hour's count, or a later hour's: a run admitted just before the hour turned and
      // counted after it counts against the hour the subscription has moved on to.
      const counted = await Model.updateOne(
        { ...mine, 'usage.hour': { $gte: hour }, 'usage.runs': { $lt: perHour } },
        { $inc: { 'usage.runs': 1 } },
      );
      if (counted.modifiedCount === 1) return 'taken';
      // The hour only moves forward: an earlier hour's count, or none, starts this one.
      const started = await Model.updateOne(
        { ...mine, $or: [{ usage: null }, { 'usage.hour': { $lt: hour } }] },
        { $set: { usage: { hour, runs: 1 } } },
      );
      if (started.modifiedCount === 1) return 'taken';
      const now = await Model.findOne(mine, { usage: 1 }).lean<Pick<SubscriptionRecord, 'usage'>>();
      if (now == null) return 'stale';
      if (now.usage != null && now.usage.hour >= hour && now.usage.runs >= perHour) return 'capped';
    }
    return 'capped';
  }

  const takeManual: Subscriptions['takeManual'] = async (identity, binding, perHour) => {
    if (perHour < 1) return 'capped';
    const at = Date.now();
    const expired = () => Date.now() >= binding.expiresAtMs;
    if (!(at < binding.expiresAtMs)) return 'stale';
    const hour = hourOf(new Date(at));
    const live = {
      id: identity.subscriptionId,
      user: identity.ownerId,
      // Tenant middleware may add its own partition; it must not replace this one.
      $and: [{ tenantId: identity.tenantId }],
      agentId: identity.agentId,
      enabled: true,
      revision: binding.revision,
      'grant.revision': binding.grant,
      'grant.revokedAtMs': null,
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (expired()) return 'stale';
      const counted = await Model.updateOne(
        { ...live, 'usage.hour': { $gte: hour }, 'usage.runs': { $lt: perHour } },
        { $inc: { 'usage.runs': 1 } },
      );
      // A classic update cannot compare against the server clock. Refuse if the deadline
      // passes in flight, even if the write landed. Do not refund into a moving counter.
      if (expired()) return 'stale';
      if (counted.modifiedCount === 1) return 'taken';
      const started = await Model.updateOne(
        { ...live, $or: [{ usage: null }, { 'usage.hour': { $lt: hour } }] },
        { $set: { usage: { hour, runs: 1 } } },
      );
      if (expired()) return 'stale';
      if (started.modifiedCount === 1) return 'taken';
      const row = await Model.findOne(live, { usage: 1 })
        .read('primary')
        .lean<Pick<SubscriptionRecord, 'usage'>>();
      if (row == null || expired()) return 'stale';
      if (row.usage != null && row.usage.hour >= hour && row.usage.runs >= perHour) return 'capped';
    }
    return 'capped';
  };

  async function tally(
    id: string,
    owner: string,
    run: { key: string; failed: boolean; revision?: number },
    threshold: number,
    at = new Date(),
  ): Promise<{ suspended: boolean }> {
    const mine = { id, user: owner, ...(run.revision != null && { revision: run.revision }) };
    const fresh = { ...mine, counted: { $ne: run.key } };
    // The keys of the last runs counted, newest last, so a replay of any of them adds nothing.
    const remember = { counted: { $each: [run.key], $slice: -COUNTED } };
    if (!run.failed) {
      await Model.updateOne(fresh, { $push: remember, $unset: { failures: 1 } });
      return { suspended: false };
    }
    await Model.updateOne(fresh, { $push: remember, $inc: { failures: 1 } });
    if (threshold < 1) return { suspended: false };
    // Asked whether or not the count above landed, so a replay finishes a turning off that a
    // crash left undone. Only a subscription that is still on, and whose streak this run was
    // the last count of, is turned off, so it happens once.
    const row = await Model.findOne(
      { ...mine, enabled: true, counted: run.key },
      { failures: 1, revision: 1 },
    ).lean<Pick<SubscriptionRecord, 'failures' | 'revision'>>();
    const failures = row?.failures ?? 0;
    if (row == null || failures < threshold) return { suspended: false };
    const { modifiedCount } = await Model.updateOne(
      { ...mine, enabled: true, counted: run.key, failures },
      { $set: { enabled: false, suspended: { reason: 'failures', at, failures } } },
    );
    if (modifiedCount !== 1) return { suspended: false };
    const before = row.revision + 1;
    await endWaitingRuns(mongoose, { user: owner, source: id, before }, 'START_OFF');
    return { suspended: true };
  }

  async function count(connection: Pick<Connection, 'id' | 'tenantId'>): Promise<number> {
    return runAsSystem(() =>
      Model.countDocuments({
        connection: connection.id,
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Subscription count')),
      }),
    );
  }

  return {
    create,
    createWithSlot,
    adopt,
    get,
    list,
    watched: (id, owner) =>
      Watches.distinct('label', {
        subscription: id,
        user: owner,
        expiresAt: { $gt: new Date() },
      }).exec(),
    update,
    remove,
    purge,
    match,
    listening,
    stopSubjects,
    take,
    takeManual,
    tally,
    count,
  };
}
