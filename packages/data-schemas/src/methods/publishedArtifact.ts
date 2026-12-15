import { ResourceType } from 'librechat-data-provider';
import type { Model, QueryFilter, Types } from 'mongoose';
import type {
  PublishedArtifactRecord,
  PublishedArtifactVersionRecord,
} from '~/models/publishedArtifact';
import { isValidObjectIdString } from '~/utils/objectId';
import { escapeRegExp } from '~/utils/string';

/** An item of the artifact library, with string ids. */
export interface PublishedArtifactItem {
  id: string;
  title: string;
  description: string;
  type: string;
  author: string;
  authorName: string;
  latestVersion: number;
  size: number;
  source: { conversationId: string; messageId: string; identifier?: string };
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** One version of an item, with its content. */
export interface PublishedArtifactVersion {
  id: string;
  artifact: string;
  version: number;
  title: string;
  type: string;
  content: string;
  contentHash: string;
  size: number;
  identifier?: string;
  sourceConversationId: string;
  sourceMessageId: string;
  publishedBy: string;
  createdAt: Date;
}

export interface CreatePublishedArtifactInput {
  title: string;
  description?: string;
  type: string;
  author: string;
  authorName: string;
  tenantId?: string;
  content: string;
  contentHash: string;
  size: number;
  /** The artifact's own title attribute, kept on the version. */
  artifactTitle: string;
  identifier?: string;
  conversationId: string;
  messageId: string;
}

export interface ListPublishedArtifactsOptions {
  /** Only this author's items; absent lists every item of the tenant. */
  author?: string;
  type?: string;
  /** Matched, case-insensitive, against the title and the description. */
  search?: string;
  cursor?: string | null;
  limit?: number;
}

export interface ListPublishedArtifactsResult {
  artifacts: PublishedArtifactItem[];
  nextCursor: string | null;
}

export interface PublishedArtifactMethods {
  /** Writes version 1, then the item that points at it, so no item exists without a version. */
  createPublishedArtifact(input: CreatePublishedArtifactInput): Promise<PublishedArtifactItem>;
  /** The item, or `null` when no item has this id. */
  getPublishedArtifact(id: string): Promise<PublishedArtifactItem | null>;
  /** A version of the item, the latest when `version` is absent; `null` when there is none. */
  getPublishedArtifactVersion(
    id: string,
    version?: number,
  ): Promise<PublishedArtifactVersion | null>;
  listPublishedArtifacts(
    options: ListPublishedArtifactsOptions,
  ): Promise<ListPublishedArtifactsResult>;
  /** Removes the item, its versions and its access entries; `false` when there was no item. */
  deletePublishedArtifact(id: string): Promise<boolean>;
  /** Removes every item the user published, as `deletePublishedArtifact` does; returns how many. */
  deleteUserPublishedArtifacts(userId: string): Promise<number>;
}

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;

function toItem(doc: PublishedArtifactRecord): PublishedArtifactItem {
  return {
    id: String(doc._id),
    title: doc.title,
    description: doc.description ?? '',
    type: doc.type,
    author: String(doc.author),
    authorName: doc.authorName,
    latestVersion: doc.latestVersion,
    size: doc.size,
    source: {
      conversationId: doc.source.conversationId,
      messageId: doc.source.messageId,
      ...(doc.source.identifier != null ? { identifier: doc.source.identifier } : {}),
    },
    ...(doc.tenantId != null ? { tenantId: doc.tenantId } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toVersion(doc: PublishedArtifactVersionRecord): PublishedArtifactVersion {
  return {
    id: String(doc._id),
    artifact: String(doc.artifact),
    version: doc.version,
    title: doc.title,
    type: doc.type,
    content: doc.content,
    contentHash: doc.contentHash,
    size: doc.size,
    ...(doc.identifier != null ? { identifier: doc.identifier } : {}),
    sourceConversationId: doc.sourceConversationId,
    sourceMessageId: doc.sourceMessageId,
    publishedBy: String(doc.publishedBy),
    createdAt: doc.createdAt,
  };
}

function encodeCursor(row: { updatedAt: Date; id: string }): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: row.updatedAt.toISOString(), id: row.id }),
  ).toString('base64');
}

