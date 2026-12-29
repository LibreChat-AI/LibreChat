import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import type { Model, QueryFilter, Types } from 'mongoose';
import type {
  ReserveArtifactObject,
  ArtifactContent,
  ArtifactOrigin,
  PublishArtifactInput,
  ArtifactPublication,
  CreateArtifactInput,
  LeanArtifactVersion,
  IArtifactVersion,
  LeanArtifactBlob,
  ArtifactObject,
  ArtifactLimits,
  ArtifactResult,
  BuildArtifact,
  IArtifactBlob,
  IArtifactFile,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';
import type { AddedFile, Manifest } from './manifest';
import type { ExhibitReadMethods } from './read';
import {
  INLINE_CONTENT_MAX_BYTES,
  NO_ARTIFACT_CALLS,
  parseDescription,
  buildManifest,
  hasLiveEmbed,
  parseLabel,
  addBundle,
  parseOrigin,
  parseTitle,
} from './manifest';
import { asTombstone, countLabelled, isVersionPublished } from './read';
import { getSafeErrorFields } from '~/utils/errors';
import { PURGE_DELAY_MS } from './collect';
import { releaseLinked } from './link';
import logger from '~/config/winston';

/*
 * The times here and in `collect.ts` are constants, not settings. The lease has to outlast
 * the writer limit plus the longest single upload, and the purge delay has to outlast the
 * writer limit. Each is written by one server and relied on by another, so the rules also
 * have to hold between servers that run with different configuration. A value that breaks
 * them does not slow anything down: it orphans content or removes content still in use.
 */

/** How long the collector leaves content alone after a writer stored or reused it. */
export const BLOB_LEASE_MS: number = 60 * 60 * 1000;
/** A writer older than this gives up before its version row could outlive the lease. */
export const WRITER_LIMIT_MS: number = 30 * 60 * 1000;
/** Delay before content of a dropped version is examined, so the drop itself has finished. */
export const BLOB_RECHECK_MS: number = 10 * 60 * 1000;

const LEASE_ATTEMPTS = 3;
const LEASE_RETRY_MS = 50;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Content on its way to file storage, loaded when its turn comes. */
interface Upload {
  object: ArtifactObject;
  load: () => Promise<ArtifactContent>;
}

/** Everything decided before the first write. */
interface Draft {
  artifact: LeanArtifact;
  manifest: Manifest;
  user: string | Types.ObjectId;
  label?: string;
  title?: string;
  /** Set when files are carried over from a version other than the live one. */
  restoredFrom?: number;
  callKey?: string;
  origin?: ArtifactOrigin;
  reserve?: ReserveArtifactObject;
}

/** The same for every repetition, so that the unique index on the id stops a second artifact. */
const idOfCall = (key: string): string =>
  `artifact_${createHash('sha256').update(key).digest('base64url').slice(0, 21)}`;

/** Without a place for large content, a file has to fit in the database. */
const withStorage = (limits: ArtifactLimits, reserve?: ReserveArtifactObject): ArtifactLimits =>
  reserve ? limits : { ...limits, fileSize: Math.min(limits.fileSize, INLINE_CONTENT_MAX_BYTES) };

/** Builds what is shown, unless the built files have come along with their sources. */
async function withBundle(
  manifest: Manifest,
  build: BuildArtifact | undefined,
  limits: ArtifactLimits,
): Promise<ArtifactResult<Manifest>> {
  if (!build || manifest.toolchain !== undefined) {
    return { ok: true, value: manifest };
  }
  const { entry, kept, added } = manifest;
  const built = await build({ entry, files: [...kept, ...added] });
  return built.ok ? addBundle(manifest, built.value, limits) : built;
}

/**
 * Adds the calls of a page and the artifacts it shows, those of its source unless the input says
 * otherwise. Together they decide whether the version is a live one.
 */
async function withDeclared(
  manifest: Manifest,
  records: boolean,
  source: Pick<IArtifactVersion, 'live' | 'embeds'>,
  {
    calls: given = source.live?.calls,
    embeds = source.embeds,
    findLinks,
  }: Pick<PublishArtifactInput, 'calls' | 'embeds' | 'findLinks'>,
): Promise<ArtifactResult<Manifest>> {
  /** Only the record operations are available. Keep strict framing even on a restore. */
  if (records) {
    return { ok: true, value: { ...manifest, live: { calls: NO_ARTIFACT_CALLS, links: [] } } };
  }
  const calls = given ?? NO_ARTIFACT_CALLS;
  const shown = embeds ?? [];
  const declared: Manifest = { ...manifest, ...(shown.length > 0 && { embeds: shown }) };
  if (calls === NO_ARTIFACT_CALLS && !hasLiveEmbed(shown)) {
    return { ok: true, value: declared };
  }
  if (!findLinks) {
    throw new Error('[exhibit] The links of a live version are not known');
  }
  const { entry, kept, added } = manifest;
  const files = [...kept.filter(({ built }) => !built), ...added];
  const links = await findLinks({ entry, files });
  return links.ok
    ? { ok: true, value: { ...declared, live: { calls, links: links.value } } }
    : links;
}

export interface ExhibitPublishMethods {
  /**
   * Creates an artifact with its first version. The caller grants ownership afterwards, also
   * when the result is `replayed`: the first call may have ended before it did.
   */
  createArtifact: (
    input: CreateArtifactInput,
    limits: ArtifactLimits,
    reserve?: ReserveArtifactObject,
  ) => Promise<ArtifactResult<ArtifactPublication>>;
  publishArtifact: (
    input: PublishArtifactInput,
    limits: ArtifactLimits,
    reserve?: ReserveArtifactObject,
  ) => Promise<ArtifactResult<ArtifactPublication>>;
  /** Whether this user's call has made an artifact before, finished or not. */
  hasCreatedArtifact: (author: string, callKey: string) => Promise<boolean>;
  /**
   * What this user's call has made, if it is finished. Then nothing that the call was made from
   * is needed to answer it again. As after `createArtifact`, the caller grants ownership.
   */
  findCreatedArtifact: (author: string, callKey: string) => Promise<ArtifactPublication | null>;
  /** Hides an artifact and blocks every publish in progress. Content is removed separately. */
  tombstoneArtifact: (artifactId: string) => Promise<LeanArtifact | null>;
}

export function createExhibitPublishMethods(
  mongoose: typeof import('mongoose'),
  reads: Pick<ExhibitReadMethods, 'getArtifact' | 'getArtifactVersion' | 'getArtifactSnapshot'>,
): ExhibitPublishMethods {
  /** Matches only while `artifact` is still at the version the writer started from. */
  const unmoved = (artifact: LeanArtifact): QueryFilter<IArtifact> => ({
    _id: artifact._id,
    currentVersion: artifact.currentVersion,
    deletingAt: { $exists: false },
  });

  async function conflict(artifactId: string): Promise<ArtifactResult<never>> {
    const current = await reads.getArtifactSnapshot(artifactId);
    return {
      ok: false,
      error: current ? { code: 'version_conflict', current } : { code: 'not_found' },
    };
  }

  /**
   * Takes a version number for this writer. Numbers are never reused, so a writer
   * that dies later leaves a gap instead of a row that blocks the next one.
   */
  async function reserveNumber(artifact: LeanArtifact): Promise<number | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const reserved = await Artifact.findOneAndUpdate(
      unmoved(artifact),
      { $inc: { lastNumber: 1 } },
      { returnDocument: 'after', timestamps: false, projection: { lastNumber: 1 } },
    ).lean<Pick<IArtifact, 'lastNumber'>>();
    return reserved?.lastNumber ?? null;
  }

  /**
   * Writes content that does not fit in the database. The rows already name the objects,
   * so whatever a failure leaves behind is found when their lease runs out. No write starts
   * after the first failure or after the writer limit: it could land after its row was
   * collected, and then nothing would name the object any more.
   */
  async function upload(
    objects: Map<Types.ObjectId, Upload>,
    leaseUntil: Date,
    uploads: number,
  ): Promise<void> {
    if (objects.size === 0) {
      return;
    }
    const queue = [...objects.values()];
    const lastStart = leaseUntil.getTime() - BLOB_LEASE_MS + WRITER_LIMIT_MS;
    let hasFailed = false;
    const work = async (): Promise<void> => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const content = await item.load();
        /** Asked after the load, which can take as long as the storage likes. */
        if (hasFailed) {
          return;
        }
        if (Date.now() > lastStart) {
          throw new Error('[exhibit] Publish took too long to complete safely');
        }
        await item.object.write(content);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.max(1, uploads) }, work));
    } catch (error) {
      hasFailed = true;
      queue.length = 0;
      throw error;
    }
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    const ready = await ArtifactBlob.updateMany(
      { _id: { $in: [...objects.keys()] }, state: 'pending' },
      { $set: { state: 'ready' } },
    );
    if (ready.matchedCount !== objects.size) {
      throw new Error('[exhibit] Uploaded content was collected before it could be used');
    }
  }

  /** Reuses content this artifact already stores, inserts the rest, and leases all of it. */
  async function storeFiles(
    artifact: LeanArtifact,
    files: AddedFile[],
    leaseUntil: Date,
    uploads: number,
    reserve?: ReserveArtifactObject,
  ): Promise<IArtifactFile[]> {
    if (files.length === 0) {
      return [];
    }
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    const { artifactId } = artifact;
    const contents = new Map(files.map((file) => [file.sha256, file]));
    const blobIds = new Map<string, Types.ObjectId>();
    if (artifact.currentVersion > 0) {
      const match = { artifactId, sha256: { $in: [...contents.keys()] }, state: 'ready' as const };
      const leased = await ArtifactBlob.updateMany(match, { $max: { checkAt: leaseUntil } });
      const reusable =
        leased.matchedCount === 0
          ? []
          : await ArtifactBlob.find({ ...match, checkAt: { $gte: leaseUntil } })
              .select('sha256')
              .lean<Pick<LeanArtifactBlob, '_id' | 'sha256'>[]>();
      for (const { _id, sha256 } of reusable) {
        blobIds.set(sha256, _id);
        contents.delete(sha256);
      }
    }
    if (contents.size > 0) {
      const objects = new Map<Types.ObjectId, Upload>();
      const rows = await Promise.all(
        Array.from(contents.values(), async (file) => {
          const { sha256, size } = file;
          const content = 'load' in file ? undefined : file.content;
          const _id = new mongoose.Types.ObjectId();
          blobIds.set(sha256, _id);
          const row = { _id, artifactId, sha256, size, checkAt: leaseUntil };
          if (typeof content === 'string' && (!reserve || size <= INLINE_CONTENT_MAX_BYTES)) {
            return { ...row, content, state: 'ready' };
          }
          if (!reserve) {
            throw new Error('[exhibit] Binary content needs file storage');
          }
          const object = await reserve(`exhibit-${_id.toString()}`);
          objects.set(_id, {
            object,
            load: 'load' in file ? file.load : async () => file.content,
          });
          return { ...row, storage: object.storage, state: 'pending' };
        }),
      );
      await ArtifactBlob.insertMany(rows);
      await upload(objects, leaseUntil, uploads);
    }
    return files.map(({ path, size, sha256, built }) => {
      const blobId = blobIds.get(sha256);
      if (!blobId) {
        throw new Error('[exhibit] Stored content has no row');
      }
      return { path, size, sha256, blobId, ...(built && { built }) };
    });
  }

  /**
   * Files carried over from the live version are protected by that version's row
   * until the pointer moves. An older version can be pruned meanwhile, so its
   * content is leased; a miss means it is being examined right now or is gone.
   */
  async function leaseRestored(draft: Draft, leaseUntil: Date): Promise<boolean> {
    const { artifact, manifest, restoredFrom } = draft;
    if (restoredFrom === undefined || manifest.kept.length === 0) {
      return true;
    }
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    const ids = new Set(manifest.kept.map((file) => file.blobId.toString()));
    for (let attempt = 1; attempt <= LEASE_ATTEMPTS; attempt++) {
      const leased = await ArtifactBlob.updateMany(
        { _id: { $in: [...ids] }, artifactId: artifact.artifactId, state: 'ready' },
        { $max: { checkAt: leaseUntil } },
      );
      if (leased.matchedCount === ids.size) {
        return true;
      }
      if (attempt < LEASE_ATTEMPTS) {
        await wait(LEASE_RETRY_MS * attempt);
      }
    }
    return false;
  }

  /**
   * Deletes version rows, first making their content due for examination. The rows are
   * settled up front: one that starts to match `filter` halfway would otherwise be
   * deleted with content nobody scheduled.
   */
  async function dropVersions(filter: QueryFilter<IArtifactVersion>): Promise<void> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    const rows = await ArtifactVersion.find(filter)
      .select('files.blobId')
      .lean<Pick<LeanArtifactVersion, '_id' | 'files'>[]>();
    if (rows.length === 0) {
      return;
    }
    const blobIds = new Set(rows.flatMap((row) => row.files.map((file) => file.blobId.toString())));
    await ArtifactBlob.updateMany(
      { _id: { $in: [...blobIds] } },
      { $max: { checkAt: new Date(Date.now() + BLOB_RECHECK_MS) } },
    );
    await ArtifactVersion.deleteMany({ ...filter, _id: { $in: rows.map((row) => row._id) } });
  }

  /**
   * Removes rows below `number` that never became live, then unlabelled versions older
   * than the newest `keep`. `currentVersion` only increases, so an unpublished row below
   * a number that has been live belongs to a writer that can no longer win. The version that
   * a public link names is kept as if it had a label.
   *
   * Passes of consecutive publishes can overlap. Each only deletes versions that have
   * `keep` newer ones, so no order of events removes more than the latest pass would.
   */
  async function tidy(artifactId: string, number: number, keep: number): Promise<void> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const dead = { artifactId, published: false, number: { $lt: number } };
    const [hasDead, newestExcess] = await Promise.all([
      ArtifactVersion.exists(dead),
      ArtifactVersion.findOne({ artifactId, published: true, number: { $lt: number } })
        .sort({ number: -1 })
        .skip(Math.max(0, keep - 1))
        .select('-_id number')
        .lean<Pick<IArtifactVersion, 'number'>>(),
    ]);
    if (hasDead) {
      await dropVersions(dead);
    }
    if (newestExcess) {
      await releaseLinked(mongoose, artifactId);
      await dropVersions({
        artifactId,
        published: true,
        label: { $exists: false },
        linkedAt: { $exists: false },
        number: { $lte: newestExcess.number },
      });
    }
  }

  /**
   * Decides what happened when moving the pointer failed without an answer, and returns
   * the artifact if it did move. `undefined` means undecided, so nothing may be undone:
   * either the write could yet arrive, or a later publish already removed the row, which
   * happens both to a version that was live and to one that never was.
   */
  async function resolveMove(
    artifact: LeanArtifact,
    number: number,
  ): Promise<LeanArtifact | null | undefined> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const current = await Artifact.findOne({ _id: artifact._id }).lean<LeanArtifact>();
    if (!current || current.currentVersion === number) {
      return current;
    }
    const { artifactId } = artifact;
    const version = await ArtifactVersion.findOne({ artifactId, number })
      .select('published')
      .lean<Pick<IArtifactVersion, 'published'>>();
    if (version?.published) {
      return current;
    }
    const undecided = !version || current.currentVersion === artifact.currentVersion;
    return undecided && !current.deletingAt ? undefined : null;
  }

  /** Makes `number` the live version if the writer's base is still live; `null` if it is not. */
  async function movePointer(
    draft: Pick<Draft, 'artifact' | 'title'>,
    { number, live }: Pick<IArtifactVersion, 'number' | 'live'>,
  ): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const { artifact, title } = draft;
    try {
      return await Artifact.findOneAndUpdate(
        unmoved(artifact),
        {
          $set: {
            currentVersion: number,
            isLive: live != null,
            ...(title !== undefined && { title }),
          },
          ...(title !== undefined && { $inc: { revision: 1 } }),
        },
        { returnDocument: 'after' },
      ).lean<LeanArtifact>();
    } catch (error) {
      const outcome = await resolveMove(artifact, number);
      if (outcome === undefined) {
        throw error;
      }
      return outcome;
    }
  }

  async function findCall(artifactId: string, key: string): Promise<LeanArtifactVersion | null> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    return ArtifactVersion.findOne({ artifactId, 'call.key': key }).lean<LeanArtifactVersion>();
  }

  /** Only for a version that has been live: it needs the flag before the next one replaces it. */
  async function flagPublished(artifactId: string, number: number): Promise<void> {
    if (number === 0) {
      return;
    }
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    await ArtifactVersion.updateOne(
      { artifactId, number, published: false },
      { $set: { published: true } },
    );
  }

  const isDuplicate = (error: unknown): boolean =>
    error instanceof mongoose.mongo.MongoServerError && error.code === 11000;

  /**
   * Makes a stored version live. The same call can be doing so on another server, with the same
   * row. Then the pointer is already there, and deleting the row would remove the live version.
   */
  async function goLive(
    draft: Pick<Draft, 'artifact' | 'title'>,
    version: LeanArtifactVersion,
    limits: ArtifactLimits,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const { artifactId } = draft.artifact;
    const { number } = version;
    const moved = await movePointer(draft, version);
    if (!moved) {
      const twin = version.call && (await resolveMove(draft.artifact, number));
      if (twin) {
        return { ok: true, value: { artifact: twin, version, replayed: true } };
      }
      await dropVersions({ artifactId, number, published: false });
      return conflict(artifactId);
    }
    try {
      await tidy(artifactId, number, limits.versions);
    } catch (error) {
      logger.error('[exhibit] Version cleanup failed after publish', getSafeErrorFields(error));
    }
    /** Not read back: a later publish may already have pruned this version. */
    return { ok: true, value: { artifact: moved, version } };
  }

  /**
   * Answers a repeated call from the row of the first one, and finishes it if it never became
   * live. Its content is stored, as that happens before the row is written. Finishing is only
   * right on the version the row was made from: on a later one it would undo that one's changes.
   */
  async function replay(
    draft: Pick<Draft, 'artifact' | 'title'>,
    version: LeanArtifactVersion,
    limits: ArtifactLimits,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const { artifact } = draft;
    if (!isVersionPublished(version, artifact) && version.call?.base === artifact.currentVersion) {
      await flagPublished(artifact.artifactId, artifact.currentVersion);
      return goLive(draft, version, limits);
    }
    /** The two rows were read at different times, so a miss is checked once more. */
    const current = isVersionPublished(version, artifact)
      ? artifact
      : await resolveMove(artifact, version.number);
    return current
      ? { ok: true, value: { artifact: current, version, replayed: true } }
      : conflict(artifact.artifactId);
  }

  /** The answer of the same call on another server that finished after this one had looked. */
  async function findReplay(
    artifactId: string,
    key: string,
  ): Promise<ArtifactResult<ArtifactPublication> | null> {
    const version = await findCall(artifactId, key);
    const artifact = version && (await reads.getArtifact(artifactId));
    return artifact && isVersionPublished(version, artifact)
      ? { ok: true, value: { artifact, version, replayed: true } }
      : null;
  }

  async function commit(
    draft: Draft,
    limits: ArtifactLimits,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const { artifact, manifest, user, label, callKey, origin } = draft;
    const { artifactId, currentVersion: base } = artifact;
    const number = await reserveNumber(artifact);
    if (number === null) {
      return conflict(artifactId);
    }

    const startedAt = Date.now();
    const leaseUntil = new Date(startedAt + BLOB_LEASE_MS);
    if (!(await leaseRestored(draft, leaseUntil))) {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    const stored = await storeFiles(
      artifact,
      manifest.added,
      leaseUntil,
      limits.uploads,
      draft.reserve,
    );
    if (Date.now() - startedAt > WRITER_LIMIT_MS) {
      throw new Error('[exhibit] Publish took too long to complete safely');
    }

    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const files = [...manifest.kept, ...stored].sort((a, b) => (a.path < b.path ? -1 : 1));
    try {
      /** The reservation proved the base was live, so recording that is right even if this writer loses. */
      const [version] = await Promise.all([
        ArtifactVersion.create({
          artifactId,
          number,
          files,
          entry: manifest.entry,
          fileCount: files.filter(({ built }) => !built).length,
          totalSize: manifest.totalSize,
          ...(manifest.toolchain !== undefined && { toolchain: manifest.toolchain }),
          ...(manifest.live && { live: manifest.live }),
          ...(manifest.embeds && { embeds: manifest.embeds }),
          published: false,
          createdBy: { user },
          ...(label !== undefined && { label }),
          ...(callKey !== undefined && { call: { key: callKey, base } }),
          ...(origin && { origin }),
        }),
        flagPublished(artifactId, base),
      ]);
      return await goLive(draft, version.toObject(), limits);
    } catch (error) {
      const first =
        callKey !== undefined && isDuplicate(error) && (await findCall(artifactId, callKey));
      if (!first) {
        throw error;
      }
      return replay(draft, first, limits);
    }
  }

  async function tombstoneArtifact(artifactId: string): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.findOneAndUpdate(
      { artifactId, deletingAt: { $exists: false } },
      asTombstone(),
      { returnDocument: 'after' },
    ).lean<LeanArtifact>();
  }

  async function hasCreatedArtifact(author: string, callKey: string): Promise<boolean> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const created = await Artifact.exists({
      artifactId: idOfCall(callKey),
      author,
      deletingAt: { $exists: false },
    });
    return created !== null;
  }

  /**
   * The row an earlier attempt left. While the sweep has not looked at it, that look is put off,
   * so that this attempt has the time to record the owner. A look that is done is not repeated:
   * the owner was known then, and whatever happened to the grants since was somebody's wish.
   */
  async function resume(
    filter: QueryFilter<IArtifact>,
    checkAt: Date,
  ): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const pending = await Artifact.findOneAndUpdate(
      { ...filter, checkAt: { $exists: true } },
      { $set: { checkAt } },
      { returnDocument: 'after', timestamps: false },
    ).lean<LeanArtifact>();
    return pending ?? Artifact.findOne(filter).lean<LeanArtifact>();
  }

  async function findCreatedArtifact(
    author: string,
    callKey: string,
  ): Promise<ArtifactPublication | null> {
    const artifactId = idOfCall(callKey);
    const artifact = await resume(
      { artifactId, author, currentVersion: { $gt: 0 }, deletingAt: { $exists: false } },
      new Date(Date.now() + PURGE_DELAY_MS),
    );
    if (!artifact) {
      return null;
    }
    const version = await findCall(artifactId, callKey);
    /** Later work can have pruned the version of this call. Then the live one answers it. */
    const snapshot =
      version && isVersionPublished(version, artifact)
        ? { artifact, version }
        : await reads.getArtifactSnapshot(artifactId);
    return snapshot && { ...snapshot, replayed: true };
  }

  async function createArtifact(
    input: CreateArtifactInput,
    limits: ArtifactLimits,
    reserve?: ReserveArtifactObject,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const { author, kind, files, entry, callKey, copiedFrom, bundle, live, embeds } = input;
    const title = parseTitle(input.title);
    if (!title.ok) {
      return title;
    }
    const description = parseDescription(input.description ?? '');
    if (!description.ok) {
      return description;
    }
    const origin = parseOrigin(input.origin);
    if (!origin.ok) {
      return origin;
    }
    const sources = buildManifest({ kind, files, entry, limits: withStorage(limits, reserve) });
    const complete = sources.ok && bundle ? addBundle(sources.value, bundle, limits) : sources;
    if (!complete.ok) {
      return complete;
    }
    await input.screen?.();
    const artifactId = callKey === undefined ? `artifact_${nanoid()}` : idOfCall(callKey);
    /** An earlier attempt that stored its version also built it. Only going live is left then. */
    const earlier =
      input.build && callKey !== undefined ? await findCall(artifactId, callKey) : null;
    const manifest = await withBundle(complete.value, earlier ? undefined : input.build, limits);
    if (!manifest.ok) {
      return manifest;
    }

    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const fields = {
      artifactId,
      author,
      kind,
      title: title.value,
      ...(description.value && { description: description.value }),
      ...(copiedFrom && { copiedFrom }),
      ...(input.records && { records: true }),
      checkAt: new Date(Date.now() + PURGE_DELAY_MS),
    };
    const write = (artifact: LeanArtifact) =>
      commit(
        {
          artifact,
          manifest: { ...manifest.value, live, embeds },
          user: author,
          reserve,
          callKey,
          origin: origin.value,
        },
        limits,
      );

    if (callKey === undefined) {
      const created = await Artifact.create(fields);
      try {
        return await write(created.toObject());
      } catch (error) {
        await tombstoneArtifact(artifactId).catch((cleanupError) =>
          logger.error('[exhibit] Failed create left a row', getSafeErrorFields(cleanupError)),
        );
        throw error;
      }
    }

    let artifact: LeanArtifact | null = null;
    let version = earlier;
    if (!earlier) {
      try {
        artifact = (await Artifact.create(fields)).toObject();
      } catch (error) {
        if (!isDuplicate(error)) {
          throw error;
        }
      }
    }
    if (!artifact) {
      [artifact, version] = await Promise.all([
        resume({ artifactId, author, deletingAt: { $exists: false } }, fields.checkAt),
        earlier ?? findCall(artifactId, callKey),
      ]);
    }
    if (!artifact) {
      return { ok: false, error: { code: 'not_found' } };
    }
    let result: ArtifactResult<ArtifactPublication>;
    try {
      if (version) {
        result = await replay({ artifact }, version, limits);
      } else {
        /** Live without this call's version: that one has been pruned, and later work is live. */
        result = await (artifact.currentVersion > 0 ? conflict(artifactId) : write(artifact));
      }
    } catch (error) {
      /**
       * The row stays unfinished, which nobody sees: the same call can still finish it, here or on
       * another server, and the sweep takes it away if none does. It may even be done there.
       */
      const replayed = await findReplay(artifactId, callKey).catch(() => null);
      if (!replayed) {
        throw error;
      }
      return replayed;
    }
    if (result.ok || result.error.code !== 'version_conflict') {
      return result;
    }
    /** Only this call creates the artifact, so whatever is live came from it. */
    const replayed = await findReplay(artifactId, callKey);
    return replayed ?? { ok: true, value: { ...result.error.current, replayed: true } };
  }

  async function publishOnce(
    input: PublishArtifactInput,
    limits: ArtifactLimits,
    reserve?: ReserveArtifactObject,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const { artifactId, baseVersion, from = baseVersion, user, files, remove, entry } = input;
    const { callKey } = input;
    const title = input.title === undefined ? undefined : parseTitle(input.title);
    if (title && !title.ok) {
      return title;
    }
    const label = input.label === undefined ? undefined : parseLabel(input.label);
    if (label && !label.ok) {
      return label;
    }
    const origin = parseOrigin(input.origin);
    if (!origin.ok) {
      return origin;
    }

    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const [artifact, source, labelled, first] = await Promise.all([
      reads.getArtifact(artifactId),
      ArtifactVersion.findOne({ artifactId, number: from }).lean<LeanArtifactVersion>(),
      label ? countLabelled(mongoose, { artifactId, currentVersion: baseVersion }) : 0,
      callKey === undefined ? null : findCall(artifactId, callKey),
    ]);
    if (!artifact) {
      return { ok: false, error: { code: 'not_found' } };
    }
    if (first) {
      return replay({ artifact, title: title?.value }, first, limits);
    }
    if (artifact.currentVersion !== baseVersion) {
      return conflict(artifactId);
    }
    if (!source || !(source.published || source.number === baseVersion)) {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    if (label && labelled >= limits.labelled) {
      return { ok: false, error: { code: 'too_many_labels' } };
    }
    const sources = buildManifest({
      kind: artifact.kind,
      source,
      files,
      remove,
      entry,
      limits: withStorage(limits, reserve),
    });
    const complete = sources.ok
      ? await withDeclared(sources.value, artifact.records === true, source, input)
      : sources;
    const manifest = complete.ok ? await withBundle(complete.value, input.build, limits) : complete;
    if (!manifest.ok) {
      /** The live version only loses its content to one that has replaced it. */
      const isReplaced = manifest.error.code === 'version_not_found' && from === baseVersion;
      return isReplaced ? conflict(artifactId) : manifest;
    }
    return commit(
      {
        user,
        reserve,
        artifact,
        manifest: manifest.value,
        label: label?.value,
        title: title?.value,
        restoredFrom: from === baseVersion ? undefined : from,
        callKey,
        origin: origin.value,
      },
      limits,
    );
  }

  async function publishArtifact(
    input: PublishArtifactInput,
    limits: ArtifactLimits,
    reserve?: ReserveArtifactObject,
  ): Promise<ArtifactResult<ArtifactPublication>> {
    const result = await publishOnce(input, limits, reserve);
    if (result.ok || input.callKey === undefined || result.error.code !== 'version_conflict') {
      return result;
    }
    return (await findReplay(input.artifactId, input.callKey)) ?? result;
  }

  return {
    createArtifact,
    publishArtifact,
    tombstoneArtifact,
    hasCreatedArtifact,
    findCreatedArtifact,
  };
}
