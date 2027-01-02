import type { Model, QueryFilter, Types, UpdateQuery } from 'mongoose';
import type {
  ListArtifactVersionsResult,
  ArtifactVersionSummary,
  ListArtifactsParams,
  ListArtifactsResult,
  LeanArtifactVersion,
  ArtifactSnapshot,
  IArtifactVersion,
  LeanArtifactBlob,
  IArtifactBlob,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';
import type { ISharedLink } from '~/types/share';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { activeExpirationFilter } from '~/utils/retention';
import { isValidObjectIdString } from '~/utils/objectId';
import { escapeRegExp } from '~/utils/string';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const SNAPSHOT_ATTEMPTS = 3;

/** Rows a reader may see: the first version is live and deletion has not started. */
export const visibleArtifact: QueryFilter<IArtifact> = {
  currentVersion: { $gt: 0 },
  deletingAt: { $exists: false },
};

/** Starts a deletion. What the row says about its content goes at once, the content later. */
export const asTombstone = (): UpdateQuery<IArtifact> => ({
  $set: { deletingAt: new Date(), title: '' },
  $unset: { description: 1, checkAt: 1, rows: 1, recordRevision: 1 },
});

/**
 * A version counts as published when it is live or has been live before. The flag
 * is written when the next version is prepared, so the live row may still lack it,
 * and a row with neither property belongs to a writer that lost or crashed.
 */
export function isVersionPublished(
  version: Pick<IArtifactVersion, 'number' | 'published'>,
  artifact: Pick<IArtifact, 'currentVersion'>,
): boolean {
  return version.published || version.number === artifact.currentVersion;
}

/** Labels on versions a reader can see; a dead writer's row does not use up the allowance. */
export async function countLabelled(
  mongoose: typeof import('mongoose'),
  { artifactId, currentVersion }: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
): Promise<number> {
  const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
  return ArtifactVersion.countDocuments({
    artifactId,
    label: { $exists: true },
    $or: [{ published: true }, { number: currentVersion }],
  });
}

const pageSize = (limit: number | undefined): number =>
  Math.min(Math.max(1, Math.trunc(limit ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);

function encodeCursor({ updatedAt, _id }: LeanArtifact): string {
  return Buffer.from(`${updatedAt.getTime()}.${_id.toString()}`).toString('base64url');
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } | null {
  const [time, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  const updatedAt = new Date(Number(time));
  if (!time || Number.isNaN(updatedAt.getTime()) || !isValidObjectIdString(id ?? '')) {
    return null;
  }
  return { updatedAt, id };
}

/** False for anything `listArtifacts` did not hand out; it would start over at the first page. */
export function isArtifactCursor(cursor: string): boolean {
  return decodeCursor(cursor) !== null;
}

export interface ExhibitReadMethods {
  getArtifact: (artifactId: string) => Promise<LeanArtifact | null>;
  /** Null when the lookup exceeds its budget or a legacy share still needs migration. */
  getArtifactChats: (
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    limit: number,
  ) => Promise<{ _id: Types.ObjectId; user: string }[] | null>;
  /** Several artifacts in one query, in any order. One that cannot be seen is left out. */
  getArtifacts: (artifactIds: string[]) => Promise<LeanArtifact[]>;
  /** Finds an artifact by the id its grants are stored under. */
  getArtifactByObjectId: (id: string) => Promise<LeanArtifact | null>;
  /** One published version of an artifact that is already loaded. */
  getArtifactVersion: (
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    number: number,
  ) => Promise<LeanArtifactVersion | null>;
  /** An artifact with its live version, or with version `number`, which costs one round trip less. */
  getArtifactSnapshot: (artifactId: string, number?: number) => Promise<ArtifactSnapshot | null>;
  getArtifactBlob: (artifactId: string, blobId: Types.ObjectId) => Promise<LeanArtifactBlob | null>;
  /** Contents of one artifact in one query, in any order. An id that is missing is left out. */
  getArtifactBlobs: (artifactId: string, blobIds: Types.ObjectId[]) => Promise<LeanArtifactBlob[]>;
  listArtifacts: (params: ListArtifactsParams) => Promise<ListArtifactsResult>;
  /** Artifacts this user created, archived ones included, whoever owns them now. */
  countArtifacts: (author: string) => Promise<number>;
  /** Newest first. `before` is the number after which to continue. */
  listArtifactVersions: (
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    options?: { limit?: number; before?: number },
  ) => Promise<ListArtifactVersionsResult>;
}

export function createExhibitReadMethods(mongoose: typeof import('mongoose')): ExhibitReadMethods {
  async function getArtifact(artifactId: string): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.findOne({ ...visibleArtifact, artifactId }).lean<LeanArtifact>();
  }

  async function getArtifactChats(
    { artifactId, currentVersion }: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    limit: number,
  ) {
    const SharedLink: Model<ISharedLink> = mongoose.models.SharedLink;
    const rows = await SharedLink.find({
      $and: [tenantPartitionFilter('getArtifactChats'), activeExpirationFilter<ISharedLink>()],
      'artifacts.artifactId': artifactId,
      projectId: null,
      shareId: { $type: 'string', $ne: '' },
    })
      .select('_id user artifacts isPublic')
      .limit(limit + 1)
      .read('primary')
      .lean();
    /** Opening a legacy chat may still create a public grant. Do not migrate it on a read. */
    if (rows.length > limit || rows.some((row) => 'isPublic' in row && row.isPublic !== false)) {
      return null;
    }
    if (!rows.length) {
      return [];
    }
    const numbers = rows.flatMap(
      ({ artifacts }) =>
        artifacts?.filter((ref) => ref.artifactId === artifactId).map((ref) => ref.version) ?? [],
    );
    const Version: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const versions = new Set(
      await Version.find({
        artifactId,
        number: { $in: numbers },
        $or: [{ published: true }, { number: currentVersion }],
      })
        .read('primary')
        .distinct('number'),
    );
    return rows.flatMap(({ _id, user, artifacts }) =>
      user && artifacts?.some((ref) => ref.artifactId === artifactId && versions.has(ref.version))
        ? [{ _id, user }]
        : [],
    );
  }

  async function getArtifacts(artifactIds: string[]): Promise<LeanArtifact[]> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.find({ ...visibleArtifact, artifactId: { $in: artifactIds } }).lean<
      LeanArtifact[]
    >();
  }

  async function getArtifactByObjectId(id: string): Promise<LeanArtifact | null> {
    if (!isValidObjectIdString(id)) {
      return null;
    }
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.findOne({ ...visibleArtifact, _id: id }).lean<LeanArtifact>();
  }

  async function findVersion(
    artifactId: string,
    number: number,
  ): Promise<LeanArtifactVersion | null> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    return ArtifactVersion.findOne({ artifactId, number }).lean<LeanArtifactVersion>();
  }

  async function getArtifactVersion(
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    number: number,
  ): Promise<LeanArtifactVersion | null> {
    const version = await findVersion(artifact.artifactId, number);
    return version && isVersionPublished(version, artifact) ? version : null;
  }

  /**
   * The row names its live version, but a publish between the two reads can replace that
   * version and prune it. The row read next then names a newer one.
   */
  async function liveSnapshot(artifactId: string): Promise<ArtifactSnapshot | null> {
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
      const artifact = await getArtifact(artifactId);
      if (!artifact) {
        return null;
      }
      const version = await findVersion(artifactId, artifact.currentVersion);
      if (version) {
        return { artifact, version };
      }
    }
    throw new Error('[exhibit] The live version of an artifact could not be read');
  }

  async function getArtifactSnapshot(
    artifactId: string,
    number?: number,
  ): Promise<ArtifactSnapshot | null> {
    if (number === undefined) {
      return liveSnapshot(artifactId);
    }
    const [artifact, found] = await Promise.all([
      getArtifact(artifactId),
      findVersion(artifactId, number),
    ]);
    if (!artifact || !found) {
      return null;
    }
    /** The version may have been read just before it was flagged and the artifact just after. */
    const overtaken = !found.published && number < artifact.currentVersion;
    const version = overtaken ? await findVersion(artifactId, number) : found;
    return version && isVersionPublished(version, artifact) ? { artifact, version } : null;
  }

  async function getArtifactBlob(
    artifactId: string,
    blobId: Types.ObjectId,
  ): Promise<LeanArtifactBlob | null> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    return ArtifactBlob.findOne({ _id: blobId, artifactId }).lean<LeanArtifactBlob>();
  }

  async function getArtifactBlobs(
    artifactId: string,
    blobIds: Types.ObjectId[],
  ): Promise<LeanArtifactBlob[]> {
    if (blobIds.length === 0) {
      return [];
    }
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    return ArtifactBlob.find({ _id: { $in: blobIds }, artifactId }).lean<LeanArtifactBlob[]>();
  }

  /**
   * Matches artifacts with a version made in this conversation. A row that is not marked as
   * published counts only while it is the live one; otherwise its writer died or lost a race.
   */
  async function madeIn(conversationId: string): Promise<QueryFilter<IArtifact>[]> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const rows = await ArtifactVersion.aggregate<{
      _id: { artifactId: string; unmarked: number | null };
    }>([
      { $match: { 'origin.conversationId': conversationId } },
      {
        $group: {
          _id: {
            artifactId: '$artifactId',
            unmarked: { $cond: ['$published', null, '$number'] },
          },
        },
      },
    ]);
    const marked: string[] = [];
    const live: QueryFilter<IArtifact>[] = [];
    for (const { _id } of rows) {
      if (_id.unmarked === null) {
        marked.push(_id.artifactId);
      } else {
        live.push({ artifactId: _id.artifactId, currentVersion: _id.unmarked });
      }
    }
    return marked.length > 0 ? [{ artifactId: { $in: marked } }, ...live] : live;
  }

  async function listArtifacts(params: ListArtifactsParams): Promise<ListArtifactsResult> {
    const { accessibleIds, author, excludeAuthor, archived = false, conversationId } = params;
    const query = params.query?.trim();
    if (accessibleIds.length === 0) {
      return { artifacts: [], nextCursor: null };
    }
    const made = conversationId === undefined ? undefined : await madeIn(conversationId);
    if (made?.length === 0) {
      return { artifacts: [], nextCursor: null };
    }
    const limit = pageSize(params.limit);
    const filter: QueryFilter<IArtifact> = {
      ...visibleArtifact,
      _id: { $in: accessibleIds },
      archivedAt: { $exists: archived },
      ...(made && { $and: [{ $or: made }] }),
      ...(query && { title: { $regex: escapeRegExp(query), $options: 'i' } }),
      ...((author || excludeAuthor) && {
        author: { ...(author && { $eq: author }), ...(excludeAuthor && { $ne: excludeAuthor }) },
      }),
    };
    const cursor = params.cursor ? decodeCursor(params.cursor) : null;
    if (cursor) {
      filter.$or = [
        { updatedAt: { $lt: cursor.updatedAt } },
        {
          updatedAt: cursor.updatedAt,
          _id: { $in: accessibleIds, $lt: new mongoose.Types.ObjectId(cursor.id) },
        },
      ];
    }
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const rows = await Artifact.find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean<LeanArtifact[]>();
    const artifacts = rows.slice(0, limit);
    return {
      artifacts,
      nextCursor: rows.length > limit ? encodeCursor(artifacts[limit - 1]) : null,
    };
  }

  async function countArtifacts(author: string): Promise<number> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.countDocuments({ ...visibleArtifact, author });
  }

  async function listArtifactVersions(
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    options: { limit?: number; before?: number } = {},
  ): Promise<ListArtifactVersionsResult> {
    const limit = pageSize(options.limit);
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const rows = await ArtifactVersion.find({
      artifactId: artifact.artifactId,
      $or: [{ published: true }, { number: artifact.currentVersion }],
      ...(options.before !== undefined && { number: { $lt: options.before } }),
    })
      .sort({ number: -1 })
      .limit(limit + 1)
      .select('-files -live -embeds')
      .lean<ArtifactVersionSummary[]>();
    const versions = rows.slice(0, limit);
    return { versions, nextBefore: rows.length > limit ? versions[limit - 1].number : null };
  }

  return {
    getArtifact,
    getArtifacts,
    getArtifactChats,
    getArtifactByObjectId,
    listArtifacts,
    countArtifacts,
    getArtifactBlob,
    getArtifactBlobs,
    getArtifactVersion,
    getArtifactSnapshot,
    listArtifactVersions,
  };
}
