import type { Model } from 'mongoose';
import type { IConversation, IMessage, ISharedLink } from '~/types';
import type { StagedTurn } from './playgroundStage';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { playgroundPublication } from './playgroundPublication';
import { historyLeaseKey, LEASE_TTL_MS } from '~/utils/lease';
import { playgroundStage } from './playgroundStage';
import { playgroundRows } from './playgroundRows';

type Scope = { conversationId: string; user: string };
type Result = { messageId: string } | { code: 'playground_stale' };
export interface PlaygroundHistory {
  write(
    scope: Scope,
    turn: StagedTurn,
    guard: (children: string[]) => Promise<void>,
  ): Promise<Result>;
  read<T>(scope: Scope, load: () => Promise<T>): Promise<T>;
  repair(limit: number): Promise<number>;
}

export class PlaygroundHistoryBusy extends Error {}

/** The physical row and child updates can be repeated after publication. A
 * history reader that crosses publication reloads from the committed revision,
 * including on standalone Mongo where reads cannot request a transaction. */
export function playgroundHistory(
  Conversation: Model<IConversation>,
  Message: Model<IMessage>,
): PlaygroundHistory {
  const stage = playgroundStage(Message.db);
  const rows = playgroundRows(Message);
  const publication = playgroundPublication(Conversation);
  const state = (scope: Scope) =>
    Conversation.findOne(scope)
      .select('messageHistoryRevision +playgroundPublication +playgroundReceipt')
      .lean();

  async function finish(scope: Scope, operation: string, turn: StagedTurn) {
    if (!(await rows.materialize(scope, operation, turn))) {
      throw new PlaygroundHistoryBusy('The published playground turn is unavailable');
    }
    if (turn.action === 'insert') {
      await Conversation.updateOne(
        {
          ...scope,
          messageHistoryRevision: operation,
          'playgroundPublication.operation': operation,
        },
        { $addToSet: { messages: turn.rowId } },
        { timestamps: false },
      );
    }
    await stage.expire(scope, operation);
  }

  async function write(
    scope: Scope,
    turn: StagedTurn,
    guard: (children: string[]) => Promise<void>,
  ): Promise<Result> {
    const current = await state(scope);
    const receipt = current?.playgroundReceipt;
    if (receipt?.requestId === turn.requestId) {
      if (
        receipt.base !== turn.base ||
        receipt.action !== turn.action ||
        receipt.target !== turn.target
      )
        return { code: 'playground_stale' };
      const saved = await read(scope, () =>
        Message.findOne({ ...scope, messageId: receipt.messageId, playgroundOrigin: true })
          .select('text isCreatedByUser')
          .lean()
          .exec(),
      );
      return saved?.text === turn.text && saved.isCreatedByUser === (turn.role === 'user')
        ? { messageId: receipt.messageId }
        : { code: 'playground_stale' };
    }
    if (
      !current ||
      (current.messageHistoryRevision ?? null) !== turn.base ||
      current.playgroundPublication
    )
      return { code: 'playground_stale' };
    const operation = await stage.prepare(scope, turn);
    const ticket = await publication.claim(scope, turn.base, operation);
    if (!ticket) return { code: 'playground_stale' };
    if (!(await stage.retain(scope, operation, ticket.owner))) throw new PlaygroundHistoryBusy();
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
    const shares = Message.db.models.SharedLink as Model<ISharedLink>;
    await Promise.all([
      shares.updateMany(scope, { $inc: { __v: 1 } }, { timestamps: false }),
      withoutMeiliIndexing(
        Message.updateMany(
          { 'checkpointReservation.scope': historyLeaseKey(scope.user, scope.conversationId) },
          { $unset: { checkpointReservation: 1 } },
          { timestamps: false },
        ),
      ),
    ]);
    await guard(turn.action === 'insert' ? await rows.children(scope, operation) : []);
    if (!(await rows.pin(operation, turn))) throw new PlaygroundHistoryBusy();
    const committed = await publication.publish(scope, ticket, turn.base, {
      action: turn.action,
      target: turn.target,
      requestId: turn.requestId,
      messageId: turn.messageId,
      base: turn.base,
    });
    if (!committed) throw new PlaygroundHistoryBusy();
    await finish(scope, operation, turn);
    if (await publication.release(scope, ticket, true))
      await stage.discard(scope, operation, ticket.owner);
    return { messageId: turn.messageId };
  }

  async function read<T>(scope: Scope, load: () => Promise<T>): Promise<T> {
    let before = await state(scope);
    for (let attempt = 0; attempt < 2; attempt++) {
      const active = before?.playgroundPublication;
      if (active?.published) {
        const turn = await stage.read(scope, active.operation);
        if (turn) await finish(scope, active.operation, turn);
      }
      const value = await load();
      const after = await state(scope);
      if (
        before?.messageHistoryRevision === after?.messageHistoryRevision &&
        (before == null) === (after == null)
      )
        return value;
      before = after;
    }
    throw new PlaygroundHistoryBusy();
  }

  async function repair(limit: number) {
    return publication.repair(limit, async (scope, ticket, published) => {
      const turn = await stage.read(scope, ticket.operation);
      if (!turn) return;
      if (published) await finish(scope, ticket.operation, turn);
      else {
        await rows.abandon(scope, ticket.operation, turn);
        await stage.expire(scope, ticket.operation);
      }
    });
  }
  return { write, read, repair };
}
