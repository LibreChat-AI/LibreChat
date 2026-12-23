import type { QueryFilter } from 'mongoose';
import type { ResponseOwner, StoredResponseRecord, StoredResponseStatus } from '~/models/response';
import { createStoredResponseModel, A2A_TASK_KEYS } from '~/models/response';
import { responseOwnerScope, responseScopeKeys } from './responseScope';
import { createResponseScopeModel } from '~/models/responseScope';
import { activeExpirationFilter } from '~/utils/retention';

/** Whose task it is. A task belongs to the key that started it, with the agent it was given to. */
export interface ResponseTaskOwner extends ResponseOwner {
  agentId: string;
  sourceKeyId: string;
}

export interface ResponseTaskFilter {
  responseId?: string;
  requestKey?: string;
  conversationId?: string;
  statuses?: readonly StoredResponseStatus[];
  /** Tasks that were written at this time or later. */
  updatedAfter?: Date;
}

/** Where the next page begins: after this task. */
export interface ResponseTaskCursor {
  updatedAt: Date;
  responseId: string;
}

/** Reads the responses that A2A clients started, each only for the key and agent it belongs to. */
export interface ResponseTasks {
  find: (
    owner: ResponseTaskOwner,
    filter: ResponseTaskFilter,
  ) => Promise<StoredResponseRecord | null>;
  /** Last written first. */
  list: (
    owner: ResponseTaskOwner,
    filter: ResponseTaskFilter,
    page: { limit: number; after?: ResponseTaskCursor },
  ) => Promise<StoredResponseRecord[]>;
  count: (owner: ResponseTaskOwner, filter: ResponseTaskFilter) => Promise<number>;
}

export function createResponseTasks(mongoose: typeof import('mongoose')): ResponseTasks {
  const model = createStoredResponseModel(mongoose);

  function query(
    owner: ResponseTaskOwner,
    { responseId, requestKey, conversationId, statuses, updatedAfter }: ResponseTaskFilter,
    after?: ResponseTaskCursor,
  ): QueryFilter<StoredResponseRecord> {
    if (!owner.agentId || !owner.sourceKeyId) throw new TypeError('Invalid task owner');
    return {
      ...responseOwnerScope(owner),
      agentId: owner.agentId,
      sourceKeyId: owner.sourceKeyId,
      requestKey: requestKey == null ? A2A_TASK_KEYS : { ...A2A_TASK_KEYS, $eq: requestKey },
      ...(responseId == null ? {} : { responseId }),
      ...(conversationId == null ? {} : { conversationId }),
      ...(statuses ? { status: { $in: [...statuses] } } : {}),
      ...(updatedAfter ? { updatedAt: { $gte: updatedAfter } } : {}),
      $and: [
        activeExpirationFilter<StoredResponseRecord>(),
        ...(after
          ? [
              {
                $or: [
                  { updatedAt: { $lt: after.updatedAt } },
                  { updatedAt: after.updatedAt, responseId: { $lt: after.responseId } },
                ],
              },
            ]
          : []),
      ],
    };
  }

  /** Leaves out what is being deleted: a scope closes before its rows are gone. */
  async function open(owner: ResponseOwner, records: StoredResponseRecord[]) {
    if (records.length === 0) return records;
    const keys = records.map((record) => responseScopeKeys(owner, record.conversationId));
    const closed = await createResponseScopeModel(mongoose)
      .find({
        _id: { $in: [...new Set(keys.flat())] },
        $or: [{ closed: true }, { expiredAt: { $lte: new Date() } }],
      })
      .select('_id')
      .read('primary')
      .lean();
    if (closed.length === 0) return records;
    const gone = new Set(closed.map(({ _id }) => String(_id)));
    return records.filter((_record, index) => !keys[index].some((key) => gone.has(key)));
  }

  const list: ResponseTasks['list'] = async (owner, filter, { limit, after }) =>
    open(
      owner,
      await model
        .find(query(owner, filter, after))
        .sort({ updatedAt: -1, responseId: -1 })
        .limit(limit)
        .lean(),
    );

  return {
    list,
    find: async (owner, filter) => (await list(owner, filter, { limit: 1 }))[0] ?? null,
    count: (owner, filter) => model.countDocuments(query(owner, filter)),
  };
}
