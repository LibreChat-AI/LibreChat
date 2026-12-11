import type { Model } from 'mongoose';
import type { StagedTurn } from './playgroundStage';
import type { IMessage } from '~/types';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';

type Scope = { user: string; conversationId: string };

interface Rows {
  reserve(
    scope: Scope,
    operation: string,
    turn: StagedTurn,
    sequence: number,
    until: Date,
  ): Promise<boolean>;
  pin(operation: string, turn: StagedTurn): Promise<boolean>;
  children(scope: Scope, operation: string): Promise<string[]>;
  materialize(
    scope: Scope,
    operation: string,
    turn: StagedTurn,
    insightsAgentId?: string,
  ): Promise<boolean>;
  abandon(scope: Scope, operation: string, turn: StagedTurn): Promise<void>;
}

/** Reserve each affected edge without changing its public parent. Final writes
 * compare the reservation so a delayed helper cannot revive a deleted message,
 * undo a later edit or move a child that has since changed parent. */
export function playgroundRows(Message: Model<IMessage>): Rows {
  async function reserve(
    scope: Scope,
    operation: string,
    turn: StagedTurn,
    sequence: number,
    until: Date,
  ) {
    const older = {
      $or: [{ playgroundSequence: null }, { playgroundSequence: { $lt: sequence } }],
    };
    if (turn.action === 'correct') {
      const result = await withoutMeiliIndexing(
        Message.updateOne(
          {
            ...scope,
            _id: turn.rowId,
            messageId: turn.messageId,
            playgroundOrigin: true,
            ...older,
          },
          { $set: { playgroundTurn: operation, playgroundSequence: sequence } },
          { timestamps: false },
        ),
      );
      return result.matchedCount === 1;
    }
    await withoutMeiliIndexing(
      Message.updateOne(
        { _id: turn.rowId, messageId: operation },
        {
          $setOnInsert: {
            messageId: operation,
            playgroundTurn: operation,
            playgroundSequence: sequence,
            isTemporary: true,
            expiredAt: until,
            createdAt: new Date(),
          },
        },
        { upsert: true, timestamps: false },
      ),
    );
    await withoutMeiliIndexing(
      Message.updateMany(
        { ...scope, parentMessageId: turn.target, ...older },
        { $set: { playgroundEdge: operation, playgroundSequence: sequence } },
        { timestamps: false },
      ),
    );
    return !(await Message.exists({
      ...scope,
      parentMessageId: turn.target,
      playgroundEdge: { $nin: [null, operation] },
    }));
  }
  async function pin(operation: string, turn: StagedTurn) {
    if (turn.action === 'correct') return true;
    return (
      (
        await withoutMeiliIndexing(
          Message.updateOne(
            {
              _id: turn.rowId,
              messageId: operation,
              playgroundTurn: operation,
              expiredAt: { $gt: new Date() },
            },
            { $set: { expiredAt: turn.expiredAt ?? null } },
            { timestamps: false },
          ),
        )
      ).matchedCount === 1
    );
  }
  async function children(scope: Scope, operation: string) {
    return Message.distinct('messageId', { ...scope, playgroundEdge: operation });
  }
  async function materialize(
    scope: Scope,
    operation: string,
    turn: StagedTurn,
    insightsAgentId?: string,
  ) {
    const insert = turn.action === 'insert';
    const user = turn.role === 'user';
    // Legacy correction requests carry no author. Preserve a named assistant on text-only edits.
    const previous =
      !insert && !user
        ? await Message.findOne({ ...scope, _id: turn.rowId, playgroundTurn: operation })
            .select('sender isCreatedByUser')
            .lean()
        : null;
    const assistant = insert ? turn.sender : !previous?.isCreatedByUser && previous?.sender;
    const fields = {
      text: turn.text,
      sender: user ? 'User' : assistant || 'Assistant',
      isCreatedByUser: turn.role === 'user',
      isUserSubmitted: true,
      tokenCount: turn.tokenCount,
    };
    const result = await Message.findOneAndUpdate(
      {
        _id: turn.rowId,
        playgroundTurn: operation,
        ...(insert
          ? { messageId: operation }
          : { ...scope, messageId: turn.messageId, playgroundOrigin: true }),
      },
      {
        $set: {
          ...fields,
          ...(insert && {
            ...scope,
            messageId: turn.messageId,
            parentMessageId: turn.target,
            endpoint: turn.endpoint,
            ...(turn.role === 'assistant' && { model: turn.model, iconURL: turn.iconURL }),
            expiredAt: turn.expiredAt ?? null,
            isTemporary: turn.isTemporary ?? false,
            ...(insightsAgentId != null && { insightsAgentId }),
            playgroundOrigin: true,
          }),
        },
        $unset: { playgroundTurn: 1, ...(!insert && user && { model: 1, iconURL: 1 }) },
        $inc: { __v: 1 },
      },
      { new: true },
    ).catch((error: unknown) => {
      // An ordinary send may have claimed this id after the eligibility
      // scan. No child has moved yet, so abandon only our reserved edges.
      if (
        insert &&
        error instanceof Error &&
        'code' in error &&
        error.code === 11000 &&
        'keyPattern' in error &&
        error.keyPattern != null &&
        typeof error.keyPattern === 'object' &&
        'messageId' in error.keyPattern
      )
        return null;
      throw error;
    });
    if (
      !result &&
      !(await Message.exists({
        ...scope,
        _id: turn.rowId,
        messageId: turn.messageId,
        playgroundOrigin: true,
      }))
    )
      return false;
    if (insert) {
      await Message.updateMany(
        { ...scope, playgroundEdge: operation, parentMessageId: turn.target },
        { $set: { parentMessageId: turn.messageId }, $unset: { playgroundEdge: 1 } },
        { timestamps: false },
      );
    }
    return true;
  }
  async function abandon(scope: Scope, operation: string, turn: StagedTurn) {
    if (turn.action === 'insert') {
      await withoutMeiliIndexing(
        Message.deleteOne({ _id: turn.rowId, messageId: operation, playgroundTurn: operation }),
      );
      await withoutMeiliIndexing(
        Message.updateMany(
          { ...scope, playgroundEdge: operation },
          { $unset: { playgroundEdge: 1 } },
          { timestamps: false },
        ),
      );
    } else {
      await withoutMeiliIndexing(
        Message.updateOne(
          { ...scope, _id: turn.rowId, playgroundTurn: operation },
          { $unset: { playgroundTurn: 1 } },
          { timestamps: false },
        ),
      );
    }
  }
  return { reserve, pin, children, materialize, abandon };
}
