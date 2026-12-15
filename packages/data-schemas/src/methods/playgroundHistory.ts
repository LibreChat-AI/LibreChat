import { createHash } from 'node:crypto';
import type { Model } from 'mongoose';
import type { IConversation, IMessage, ISharedLink } from '~/types';
import type { StagedTurn } from './playgroundStage';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { playgroundPublication } from './playgroundPublication';
import { historyLeaseKey, LEASE_TTL_MS } from '~/utils/lease';
import { FixedScheduleConflict } from './fixedSchedule';
import { retainSharedParents } from './shareParents';
import { playgroundStage } from './playgroundStage';
import { playgroundRows } from './playgroundRows';

function requestDigest(turn: StagedTurn): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        turn.action,
        turn.target,
        turn.base,
        turn.role,
        turn.text,
        turn.endpoint,
        turn.model,
        turn.sender,
        turn.iconURL,
      ]),
    )
    .digest('hex');
}

type Scope = { conversationId: string; user: string };
type Result = { messageId: string } | { code: 'playground_stale' };
export type PublicationView = Pick<
  IConversation,
  'messageHistoryRevision' | 'playgroundPublication' | 'playgroundSequence'
>;
export type RowWitness = {
  sequence: number;
  pending: boolean;
  parallel?: boolean;
  observed?: boolean;
};
export type PublicationRead = {
  enabled?: boolean;
  ownership?: Promise<PublicationView | null>;
};
export interface PlaygroundHistory {
  /** `admit` applies what only an accepted turn may change, after the last refusal check. */
  write(
    scope: Scope,
    turn: StagedTurn,
    guard: (children: string[]) => Promise<void>,
    admit?: () => Promise<void>,
  ): Promise<Result>;
  read<T>(
    scope: Scope,
    load: (witness?: RowWitness) => Promise<T>,
    options?: PublicationRead,
  ): Promise<T>;
  readMessage<T extends Pick<IMessage, 'conversationId'>>(
    identity: { user: string; messageId: string },
    load: (witness?: RowWitness) => Promise<T | null>,
  ): Promise<T | null>;
  repair(limit: number): Promise<number>;
}

export class PlaygroundHistoryBusy extends Error {}

/**
 * A stale writer must have no visible effects. Staging is private to its token,
 * one lease-checked conversation update publishes it, and materialization
 * matches the committed token on each target, including shares and recovery.
 * Histories proven untouched by existing projections keep their ordinary reads.
 * Other readers compare publication state across the row read and retry on
 * change before reporting a busy history.
 */
