import { randomUUID } from 'node:crypto';
import { grantLifetime } from 'librechat-data-provider';
import type { Connection, ToolNeeds, Watch, WatchHold } from 'librechat-data-provider';
import type { SubscriptionRecord } from '~/models/subscription';
import type { WatchRecord } from '~/models/watch';
import { createAgentEventSubscriptionModel } from '~/models/subscription';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createAgentEventWatchModel } from '~/models/watch';
import { createChannelIndexGate } from './channelIndexes';
import { runAsSystem } from '~/config/tenantContext';

/** A watch before it is stored: every field the store does not assign. */
export type WatchDraft = Pick<
  Watch,
  | 'conversationId'
  | 'agentId'
  | 'subscription'
  | 'connection'
  | 'item'
  | 'label'
  | 'url'
  | 'madeBy'
  | 'instructions'
  | 'events'
> & {
  /** `false` keeps tools from the item's turns, `true` lifts that. Absent: as it was. */
  tools?: boolean;
  /** Absent: as it was. */
  bots?: boolean;
  /** `null` forgets what was asked for. Absent: as it was. */
  needs?: ToolNeeds | null;
};

/** How many watches a conversation may hold, and how long a new or renewed one lasts. */
export interface WatchBounds {
  max: number;
  ttlMs: number;
  now?: Date;
  /** Require the subscription's stored grant to still stand at this revision when storing. */
  grantRevision?: string;
}

/**
 * The watch a subscription makes for the conversation the first event of a group starts: the
 * owner and tenant are the subscription's, `item` is the group's key, and `origin` is the
 * delivery that starts it.
 */
export type WatchClaimDraft = WatchDraft & Pick<Watch, 'user' | 'tenantId'> & { origin: string };

/**
 * `won` is true when this call made the claim, so its delivery starts the conversation; false
 * when the subscription already held one on the item that has not ended, which is returned.
 */
export interface WatchClaim {
  won: boolean;
  value: Watch;
}

/**
 * `created` is false when the conversation already followed the item; its watch then lasts
 * from now again. `limit`: the conversation already follows as many items as it may.
 */
export type WatchAdd =
  | { ok: true; value: Watch; created: boolean }
  | { ok: false; error: { code: 'limit' | 'access_changed' } };

export type Watches = {
  /** Has an owner's conversation follow an item, once per conversation and item. */
  add: (owner: string, draft: WatchDraft, bounds: WatchBounds) => Promise<WatchAdd>;
  /** An owner's watch by id, or `null` when there is none or it has ended. */
  get: (id: string, owner: string, now?: Date) => Promise<Watch | null>;
  /** The watches an owner's conversation holds that have not ended, oldest first. */
  list: (owner: string, conversationId: string, now?: Date) => Promise<Watch[]>;
  /** The latest watches one of an owner's subscriptions has, in every conversation. */
  under: (subscription: string, owner: string, limit: number, now?: Date) => Promise<Watch[]>;
  /** Keeps why a watch's event did not reach its conversation; `null` once one may again. */
  hold: (id: string, owner: string, held: WatchHold | null) => Promise<void>;
  /** Lets the turns of an owner's watch use what its trigger allows; `null` when there is none. */
  allow: (id: string, owner: string, now?: Date) => Promise<Watch | null>;
  /** Ends an owner's watch; `false` when the owner had none by that id. */
  remove: (id: string, owner: string) => Promise<boolean>;
  /** Ends the watches the `subscribe` tool made under one of an owner's subscriptions. */
  end: (subscription: string, owner: string) => Promise<void>;
  /** Ends the watch an owner's conversation holds on an item; `false` when there was none. */
  drop: (owner: string, conversationId: string, item: string) => Promise<boolean>;
  /**
   * The watches on a connection that follow any of the items and have not ended. It reads the
   * connection's own tenant whatever scope the caller is in, as a delivery arrives before any
   * tenant is in scope.
   */
  following: (
    connection: Pick<Connection, 'id' | 'tenantId'>,
    items: readonly string[],
    now?: Date,
  ) => Promise<Watch[]>;
  /**
   * How many watches on a connection have not ended, every owner's. Like `following`, it reads
   * the connection's own tenant whatever scope the caller is in.
   */
  count: (connection: Pick<Connection, 'id' | 'tenantId'>, now?: Date) => Promise<number>;
  /**
   * The labels of the watches on a connection that have not ended, such as `owner/repo#123`:
   * where a token connection's webhooks must keep delivering. Like `count`, it reads the
   * connection's own tenant whatever scope the caller is in.
   */
  labels: (connection: Pick<Connection, 'id' | 'tenantId'>, now?: Date) => Promise<string[]>;
  /**
   * Claims a group key (the draft's `item`) for a subscription that groups its runs: at most
   * one claim on a key per subscription has not ended, on any server, so two events with a new
   * key arriving together start one conversation. A claim that has ended is replaced. Like
   * `following`, it writes in the draft's own tenant whatever scope the caller is in.
   */
  claim: (draft: WatchClaimDraft, ttlMs: number, now?: Date) => Promise<WatchClaim>;
  /**
   * Marks a claim's start as queued. A claim is pending from when it is made until then, and a
   * turn continuing its conversation meanwhile is queued apart from the start, which it could
   * otherwise come before and hold back. Writes whatever scope the caller is in, like `claim`.
   */
  publish: (id: string) => Promise<void>;
  /**
   * Gives up a claim whose start was never queued, so the next event with its key claims
   * afresh. A published claim is never removed here. Writes whatever scope the caller is in.
   */
  release: (id: string) => Promise<void>;
};

