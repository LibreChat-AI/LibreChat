import type { Model, QueryFilter } from 'mongoose';
import type { ResponseOwner, StoredResponseRecord, StoredResponseStatus } from '~/models/response';
import type { IMessage } from '~/types';
import { responseOwnerScope, responseScopeKeys } from './responseScope';
import { createResponseScopeModel } from '~/models/responseScope';
import { createStoredResponseModel } from '~/models/response';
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

export interface ResponseTaskPage {
  records: StoredResponseRecord[];
  /** Set when there is more. A page can be short, or empty, and still not be the last. */
  next?: ResponseTaskCursor;
}

/** Where a file is kept, and what else is known of it, is not read. */
function readFileNames(attachments: readonly unknown[] = []): string[] {
  const names = attachments.map((file) =>
    file != null && typeof file === 'object' && 'filename' in file ? file.filename : undefined,
  );
  return [...new Set(names.filter((name): name is string => typeof name === 'string' && !!name))];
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
  ) => Promise<ResponseTaskPage>;
  count: (owner: ResponseTaskOwner, filter: ResponseTaskFilter) => Promise<number>;
  /** Names of the files that the answers with these ids came with. */
  files: (owner: ResponseOwner, responseIds: string[]) => Promise<Map<string, string[]>>;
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
      a2a: true,
      ...(requestKey == null ? {} : { requestKey }),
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

  const read = (owner: ResponseTaskOwner, filter: ResponseTaskFilter, after?: ResponseTaskCursor) =>
    model
      .find(query(owner, filter, after))
      .sort({ updatedAt: -1, responseId: -1 })
      .lean();

  const list: ResponseTasks['list'] = async (owner, filter, { limit, after }) => {
    const rows = await read(owner, filter, after).limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : undefined;
    return {
      records: await open(owner, page),
      ...(last && { next: { updatedAt: last.updatedAt, responseId: last.responseId } }),
    };
  };

  return {
    list,
    find: async (owner, filter) =>
      (await open(owner, await read(owner, filter).limit(1)))[0] ?? null,
    count: (owner, filter) => model.countDocuments(query(owner, filter)),
    async files({ userId }, responseIds) {
      if (responseIds.length === 0) return new Map();
      const messages: Model<IMessage> = mongoose.models.Message;
      const rows = await messages
        .find({ user: userId, messageId: { $in: responseIds } })
        .select('messageId attachments.filename')
        .lean();
      return new Map(
        rows.map(({ messageId, attachments }) => [messageId, readFileNames(attachments)]),
      );
    },
  };
}