export function playgroundHistory(
  Conversation: Model<IConversation>,
  Message: Model<IMessage>,
  guardFixedSchedule = false,
): PlaygroundHistory {
  const shares = Message.db.models.SharedLink as Model<ISharedLink>;
  const stage = playgroundStage(Message.db);
  const rows = playgroundRows(Message);
  const publication = playgroundPublication(Conversation, undefined, guardFixedSchedule);
  const state = (scope: Scope, includeHold = false) =>
    Conversation.findOne(scope)
      .select(
        'messageHistoryRevision +playgroundPublication +playgroundReceipt +playgroundSequence' +
          (includeHold ? ' +fixedScheduleHold' : ''),
      )
      .lean();

  async function finish(scope: Scope, operation: string, turn: StagedTurn) {
    // A published edit already won admission; reads and repair must finish it.
    // Fixed-schedule acquisition excludes the publication until it is released.
    // Existing public branches must be pinned before private child edges move.
    const pending = { ...scope, 'playgroundSnapshot.operation': operation };
    const snapshots = await shares.find(pending).select('+playgroundSnapshot').lean();
    for (const link of snapshots) {
      if (!link.playgroundSnapshot) continue;
      await shares.updateOne(
        { ...pending, _id: link._id },
        {
          $set: { publicParents: link.playgroundSnapshot.parents },
          $unset: { playgroundSnapshot: 1 },
          $inc: { __v: 1 },
        },
        { timestamps: false },
      );
    }
    if (!(await rows.materialize(scope, operation, turn))) {
      // A retention cleanup can remove a reserved row. Preserve surviving
      // edges and finish the operation without recreating expired content.
      await abandon(scope, operation, turn);
      await stage.expire(scope, operation);
      return false;
    }
    if (turn.action === 'insert') {
      const attached = await Conversation.updateOne(
        {
          ...scope,
          messageHistoryRevision: operation,
          'playgroundPublication.operation': operation,
        },
        { $addToSet: { messages: turn.rowId } },
        { timestamps: false },
      );
      if (!attached.matchedCount && !(await Conversation.exists(scope))) {
        await Message.deleteOne({ ...scope, _id: turn.rowId, playgroundOrigin: true });
        return false;
      }
    }
    await stage.expire(scope, operation);
    return true;
  }

  async function write(
    scope: Scope,
    turn: StagedTurn,
    guard: (children: string[]) => Promise<void>,
    admit?: () => Promise<void>,
  ): Promise<Result> {
    let current = await state(scope, guardFixedSchedule);
    const active = current?.playgroundPublication;
    if (active && active.until <= new Date()) {
      const ticket = await publication.takeover(scope, active.operation, active.published);
      if (ticket) {
        await recover(scope, active.operation, active.published, ticket.sequence);
        await publication.release(scope, ticket, active.published);
      }
      current = await state(scope, guardFixedSchedule);
    }
    const receipt = current?.playgroundReceipt;
    if (receipt?.requestId === turn.requestId) {
      if (
        receipt.base !== turn.base ||
        receipt.action !== turn.action ||
        receipt.target !== turn.target ||
        (receipt.digest != null && receipt.digest !== requestDigest(turn))
      )
        return { code: 'playground_stale' };
      const saved = await read(scope, () =>
        Message.findOne({ ...scope, messageId: receipt.messageId, playgroundOrigin: true })
          .select('text isCreatedByUser endpoint model sender iconURL')
          .lean()
          .exec(),
      );
      // A receipt predating digests can only be verified against its surviving row.
      const legacyMatch =
        saved?.text === turn.text &&
        saved.isCreatedByUser === (turn.role === 'user') &&
        (turn.action === 'correct' ||
          ((saved.endpoint ?? null) === (turn.endpoint ?? null) &&
            (turn.role === 'user' ||
              ((saved.model ?? null) === (turn.model ?? null) &&
                saved.sender === (turn.sender ?? 'Assistant') &&
                (saved.iconURL ?? null) === (turn.iconURL ?? null)))));
      return saved && (receipt.digest != null || legacyMatch)
        ? { messageId: receipt.messageId }
        : { code: 'playground_stale' };
    }
    if (guardFixedSchedule && current?.fixedScheduleHold != null) throw new FixedScheduleConflict();
    if (
      !current ||
      (current.messageHistoryRevision ?? null) !== turn.base ||
      current.playgroundPublication
    )
      return { code: 'playground_stale' };
    if (
      turn.action === 'insert' &&
      (await Message.exists({ user: scope.user, messageId: turn.messageId }))
    )
      return { code: 'playground_stale' };
    const operation = await stage.prepare(scope, turn);
    const ticket = await publication.claim(scope, turn.base, operation);
    if (!ticket) return { code: 'playground_stale' };
    try {
      if (!(await stage.retain(scope, operation, ticket.owner, turn.expiredAt)))
        throw new PlaygroundHistoryBusy();
      if (
        !(await rows.reserve(
          scope,
          operation,
          turn,
          ticket.sequence,
          new Date(Date.now() + LEASE_TTL_MS),
        ))
      )
        throw new PlaygroundHistoryBusy();
      if (!(await publication.renew(scope, ticket))) throw new PlaygroundHistoryBusy();
      // A delayed share refresh or compaction save must compare a token that
      // predates the new eligibility scan. Readers of existing shares use their
      // fixed membership throughout preparation.
      const checkpoint = {
        'checkpointReservation.scope': historyLeaseKey(scope.user, scope.conversationId),
      };
      const tokens = await Message.distinct('checkpointReservation.token', checkpoint);
      if (!(await publication.renew(scope, ticket))) throw new PlaygroundHistoryBusy();
      await Promise.all([
        shares.updateMany(
          {
            ...scope,
            $or: [{ playgroundFence: null }, { playgroundFence: { $lt: ticket.sequence } }],
          },
          { $set: { playgroundFence: ticket.sequence }, $inc: { __v: 1 } },
          { timestamps: false },
        ),
        withoutMeiliIndexing(
          Message.updateMany(
            { ...checkpoint, 'checkpointReservation.token': { $in: tokens } },
            { $unset: { checkpointReservation: 1 } },
            { timestamps: false },
          ),
        ),
      ]);
      await guard(turn.action === 'insert' ? await rows.children(scope, operation) : []);
      if (turn.action === 'insert') {
        const children = await Message.find({ ...scope, playgroundEdge: operation })
          .select('messageId')
          .lean();
        const byId = new Map(children.map((child) => [String(child._id), child.messageId]));
        const links = await shares
          .find({ ...scope, messages: { $in: children.map((child) => child._id) } })
          .select('messages publicParents __v')
          .lean();
        for (const link of links) {
          const edges = (link.messages ?? []).flatMap((id) => {
            const messageId = byId.get(String(id));
            return messageId ? [{ messageId, parentMessageId: turn.target }] : [];
          });
          const saved = await shares.updateOne(
            { ...scope, _id: link._id, __v: link.__v, playgroundFence: ticket.sequence },
            {
              $set: {
                playgroundSnapshot: {
                  operation,
                  parents: retainSharedParents(link.publicParents ?? [], edges),
                },
              },
              $inc: { __v: 1 },
            },
            { timestamps: false },
          );
          if (!saved.matchedCount) throw new PlaygroundHistoryBusy();
        }
      }
      if (!(await rows.pin(operation, turn))) throw new PlaygroundHistoryBusy();
      if (admit) {
        if (!(await publication.renew(scope, ticket))) throw new PlaygroundHistoryBusy();
        // Converting a long chat can outlast one claim. Publishing still checks the owner.
        const heartbeat = setInterval(
          () => void publication.renew(scope, ticket).catch(() => undefined),
          LEASE_TTL_MS / 3,
        );
        try {
          await admit();
        } finally {
          clearInterval(heartbeat);
        }
      }
      const committed = await publication.publish(scope, ticket, turn.base, {
        action: turn.action,
        target: turn.target,
        requestId: turn.requestId,
        digest: requestDigest(turn),
        messageId: turn.messageId,
        base: turn.base,
      });
      if (!committed) throw new PlaygroundHistoryBusy();
    } catch (error) {
      // A network failure during publish can have an ambiguous outcome.
      // Only a writer whose revision is still unpublished may abandon it.
      if (await publication.renew(scope, ticket, false)) {
        await abandon(scope, operation, turn);
        await stage.expire(scope, operation);
        if (await publication.release(scope, ticket, false))
          await stage.discard(scope, operation, ticket.owner);
      }
      throw error;
    }
    const saved = await finish(scope, operation, turn);
    if (await publication.release(scope, ticket, true))
      await stage.discard(scope, operation, ticket.owner);
    return saved ? { messageId: turn.messageId } : { code: 'playground_stale' };
  }

  async function read<T>(
    scope: Scope,
    load: (witness?: RowWitness) => Promise<T>,
    options?: PublicationRead,
  ): Promise<T> {
    let before: PublicationView | null;
    if (options && !options.enabled) {
      const witness: RowWitness = { sequence: 0, pending: false, parallel: true };
      const value = await load(witness);
      const owner = await options.ownership;
      if (
        !owner?.playgroundPublication &&
        !owner?.playgroundSequence &&
        !witness.pending &&
        !witness.sequence
      )
        return value;
      // The ownership projection raced the cursor. Start the fence after both finish.
      before = await state(scope);
    } else {
      before = options?.ownership ? await options.ownership : await state(scope);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const active = before?.playgroundPublication;
      if (active?.published) {
        const turn = await stage.read(scope, active.operation);
        if (turn) await finish(scope, active.operation, turn);
      }
      const witness = { sequence: 0, pending: false };
      const value = await load(witness);
      if (
        options?.enabled &&
        !active &&
        !before?.playgroundSequence &&
        !witness.sequence &&
        !witness.pending
      )
        return value;
      const after = await state(scope);
      if (
        before?.messageHistoryRevision === after?.messageHistoryRevision &&
        before?.playgroundSequence === after?.playgroundSequence &&
        active?.operation === after?.playgroundPublication?.operation &&
        active?.published === after?.playgroundPublication?.published &&
        (before == null) === (after == null)
      )
        return value;
      before = after;
    }
    throw new PlaygroundHistoryBusy();
  }

  async function abandon(scope: Scope, operation: string, turn: StagedTurn) {
    await rows.abandon(scope, operation, turn);
    await shares.updateMany(
      { ...scope, 'playgroundSnapshot.operation': operation },
      { $unset: { playgroundSnapshot: 1 } },
      { timestamps: false },
    );
  }

  async function recover(scope: Scope, operation: string, published: boolean, sequence: number) {
    await shares.updateMany(scope, { $max: { playgroundFence: sequence } }, { timestamps: false });
    const turn = await stage.read(scope, operation);
    if (!turn) return;
    if (published) await finish(scope, operation, turn);
    else {
      await withoutMeiliIndexing(
        Message.updateMany(
          turn.action === 'insert'
            ? { ...scope, parentMessageId: turn.target }
            : { ...scope, _id: turn.rowId },
          { $max: { playgroundSequence: sequence } },
          { timestamps: false },
        ),
      );
      await abandon(scope, operation, turn);
      await stage.expire(scope, operation);
    }
  }

  async function repair(limit: number) {
    const repaired = await publication.repair(limit, (scope, ticket, published) =>
      recover(scope, ticket.operation, published, ticket.sequence),
    );
    await stage.visitOrphans(limit, async (scope, operation, turn) => {
      const conversation = await state(scope);
      if (conversation?.playgroundPublication?.operation === operation) return false;
      if (!conversation && turn.action === 'insert')
        await Message.deleteOne({ ...scope, _id: turn.rowId, playgroundOrigin: true });
      await abandon(scope, operation, turn);
      return true;
    });
    return repaired;
  }
  async function readMessage<T extends Pick<IMessage, 'conversationId'>>(
    identity: { user: string; messageId: string },
    load: (witness?: RowWitness) => Promise<T | null>,
  ) {
    const witness: RowWitness = { sequence: 0, pending: false };
    const row = await load(witness);
    if (row && witness.observed && !witness.sequence && !witness.pending) return row;
    const current = await Conversation.findOne(
      row?.conversationId
        ? { user: identity.user, conversationId: row.conversationId }
        : {
            user: identity.user,
            'playgroundReceipt.messageId': identity.messageId,
            // The receipt index is partial on this predicate; a settled publication has a row.
            'playgroundPublication.published': true,
          },
    )
      .select('conversationId messageHistoryRevision +playgroundPublication +playgroundSequence')
      .lean();
    if (!current) {
      if (row) return null;
      // A newer publication may have replaced the receipt after the requested row materialized.
      const materialized = await load();
      return materialized
        ? read({ user: identity.user, conversationId: materialized.conversationId }, load)
        : null;
    }
    if (row && !current.playgroundSequence && !current.playgroundPublication) return row;
    return read({ user: identity.user, conversationId: current.conversationId }, load, {
      enabled: true,
      ownership: Promise.resolve(current),
    });
  }
  return { write, read, readMessage, repair };
}