function view(row: WatchRecord): Watch {
  return {
    id: row.id,
    user: String(row.user),
    ...(row.tenantId != null && { tenantId: row.tenantId }),
    conversationId: row.conversationId,
    agentId: row.agentId,
    subscription: row.subscription,
    connection: row.connection,
    item: row.item,
    label: row.label,
    ...(row.url != null && { url: row.url }),
    ...(row.origin != null && { origin: row.origin }),
    ...(row.pending === true && { pending: true }),
    ...(row.madeBy != null && { madeBy: row.madeBy }),
    ...(row.instructions != null && { instructions: row.instructions }),
    ...(row.events != null && { events: row.events }),
    ...(row.tools === false && { tools: false }),
    ...(row.bots === true && { bots: true }),
    ...(row.needs != null && { needs: row.needs }),
    ...(row.held != null && { held: row.held }),
    createdAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
  };
}

/** True for a write refused by a unique index. */
function duplicate(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 11000;
}

export function createWatches(mongoose: typeof import('mongoose')): Watches {
  const Model = createAgentEventWatchModel(mongoose);
  const Subscriptions = createAgentEventSubscriptionModel(mongoose);
  const indexed = createChannelIndexGate(() => [Model]);

  async function grantStands(
    owner: string,
    draft: WatchDraft,
    revision: string,
    now: Date,
  ): Promise<boolean> {
    const row = await Subscriptions.findOne(
      {
        id: draft.subscription,
        user: owner,
        agentId: draft.agentId,
        enabled: true,
        watch: true,
        'grant.revision': revision,
        'grant.revokedAtMs': null,
      },
      { revision: 1, grant: 1 },
    )
      .read('primary')
      .lean<Pick<SubscriptionRecord, 'revision' | 'grant'>>();
    if (row?.grant == null || row.grant.scheduleRevision !== row.revision) return false;
    const { revoked, expiresAtMs } = grantLifetime(row.grant);
    return !revoked && expiresAtMs > now.getTime();
  }

  /**
   * An owner's watch on one item in one conversation, renewed to last from `now`. It takes the
   * binding the caller just checked: the subscription, connection and agent that allow it now,
   * which can differ from the ones that allowed it first.
   *
   * A group's claim on the item, renewed under its own subscription, is renewed in place and
   * stays the claim. Renewed under another, it becomes that subscription's watch like any other,
   * no longer a claim: the agent asked to follow the item here through that subscription, and a
   * claim moved to it could collide with the claim it holds elsewhere. Its own subscription has
   * then given the item up, and its next event about it claims afresh.
   *
   * A watch the `subscribe` tool makes says what reaches the chat, which a claim does not, so
   * it takes a claim's place under the same subscription too. Renewed any other way, a watch
   * that tool made stays its own, with the access check that goes with it.
   */
  async function renew(owner: string, draft: WatchDraft, expiresAt: Date, now: Date) {
    const mine = {
      user: owner,
      conversationId: draft.conversationId,
      item: draft.item,
      expiresAt: { $gt: now },
    };
    const { madeBy, instructions, events, tools, bots, needs } = draft;
    if (madeBy == null) {
      const claimed = await Model.findOneAndUpdate(
        { ...mine, origin: { $type: 'string' as const }, subscription: draft.subscription },
        { $set: { expiresAt } },
        { returnDocument: 'after' },
      ).lean<WatchRecord>();
      if (claimed != null) return claimed;
    }
    return Model.findOneAndUpdate(
      mine,
      {
        $set: {
          expiresAt,
          agentId: draft.agentId,
          subscription: draft.subscription,
          connection: draft.connection,
          label: draft.label,
          ...(draft.url != null && { url: draft.url }),
          ...(madeBy != null && { madeBy }),
          ...(instructions != null && { instructions }),
          ...(events != null && { events }),
          ...(tools === false && { tools }),
          ...(bots === true && { bots }),
          ...(needs != null && { needs }),
        },
        $unset: {
          origin: 1,
          pending: 1,
          ...(tools === true && { tools: 1 }),
          ...(bots === false && { bots: 1 }),
          ...(needs === null && { needs: 1 }),
          ...(madeBy != null && {
            held: 1,
            ...(instructions == null && { instructions: 1 }),
            ...(events == null && { events: 1 }),
          }),
        },
      },
      { returnDocument: 'after' },
    ).lean<WatchRecord>();
  }

  async function add(owner: string, draft: WatchDraft, bounds: WatchBounds): Promise<WatchAdd> {
    await indexed();
    const now = bounds.now ?? new Date();
    const expiresAt = new Date(now.getTime() + bounds.ttlMs);
    const { grantRevision } = bounds;
    const stale: WatchAdd = { ok: false, error: { code: 'access_changed' } };
    const stands = () =>
      grantRevision == null || grantStands(owner, draft, grantRevision, bounds.now ?? new Date());
    if (!(await stands())) return stale;
    const renewed = await renew(owner, draft, expiresAt, now);
    if (renewed != null) return { ok: true, value: view(renewed), created: false };
    // Ended watches the TTL monitor has not removed yet still hold their item and place.
    await Model.deleteMany({
      user: owner,
      conversationId: draft.conversationId,
      expiresAt: { $lte: now },
    });
    const limit: WatchAdd = { ok: false, error: { code: 'limit' } };
    // Each try takes a free place; the unique place index refuses a second taker, so two
    // calls on any servers cannot both take the last one. A lost place is read again.
    for (let attempt = 0; attempt <= bounds.max; attempt++) {
      const held = await Model.find(
        { user: owner, conversationId: draft.conversationId },
        { slot: 1 },
      ).lean<Array<Pick<WatchRecord, 'slot'>>>();
      if (held.length >= bounds.max) return limit;
      const taken = new Set(held.map((row) => row.slot));
      let slot = 0;
      while (taken.has(slot)) slot += 1;
      if (slot >= bounds.max) return limit;
      if (!(await stands())) return stale;
      try {
        const doc = await Model.create({
          id: `watch_${randomUUID()}`,
          user: owner,
          conversationId: draft.conversationId,
          agentId: draft.agentId,
          subscription: draft.subscription,
          connection: draft.connection,
          item: draft.item,
          slot,
          label: draft.label,
          ...(draft.url != null && { url: draft.url }),
          madeBy: draft.madeBy,
          instructions: draft.instructions,
          events: draft.events,
          ...(draft.tools === false && { tools: false }),
          ...(draft.bots === true && { bots: true }),
          ...(draft.needs != null && { needs: draft.needs }),
          expiresAt,
        });
        if (!(await stands())) {
          await Model.deleteOne({ id: doc.id, user: owner });
          return stale;
        }
        return { ok: true, value: view(doc.toObject()), created: true };
      } catch (error) {
        if (!duplicate(error)) throw error;
        // Another call made the same watch first: this one renews it instead. Otherwise it
        // took the same place, and the places are read again.
        if (!(await stands())) return stale;
        const raced = await renew(owner, draft, expiresAt, now);
        if (raced != null) return { ok: true, value: view(raced), created: false };
      }
    }
    return limit;
  }

  async function get(id: string, owner: string, now = new Date()): Promise<Watch | null> {
    const row = await Model.findOne({
      id,
      user: owner,
      expiresAt: { $gt: now },
    }).lean<WatchRecord>();
    return row == null ? null : view(row);
  }

  async function list(owner: string, conversationId: string, now = new Date()): Promise<Watch[]> {
    const rows = await Model.find({ user: owner, conversationId, expiresAt: { $gt: now } })
      .sort({ createdAt: 1 })
      .lean<WatchRecord[]>();
    return rows.map(view);
  }

  async function under(
    subscription: string,
    owner: string,
    limit: number,
    now = new Date(),
  ): Promise<Watch[]> {
    const rows = await Model.find({ user: owner, subscription, expiresAt: { $gt: now } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean<WatchRecord[]>();
    return rows.map(view);
  }

  async function hold(id: string, owner: string, held: WatchHold | null): Promise<void> {
    await Model.updateOne(
      { id, user: owner, madeBy: 'agent' },
      held == null ? { $unset: { held: 1 } } : { $set: { held } },
    );
  }

  async function allow(id: string, owner: string, now = new Date()): Promise<Watch | null> {
    const row = await Model.findOneAndUpdate(
      { id, user: owner, expiresAt: { $gt: now } },
      { $unset: { tools: 1 } },
      { returnDocument: 'after' },
    ).lean<WatchRecord>();
    return row == null ? null : view(row);
  }

  async function remove(id: string, owner: string): Promise<boolean> {
    const { deletedCount } = await Model.deleteOne({ id, user: owner });
    return deletedCount === 1;
  }

  async function end(subscription: string, owner: string): Promise<void> {
    await Model.deleteMany({ user: owner, subscription, madeBy: 'agent' });
  }

  async function drop(owner: string, conversationId: string, item: string): Promise<boolean> {
    const { deletedCount } = await Model.deleteOne({ user: owner, conversationId, item });
    return deletedCount === 1;
  }

  async function following(
    connection: Pick<Connection, 'id' | 'tenantId'>,
    items: readonly string[],
    now = new Date(),
  ): Promise<Watch[]> {
    if (items.length === 0) return [];
    // The caller's scope is set aside and the connection's tenant is named in the filter. A
    // connection with no tenant reads only rows with none, not every tenant's.
    return runAsSystem(async () => {
      const rows = await Model.find({
        connection: connection.id,
        item: { $in: [...items] },
        expiresAt: { $gt: now },
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Watch following')),
      }).lean<WatchRecord[]>();
      return rows.map(view);
    });
  }

  async function labels(
    connection: Pick<Connection, 'id' | 'tenantId'>,
    now = new Date(),
  ): Promise<string[]> {
    return runAsSystem(async () => {
      const found = await Model.distinct('label', {
        connection: connection.id,
        expiresAt: { $gt: now },
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Watch labels')),
      });
      return found.filter((label): label is string => typeof label === 'string');
    });
  }

  async function count(
    connection: Pick<Connection, 'id' | 'tenantId'>,
    now = new Date(),
  ): Promise<number> {
    return runAsSystem(() =>
      Model.countDocuments({
        connection: connection.id,
        expiresAt: { $gt: now },
        ...(connection.tenantId
          ? { tenantId: connection.tenantId }
          : tenantPartitionFilter('Watch count')),
      }),
    );
  }

  async function claim(
    draft: WatchClaimDraft,
    ttlMs: number,
    now = new Date(),
  ): Promise<WatchClaim> {
    await indexed();
    // The write names its tenant itself: a delivery arrives before any tenant is in scope, so
    // the filter of a tenantless claim is made inside the system scope too, as `following`'s is.
    return runAsSystem(async () => {
      const held = {
        subscription: draft.subscription,
        item: draft.item,
        origin: { $type: 'string' as const },
        ...(draft.tenantId ? { tenantId: draft.tenantId } : tenantPartitionFilter('Watch claim')),
      };
      // Two tries: the second follows the removal of a claim that had ended but that the TTL
      // monitor had not removed yet, which still held the item.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const doc = await Model.create({
            id: `watch_${randomUUID()}`,
            user: draft.user,
            ...(draft.tenantId != null && { tenantId: draft.tenantId }),
            conversationId: draft.conversationId,
            agentId: draft.agentId,
            subscription: draft.subscription,
            connection: draft.connection,
            item: draft.item,
            // The conversation is new, so it holds no other watch yet.
            slot: 0,
            label: draft.label,
            ...(draft.url != null && { url: draft.url }),
            origin: draft.origin,
            // Until its start is queued: see `publish`.
            pending: true,
            expiresAt: new Date(now.getTime() + ttlMs),
          });
          return { won: true, value: view(doc.toObject()) };
        } catch (error) {
          if (!duplicate(error)) throw error;
        }
        const existing = await Model.findOne(held).lean<WatchRecord>();
        if (existing != null && existing.expiresAt > now) {
          return { won: false, value: view(existing) };
        }
        if (existing != null) {
          await Model.deleteOne({ id: existing.id, expiresAt: { $lte: now } });
        }
      }
      throw new Error('An item could not be claimed for a subscription');
    });
  }

  // Each query runs inside the system scope: a Mongoose query is lazy, and one returned from
  // the callback would run only once awaited outside it, under no tenant.
  async function publish(id: string): Promise<void> {
    await runAsSystem(async () => {
      await Model.updateOne({ id, pending: true }, { $unset: { pending: 1 } }).exec();
    });
  }

  async function release(id: string): Promise<void> {
    await runAsSystem(async () => {
      await Model.deleteOne({ id, pending: true }).exec();
    });
  }

  return {
    add,
    get,
    list,
    under,
    hold,
    allow,
    remove,
    end,
    drop,
    following,
    count,
    labels,
    claim,
    publish,
    release,
  };
}