export function createPublishedArtifactMethods(
  mongoose: typeof import('mongoose'),
): PublishedArtifactMethods {
  const { ObjectId } = mongoose.Types;
  const items = () => mongoose.models.PublishedArtifact as Model<PublishedArtifactRecord>;
  const versions = () =>
    mongoose.models.PublishedArtifactVersion as Model<PublishedArtifactVersionRecord>;

  const toObjectId = (id: string): Types.ObjectId | null =>
    isValidObjectIdString(id) ? new ObjectId(id) : null;

  function decodeCursor(cursor?: string | null): { updatedAt: Date; id: Types.ObjectId } | null {
    if (!cursor) {
      return null;
    }
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as {
        updatedAt?: unknown;
        id?: unknown;
      };
      if (typeof decoded.updatedAt !== 'string' || typeof decoded.id !== 'string') {
        return null;
      }
      const updatedAt = new Date(decoded.updatedAt);
      const id = toObjectId(decoded.id);
      return Number.isNaN(updatedAt.getTime()) || id == null ? null : { updatedAt, id };
    } catch {
      return null;
    }
  }

  /** Access entries first, so a removal cut short leaves nothing anyone can still open, and
   * the author's items are still found to finish it. */
  async function remove(ids: Types.ObjectId[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    await mongoose.models.AclEntry.deleteMany({
      resourceType: ResourceType.PUBLISHED_ARTIFACT,
      resourceId: { $in: ids },
    });
    await versions().deleteMany({ artifact: { $in: ids } });
    const result = await items().deleteMany({ _id: { $in: ids } });
    return result.deletedCount ?? 0;
  }

  async function createPublishedArtifact(
    input: CreatePublishedArtifactInput,
  ): Promise<PublishedArtifactItem> {
    const _id = new ObjectId();
    const tenant = input.tenantId ? { tenantId: input.tenantId } : {};
    await versions().create({
      artifact: _id,
      version: 1,
      title: input.artifactTitle,
      type: input.type,
      content: input.content,
      contentHash: input.contentHash,
      size: input.size,
      identifier: input.identifier,
      sourceConversationId: input.conversationId,
      sourceMessageId: input.messageId,
      publishedBy: new ObjectId(input.author),
      ...tenant,
    });
    try {
      const created = await items().create({
        _id,
        title: input.title,
        description: input.description ?? '',
        type: input.type,
        author: new ObjectId(input.author),
        authorName: input.authorName,
        latestVersion: 1,
        size: input.size,
        source: {
          conversationId: input.conversationId,
          messageId: input.messageId,
          identifier: input.identifier,
        },
        ...tenant,
      });
      return toItem(created.toObject() as PublishedArtifactRecord);
    } catch (error) {
      await versions().deleteMany({ artifact: _id });
      throw error;
    }
  }

  async function getPublishedArtifact(id: string): Promise<PublishedArtifactItem | null> {
    const _id = toObjectId(id);
    if (_id == null) {
      return null;
    }
    const doc = await items().findById(_id).lean<PublishedArtifactRecord>();
    return doc ? toItem(doc) : null;
  }

  async function getPublishedArtifactVersion(
    id: string,
    version?: number,
  ): Promise<PublishedArtifactVersion | null> {
    const artifact = toObjectId(id);
    if (artifact == null) {
      return null;
    }
    const doc =
      version == null
        ? await versions()
            .findOne({ artifact })
            .sort({ version: -1 })
            .lean<PublishedArtifactVersionRecord>()
        : await versions().findOne({ artifact, version }).lean<PublishedArtifactVersionRecord>();
    return doc ? toVersion(doc) : null;
  }

  async function listPublishedArtifacts(
    options: ListPublishedArtifactsOptions,
  ): Promise<ListPublishedArtifactsResult> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
    const filter: QueryFilter<PublishedArtifactRecord> = {};
    if (options.author != null) {
      const author = toObjectId(options.author);
      if (author == null) {
        return { artifacts: [], nextCursor: null };
      }
      filter.author = author;
    }
    if (options.type) {
      filter.type = options.type;
    }
    const search = options.search?.trim();
    if (search) {
      const pattern = new RegExp(escapeRegExp(search), 'i');
      filter.$or = [{ title: pattern }, { description: pattern }];
    }
    const cursor = decodeCursor(options.cursor);
    const query: QueryFilter<PublishedArtifactRecord> = cursor
      ? {
          $and: [
            filter,
            {
              $or: [
                { updatedAt: { $lt: cursor.updatedAt } },
                { updatedAt: cursor.updatedAt, _id: { $lt: cursor.id } },
              ],
            },
          ],
        }
      : filter;
    const rows = await items()
      .find(query)
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean<PublishedArtifactRecord[]>();
    const page = rows.slice(0, limit).map(toItem);
    const last = page[page.length - 1];
    return {
      artifacts: page,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  }

  async function deletePublishedArtifact(id: string): Promise<boolean> {
    const _id = toObjectId(id);
    return _id == null ? false : (await remove([_id])) > 0;
  }

  async function deleteUserPublishedArtifacts(userId: string): Promise<number> {
    const author = toObjectId(userId);
    if (author == null) {
      return 0;
    }
    const rows = await items()
      .find({ author })
      .select('_id')
      .lean<Array<{ _id: Types.ObjectId }>>();
    return remove(rows.map((row) => row._id));
  }

  return {
    createPublishedArtifact,
    getPublishedArtifact,
    getPublishedArtifactVersion,
    listPublishedArtifacts,
    deletePublishedArtifact,
    deleteUserPublishedArtifacts,
  };
}
