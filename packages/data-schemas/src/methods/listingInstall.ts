import { Types } from 'mongoose';
import { ResourceType, PermissionBits, ListingErrorCodes } from 'librechat-data-provider';
import type { InstallState } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IUser, IInstall, IListing, IPromptGroup, IListingVersion } from '~/types';
import type { AclPrincipal, ListingPrincipal } from './listingBrowse';
import type { ReadOptions } from './listing';
import {
  toId,
  recountInstalls,
  createSkillLease,
  markInstallsDirty,
  recountDirtyInstalls,
  releaseSkillActivations,
  COUNTED_INSTALL_STATES,
} from './installs';
import { createResourceLockMethods } from './resourceLock';
import { filterExistingSkillIds } from './skill';
import { withStoredLease } from '~/utils/lease';
import { toAcl } from './listingBrowse';
import logger from '~/config/winston';

type Id = string | Types.ObjectId;

/** An install row with plain string ids, so callers never see the storage engine's id type. */
export type InstallRecord = Omit<
  IInstall,
  '_id' | 'userId' | 'listingId' | 'versionId' | 'targetId'
> & {
  _id: string;
  userId: string;
  listingId: string;
  versionId: string;
  targetId: string;
};
type InstallRow = InstallRecord;
export type InstalledRef = Pick<InstallRecord, 'listingId' | 'targetType' | 'targetId'>;
type Principal = ListingPrincipal;

const toRecord = (row: IInstall): InstallRecord => ({
  ...row,
  _id: row._id.toString(),
  userId: row.userId.toString(),
  listingId: row.listingId.toString(),
  versionId: row.versionId.toString(),
  targetId: row.targetId.toString(),
});

/** The approved version an install is built from. */
export type InstallableVersion = Pick<
  IListingVersion,
  'version' | 'payload' | 'capabilities' | 'files' | 'requires'
> & { _id: Types.ObjectId };

export interface InstallableListing {
  listing: Pick<IListing, 'kind' | 'ownerId' | 'card'> & { _id: Types.ObjectId };
  version: InstallableVersion;
}

export type InstallableResult =
  | { ok: true; value: InstallableListing }
  | { ok: false; error: { code: typeof ListingErrorCodes.NOT_FOUND } };

export interface InstallStatusRecord {
  install: InstallRow | null;
  /** The installed copy, or the running shared version for a dependency lookup. */
  versionId?: string;
  version?: number;
  capabilities?: IListingVersion['capabilities'];
  /** The latest approved version of a listing that still accepts installs. */
  latest?: { _id: string; version: number };
}

export interface BeginInstallInput {
  userId: Id;
  listingId: Id;
  versionId: Id;
  targetType: ResourceType;
  idempotencyKey: string;
  /** The version id each dependency was shown to the user at, by listing id; kept for the repair sweep. */
  dependencies?: Record<string, string>;
}

export interface ListingInstallDeps {
  findAccessibleResources: (
    principals: AclPrincipal[],
    resourceType: ResourceType,
    requiredPermBit: number,
    resourceIds?: Types.ObjectId[],
  ) => Promise<Types.ObjectId[]>;
}

export interface ListingInstallMethods {
  /** The listing as the caller may install it: published, visible to them, with its approved version. */
  /**
   * The listing a caller may install and its latest approved version. With `metadata` the version
   * is read without `payload` and `files`, for callers that only show what it is and needs.
   */
  getInstallableListing: (
    id: Id,
    viewer: { userId: string; principals: () => Promise<Principal[]> },
    options?: ReadOptions & { metadata?: boolean },
  ) => Promise<InstallableResult>;
  getInstall: (userId: Id, listingId: Id) => Promise<InstallRow | null>;
  /** One batched read for a page: the installs among `listingIds` the user has, with their copies. */
  getInstalledListingIds: (userId: Id, listingIds: Id[]) => Promise<InstalledRef[]>;
  getInstallStatus: (
    userId: Id,
    listingId: Id,
    options?: { dependency?: boolean },
  ) => Promise<InstallStatusRecord>;
  /** Creates the row `pending` with its target id, or returns the user's existing one. */
  beginInstall: (input: BeginInstallInput) => Promise<InstallRow>;
  /**
   * Moves a row to `state` when it is in one of `from`. Returns the row as it was, so the caller
   * knows whether this call made the move; `null` means another writer got there first.
   */
  setInstallState: (params: {
    id: Id;
    state: InstallState;
    from?: InstallState[];
    versionId?: Id;
    /** Moves the row to a new copy id, for a rebuild that cannot reuse the old one. */
    targetId?: Id;
    /** Applies only while the row still points at this copy id, so a stale worker cannot overwrite a successor. */
    fromTargetId?: Id;
    /** Restarts the repair budget, for a rebuild onto a fresh copy. */
    attempts?: number;
    /** The reviewed dependency versions this attempt installs; `null` clears an earlier attempt's map. */
    dependencies?: Record<string, string> | null;
    error?: { code: string };
  }) => Promise<InstallRow | null>;
  withInstallGrant: (
    targetId: Id,
    work: (fence: () => Promise<void>) => Promise<void>,
  ) => Promise<void>;
  preserveInstallGrants: (targetType: ResourceType, targetId: Id, users: string[]) => Promise<void>;
  recordInstallGrant: (id: Id, targetId: Id, versionId: Id) => Promise<boolean>;
  deleteInstall: (id: Id, targetId: Id) => Promise<boolean>;
  /**
   * Removes every install row of a user (account erasure) and recounts the installs of the
   * listings they were on. The copies themselves are the user's own data and go with the user.
   */
  deleteUserInstalls: (userId: Id) => Promise<number>;
  /**
   * Sets a listing's install count to the number of counted install rows, so an interrupted
   * settle or uninstall is corrected by the next one. Writes only when the count changed, leaving
   * `updatedAt` alone and, on a rise, setting `installsRaisedAt` for the popular walk. Returns the count.
   */
  recountListingInstalls: (listingId: Id, attempts?: number) => Promise<number>;
  /** Marks the listing's install count as owed a recount; written before a row enters or leaves the counted states. */
  markInstallsDirty: (listingId: Id) => Promise<void>;
  /** System work: recounts up to `limit` marked listings, oldest first; see `recountDirtyInstalls`. */
  recountDirtyInstalls: (limit: number, before?: Date, attempts?: number) => Promise<number>;
  /**
   * Sets one skill override unless it would add an entry past `limit`; returns whether it was written.
   * Overrides of skills that no longer exist do not count: at the limit they are pruned first.
   */
  setSkillState: (
    userId: Id,
    skillId: Id,
    active: boolean,
    limit: number,
    keep?: (skillId: string) => boolean,
    agentId?: string,
  ) => Promise<boolean>;
  /** Drops one skill override, so a removed copy no longer counts toward the limit. */
  unsetSkillState: (userId: Id, skillId: Id) => Promise<void>;
  /** Installs of a listing by `_id`, after `after`. */
  listInstallsAfter: (params: {
    listingId: Id;
    after?: string;
    limit: number;
  }) => Promise<InstallRow[]>;
  /**
   * Flags one batch of a listing's copies disabled, found by their own `marketplace.listingId`
   * so a copy whose install row is gone (uninstalled, copy kept) is reached too. Returns the last
   * copy `_id` it flagged, or `null` when none is left after `after`.
   */
  disableListingCopies: (params: {
    listingId: Id;
    targetType: ResourceType;
    after?: string;
    limit: number;
  }) => Promise<{ last: string; ids: string[] } | null>;
  setInstallsDisabled: (ids: Id[]) => Promise<void>;
  /** After an MCP takedown: the listing's live installs lose their server and become `orphaned`. */
  orphanListingInstalls: (listingId: Id) => Promise<void>;
  /** System work: claims the oldest stale pending row that still has attempts left. */
  claimStaleInstall: (params: { before: Date; maxAttempts: number }) => Promise<InstallRow | null>;
  /** Gives back the attempt a claim took, for a row whose repair did not run. */
  releaseInstallAttempt: (id: Id) => Promise<void>;
  /**
   * Adds the agent copy `agentId` to the owners of the user's install of the skill listing:
   * `created` when that install was made under `key` (the parent's own dependency install),
   * `joined` when other copies already own it, `null` (no write) when it is the user's own install.
   */
  claimSkillActivation: (params: {
    userId: Id;
    listingId: Id;
    /** The skill copy the agent binds: a row moved to another copy is not claimed. */
    targetId: Id;
    agentId: string;
    key: string;
  }) => Promise<'created' | 'joined' | null>;
  /** Releases the skills the agent copies `agentIds` keep switched on; see `releaseSkillActivations`. */
  releaseSkillActivations: (userId: Id, agentIds: string[], except?: string[]) => Promise<boolean>;
  /**
   * Records, before the copy is written, the version an update is applying, so an interruption is
   * visible and resumable. Applies only while the row is live; returns whether it was written.
   */
  /**
   * Records an update about to write the copy, with the dependency versions it was reviewed
   * against (`null` clears an earlier map), so the repair sweep resumes it as it was submitted.
   */
  markInstallUpdating: (params: {
    id: Id;
    versionId: Id;
    dependencies?: Record<string, string> | null;
  }) => Promise<boolean>;
  /**
   * System work: claims the oldest live row whose update marker outlived its worker, bumping its
   * `updatedAt` so one failing row is retried once per window rather than every sweep.
   */
  claimStaleUpdate: (params: { before: Date }) => Promise<InstallRow | null>;
  /** Bumps a pending row's `updatedAt`, so a sweep that could not finish it moves on to later rows. */
  touchInstall: (id: Id) => Promise<void>;
  /**
   * System work: stale pending rows out of attempts. They are left `pending` so the caller can
   * remove any copy before it marks them failed.
   */
  listExhaustedInstalls: (params: {
    before: Date;
    maxAttempts: number;
    limit: number;
  }) => Promise<InstallRow[]>;
}

/** The collections whose copies carry a `marketplace` flag. */
const COPY_MODELS: Partial<Record<ResourceType, string>> = {
  [ResourceType.PROMPTGROUP]: 'PromptGroup',
  [ResourceType.SKILL]: 'Skill',
  [ResourceType.AGENT]: 'Agent',
};

const NOT_FOUND = { ok: false, error: { code: ListingErrorCodes.NOT_FOUND } } as const;

export function createListingInstallMethods(
  mongoose: typeof import('mongoose'),
  deps: ListingInstallDeps,
): ListingInstallMethods {
  const skillLease = createSkillLease(mongoose);
  const locks = createResourceLockMethods(mongoose);
  const withInstallGrant: ListingInstallMethods['withInstallGrant'] = (targetId, work) =>
    withStoredLease(locks, `listing-grant:${targetId.toString().toLowerCase()}`, work, {
      busy: () => new Error('Install grant in progress'),
      unavailable: () => {
        throw new Error('Install grant lock unavailable');
      },
      releaseFailure: () => logger.warn('Could not release the install grant lock'),
    });
  const Install = () => mongoose.models.Install as Model<IInstall>;
  const Listing = () => mongoose.models.Listing as Model<IListing>;
  const Version = () => mongoose.models.ListingVersion as Model<IListingVersion>;

  async function getInstallableListing(
    id: Id,
    viewer: { userId: string; principals: () => Promise<Principal[]> },
    options?: ReadOptions & { metadata?: boolean },
  ): Promise<InstallableResult> {
    /** Mongoose applies a read preference only when one is named. */
    const pref = <Q extends { read: (pref: string) => Q }>(query: Q): Q =>
      options?.primary ? query.read('primary') : query;
    const listingId = toId(id);
    if (!listingId) {
      return NOT_FOUND;
    }
    const listing = await pref(
      Listing().findOne(
        { _id: listingId },
        { kind: 1, state: 1, visibility: 1, ownerId: 1, card: 1, latestVersionId: 1 },
      ),
    ).lean<
      Pick<IListing, 'kind' | 'state' | 'visibility' | 'ownerId' | 'card' | 'latestVersionId'> & {
        _id: Types.ObjectId;
      }
    >();
    if (!listing || listing.state !== 'published' || !listing.latestVersionId) {
      return NOT_FOUND;
    }
    const open = listing.visibility === 'tenant' || listing.ownerId.toString() === viewer.userId;
    const [version, allowed] = await Promise.all([
      pref(
        Version().findOne(
          { _id: listing.latestVersionId, listingId, 'review.state': 'approved' },
          options?.metadata
            ? { version: 1, capabilities: 1, requires: 1 }
            : { version: 1, payload: 1, capabilities: 1, files: 1, requires: 1 },
        ),
      ).lean<InstallableVersion>(),
      open
        ? true
        : viewer
            .principals()
            .then(
              async (principals) =>
                (
                  await deps.findAccessibleResources(
                    toAcl(principals),
                    ResourceType.LISTING,
                    PermissionBits.VIEW,
                    [listingId],
                  )
                ).length > 0,
            ),
    ]);
    if (!version || !allowed) {
      return NOT_FOUND;
    }
    const { kind, ownerId, card } = listing;
    return { ok: true, value: { listing: { _id: listing._id, kind, ownerId, card }, version } };
  }

  async function getInstall(userId: Id, listingId: Id): Promise<InstallRow | null> {
    const row = await Install().findOne({ userId, listingId }).read('primary').lean<IInstall>();
    return row && toRecord(row);
  }

  async function getInstalledListingIds(userId: Id, listingIds: Id[]): Promise<InstalledRef[]> {
    if (listingIds.length === 0) {
      return [];
    }
    const rows = await Install()
      .find(
        { userId, listingId: { $in: listingIds }, state: { $in: ['active', 'needs_auth'] } },
        { listingId: 1, targetType: 1, targetId: 1 },
      )
      .lean<Array<Pick<IInstall, 'listingId' | 'targetType' | 'targetId'>>>();
    return rows.map((row) => ({
      listingId: row.listingId.toString(),
      targetType: row.targetType,
      targetId: row.targetId.toString(),
    }));
  }

  async function getInstallStatus(
    userId: Id,
    listingId: Id,
    options?: { dependency?: boolean },
  ): Promise<InstallStatusRecord> {
    const [install, listing] = await Promise.all([
      getInstall(userId, listingId),
      Listing()
        .findOne(
          { _id: listingId },
          { kind: 1, state: 1, latestVersionId: 1, latestVersion: 1, materializedVersion: 1 },
        )
        .read('primary')
        .lean<
          Pick<
            IListing,
            'kind' | 'state' | 'latestVersionId' | 'latestVersion' | 'materializedVersion'
          >
        >(),
    ]);
    /** MCP grants follow the live server. Private copies and the user's update history stay pinned. */
    const running =
      options?.dependency && listing?.kind === 'mcpServer'
        ? listing.materializedVersion
        : undefined;
    const installed = install
      ? await Version()
          .findOne(running ? { listingId, version: running } : { _id: install.versionId }, {
            version: 1,
            capabilities: 1,
          })
          .read('primary')
          .lean<Pick<IListingVersion, '_id' | 'version' | 'capabilities'>>()
      : null;
    const latest =
      listing?.state === 'published' && listing.latestVersionId && listing.latestVersion
        ? { _id: listing.latestVersionId.toString(), version: listing.latestVersion }
        : undefined;
    return {
      install,
      versionId: installed?._id.toString(),
      version: installed?.version,
      capabilities: installed?.capabilities,
      latest,
    };
  }

  async function beginInstall(input: BeginInstallInput): Promise<InstallRow> {
    const { userId, listingId, versionId, targetType, idempotencyKey } = input;
    const dependencies = input.dependencies
      ? Object.entries(input.dependencies).map(([id, version]) => ({
          listingId: id,
          versionId: version,
        }))
      : undefined;
    const existing = await getInstall(userId, listingId);
    if (existing?.state === 'failed') {
      const retried = await Install()
        .findOneAndUpdate(
          { _id: existing._id, state: 'failed' },
          {
            /** A fresh target: the failed attempt's id may still be held by a deleted copy, which would fail the retry on a duplicate key. The repair budget restarts with it. */
            $set: {
              state: 'pending',
              versionId,
              targetType,
              idempotencyKey,
              targetId: new Types.ObjectId(),
              attempts: 1,
              ...(dependencies && { dependencies }),
            },
            /** Owners of the failed copy hold nothing on the fresh one; a parent's retry claims it again. */
            $unset: {
              error: '',
              activatedBy: '',
              promptCleanupAt: '',
              grantVersion: '',
              ...(!dependencies && { dependencies: '' }),
            },
          },
          { returnDocument: 'after' },
        )
        .lean<IInstall>();
      return (retried && toRecord(retried)) ?? (await getInstall(userId, listingId)) ?? existing;
    }
    if (existing?.state === 'pending') {
      /**
       * A retry of a pending row settles the version it was given, so the durable record is
       * brought to that version and map, and a repair of an interruption rebuilds the same copy.
       * Only while the row is still pending, so a concurrent settle is not overwritten.
       */
      const current = existing.dependencies ?? [];
      const same =
        existing.versionId === versionId.toString() &&
        current.length === (dependencies?.length ?? 0) &&
        (dependencies ?? []).every(
          (dep) =>
            current.find((held) => held.listingId === dep.listingId)?.versionId === dep.versionId,
        );
      if (same) {
        return existing;
      }
      const updated = await Install()
        .findOneAndUpdate(
          { _id: existing._id, state: 'pending' },
          dependencies
            ? { $set: { versionId, dependencies } }
            : { $set: { versionId }, $unset: { dependencies: '' } },
          { returnDocument: 'after' },
        )
        .lean<IInstall>();
      return (updated && toRecord(updated)) ?? (await getInstall(userId, listingId)) ?? existing;
    }
    if (existing) {
      return existing;
    }
    try {
      const created = await Install().create({
        userId,
        listingId,
        versionId,
        targetType,
        targetId: new Types.ObjectId(),
        state: 'pending',
        idempotencyKey,
        attempts: 1,
        ...(dependencies && { dependencies }),
      });
      return toRecord(created.toObject() as IInstall);
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }
      const raced = await getInstall(userId, listingId);
      if (!raced) {
        throw error;
      }
      return raced;
    }
  }

  async function setInstallState(params: {
    id: Id;
    state: InstallState;
    from?: InstallState[];
    versionId?: Id;
    /** Moves the row to a new copy id, for a rebuild that cannot reuse the old one. */
    targetId?: Id;
    /** Applies only while the row still points at this copy id, so a stale worker cannot overwrite a successor. */
    fromTargetId?: Id;
    /** Restarts the repair budget, for a rebuild onto a fresh copy. */
    attempts?: number;
    /** The reviewed dependency versions this attempt installs; `null` clears an earlier attempt's map. */
    dependencies?: Record<string, string> | null;
    error?: { code: string };
  }): Promise<InstallRow | null> {
    const map = params.dependencies;
    const dependencies = map
      ? Object.entries(map).map(([listingId, versionId]) => ({ listingId, versionId }))
      : undefined;
    const prev = await Install()
      .findOneAndUpdate(
        {
          _id: params.id,
          ...(params.from && { state: { $in: params.from } }),
          ...(params.fromTargetId && { targetId: params.fromTargetId }),
        },
        {
          $set: {
            state: params.state,
            ...(params.versionId && { versionId: params.versionId }),
            ...(params.targetId && { targetId: params.targetId }),
            ...(params.attempts !== undefined && { attempts: params.attempts }),
            ...(params.error && { error: params.error }),
            ...(dependencies && { dependencies }),
          },
          ...((!params.error || map === null || params.versionId || params.targetId) && {
            $unset: {
              ...(!params.error && { error: '' }),
              ...(map === null && { dependencies: '' }),
              /** The row moving to a version settles any update that was writing it. */
              ...(params.versionId && { updating: '' }),
              ...(params.targetId && { promptCleanupAt: '', grantVersion: '' }),
            },
          }),
        },
        { returnDocument: 'before' },
      )
      .lean<IInstall>();
    if (
      prev &&
      COUNTED_INSTALL_STATES.includes(prev.state) !== COUNTED_INSTALL_STATES.includes(params.state)
    ) {
      await markInstallsDirty(mongoose, [prev.listingId]);
    }
    return prev && toRecord(prev);
  }

  async function deleteInstall(id: Id, targetId: Id): Promise<boolean> {
    const row = await Install()
      .findOneAndDelete({ _id: id, targetId }, { projection: { listingId: 1, state: 1 } })
      .lean<Pick<IInstall, 'listingId' | 'state'>>();
    if (row && COUNTED_INSTALL_STATES.includes(row.state)) {
      await markInstallsDirty(mongoose, [row.listingId]);
    }
    return row != null;
  }

  async function deleteUserInstalls(userId: Id): Promise<number> {
    const rows = await Install()
      .find({ userId }, { listingId: 1 })
      .read('primary')
      .lean<Array<Pick<IInstall, '_id' | 'listingId'>>>();
    const listings = rows.map((row) => row.listingId);
    await markInstallsDirty(mongoose, listings);
    const result = await Install().deleteMany({ _id: { $in: rows.map((row) => row._id) } });
    if (result.deletedCount) {
      await markInstallsDirty(mongoose, listings);
    }
    return result.deletedCount;
  }

  async function setSkillState(
    userId: Id,
    skillId: Id,
    active: boolean,
    limit: number,
    keep?: (skillId: string) => boolean,
    agentId?: string,
  ): Promise<boolean> {
    if (agentId) {
      return skillLease(skillId, async (fence) => {
        /** A delayed activation cannot switch a skill back on after the agent released it. */
        if (
          !(await Install()
            .exists({ userId, targetId: skillId, activatedBy: agentId })
            .read('primary'))
        ) {
          return false;
        }
        await fence();
        return writeSkillState(userId, skillId, active, limit, keep);
      });
    }
    return writeSkillState(userId, skillId, active, limit, keep);
  }

  async function writeSkillState(
    userId: Id,
    skillId: Id,
    active: boolean,
    limit: number,
    keep?: (skillId: string) => boolean,
  ): Promise<boolean> {
    const User = mongoose.models.User as Model<IUser>;
    const key = `skillStates.${skillId}`;
    const write = async (): Promise<boolean> => {
      const { matchedCount } = await User.updateOne(
        {
          _id: userId,
          $or: [
            { [key]: { $exists: true } },
            {
              $expr: {
                $lt: [{ $size: { $objectToArray: { $ifNull: ['$skillStates', {}] } } }, limit],
              },
            },
          ],
        },
        { $set: { [key]: active } },
      );
      return matchedCount > 0;
    };
    if (await write()) {
      return true;
    }
    /** Pruning deletes overrides, so both reads come from the primary: a lagging secondary could
     *  miss a fresh copy and drop its explicit off state. */
    const user = await User.findById(userId, { skillStates: 1 })
      .read('primary')
      .lean<{ skillStates?: Record<string, boolean> }>();
    const ids = Object.keys(user?.skillStates ?? {});
    const live = new Set(await filterExistingSkillIds(mongoose, ids, keep, true));
    const orphans = ids.filter((id) => !live.has(id.toLowerCase()));
    if (orphans.length === 0) {
      return false;
    }
    await User.updateOne(
      { _id: userId },
      { $unset: Object.fromEntries(orphans.map((id) => [`skillStates.${id}`, ''])) },
    );
    return write();
  }

  async function unsetSkillState(userId: Id, skillId: Id): Promise<void> {
    const User = mongoose.models.User as Model<IUser>;
    await User.updateOne({ _id: userId }, { $unset: { [`skillStates.${skillId}`]: '' } });
  }

  async function listInstallsAfter(params: {
    listingId: Id;
    after?: string;
    limit: number;
  }): Promise<InstallRow[]> {
    const after = params.after ? toId(params.after) : null;
    return (
      Install()
        .find({ listingId: params.listingId, ...(after && { _id: { $gt: after } }) })
        /** Cursor scan drives takedown completion: a lagging secondary could skip a fresh install. */
        .read('primary')
        .sort({ _id: 1 })
        .limit(params.limit)
        .lean<InstallRow[]>()
    );
  }

  async function disableListingCopies(params: {
    listingId: Id;
    targetType: ResourceType;
    after?: string;
    limit: number;
  }): Promise<{ last: string; ids: string[] } | null> {
    const name = COPY_MODELS[params.targetType];
    const after = params.after ? toId(params.after) : null;
    if (!name) {
      return null;
    }
    const model = mongoose.models[name] as Model<{ marketplace?: IPromptGroup['marketplace'] }>;
    const rows = await model
      .find(
        { 'marketplace.listingId': params.listingId, ...(after && { _id: { $gt: after } }) },
        { _id: 1 },
      )
      /** Cursor scan drives copy disabling: a lagging secondary could miss a newly created copy. */
      .read('primary')
      .sort({ _id: 1 })
      .limit(params.limit)
      .lean<Array<{ _id: Types.ObjectId }>>();
    if (rows.length === 0) {
      return null;
    }
    await model.updateMany(
      { _id: { $in: rows.map((row) => row._id) } },
      { $set: { 'marketplace.disabled': true } },
      { timestamps: false },
    );
    const ids = rows.map((row) => row._id.toString());
    return { last: ids[ids.length - 1], ids };
  }

  async function setInstallsDisabled(ids: Id[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    /**
     * A pending row is left alone: its installer may still be making the copy, and only the
     * repair sweep (under the install lock, and it skips a removed listing) removes a partial
     * copy before it fails the row.
     */
    await Install().updateMany(
      { _id: { $in: ids }, state: { $in: ['active', 'needs_auth'] } },
      { $set: { state: 'disabled' } },
    );
  }

  async function orphanListingInstalls(listingId: Id): Promise<void> {
    /** A pending grant becomes a counted orphan when the shared server goes away. */
    await markInstallsDirty(mongoose, [listingId]);
    const result = await Install().updateMany(
      {
        listingId: new Types.ObjectId(listingId.toString()),
        state: { $in: ['pending', 'active', 'needs_auth'] },
      },
      { $set: { state: 'orphaned' } },
    );
    if (result.modifiedCount) {
      await markInstallsDirty(mongoose, [listingId]);
    }
  }

  async function claimStaleInstall(params: {
    before: Date;
    maxAttempts: number;
  }): Promise<InstallRow | null> {
    const row = await Install()
      .findOneAndUpdate(
        {
          state: 'pending',
          updatedAt: { $lt: params.before },
          attempts: { $lt: params.maxAttempts },
        },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after', sort: { updatedAt: 1 } },
      )
      .lean<IInstall>();
    return row && toRecord(row);
  }

  async function markInstallUpdating(params: {
    id: Id;
    versionId: Id;
    dependencies?: Record<string, string> | null;
  }): Promise<boolean> {
    const map = params.dependencies;
    const dependencies = map
      ? Object.entries(map).map(([listingId, versionId]) => ({ listingId, versionId }))
      : undefined;
    const { matchedCount } = await Install().updateOne(
      { _id: params.id, state: { $in: ['active', 'needs_auth'] } },
      {
        $set: {
          updating: { versionId: params.versionId.toString() },
          ...(dependencies && { dependencies }),
        },
        ...(map === null && { $unset: { dependencies: '' } }),
      },
    );
    return matchedCount > 0;
  }

  async function claimStaleUpdate(params: { before: Date }): Promise<InstallRow | null> {
    const row = await Install()
      .findOneAndUpdate(
        {
          state: { $in: ['active', 'needs_auth'] },
          'updating.versionId': { $exists: true },
          updatedAt: { $lt: params.before },
        },
        { $set: { updatedAt: new Date() } },
        { returnDocument: 'after', sort: { updatedAt: 1 } },
      )
      .lean<IInstall>();
    return row && toRecord(row);
  }

  async function releaseInstallAttempt(id: Id): Promise<void> {
    await Install().updateOne(
      { _id: id, state: 'pending', attempts: { $gt: 0 } },
      { $inc: { attempts: -1 } },
    );
  }

  async function claimSkillActivation(params: {
    userId: Id;
    listingId: Id;
    /** The skill copy the agent binds: a row moved to another copy is not claimed. */
    targetId: Id;
    agentId: string;
    key: string;
  }): Promise<'created' | 'joined' | null> {
    const { userId, listingId, agentId, key } = params;
    const targetId = toId(params.targetId);
    if (!targetId) {
      return null;
    }
    return skillLease(targetId, async (fence) => {
      const owner = { $addToSet: { activatedBy: agentId } };
      const created = await Install().updateOne(
        { userId, listingId, targetId, idempotencyKey: key },
        owner,
      );
      if (created.matchedCount > 0) {
        return 'created';
      }
      /** A row once owned stays joinable after its last owner goes, so a release cannot strand a new consumer. */
      await fence();
      const joined = await Install().updateOne(
        { userId, listingId, targetId, activatedBy: { $exists: true } },
        owner,
      );
      return joined.matchedCount > 0 ? 'joined' : null;
    });
  }

  async function touchInstall(id: Id): Promise<void> {
    await Install().updateOne({ _id: id, state: 'pending' }, { $set: { updatedAt: new Date() } });
  }

  async function listExhaustedInstalls(params: {
    before: Date;
    maxAttempts: number;
    limit: number;
  }): Promise<InstallRow[]> {
    const rows = await Install()
      .find({
        state: 'pending',
        updatedAt: { $lt: params.before },
        attempts: { $gte: params.maxAttempts },
      })
      .sort({ updatedAt: 1 })
      .limit(params.limit)
      .lean<IInstall[]>();
    return rows.map(toRecord);
  }

  return {
    getInstallableListing,
    getInstall,
    getInstalledListingIds,
    getInstallStatus,
    beginInstall,
    setInstallState,
    // A user grant may be changed after it lands but before its completion is recorded.
    // Preserve that decision even if the worker that wrote the grant never returns.
    withInstallGrant,
    async preserveInstallGrants(targetType, targetId, users) {
      // The permission hook runs before the ACL write, also on transactional deployments.
      await withInstallGrant(targetId, async (fence) => {
        await fence();
        await Install().updateMany(
          { targetType, targetId, userId: { $in: users }, state: 'pending', grantVersion: null },
          { $set: { grantVersion: 'changed' } },
        );
      });
    },
    async recordInstallGrant(id, targetId, versionId) {
      const result = await Install().updateOne(
        { _id: id, targetId, versionId, state: 'pending', grantVersion: null },
        { $set: { grantVersion: versionId.toString() } },
      );
      return result.modifiedCount === 1;
    },
    deleteInstall,
    deleteUserInstalls,
    recountListingInstalls: (listingId, attempts) => recountInstalls(mongoose, listingId, attempts),
    markInstallsDirty: (listingId) => markInstallsDirty(mongoose, [listingId]),
    recountDirtyInstalls: (limit, before, attempts) =>
      recountDirtyInstalls(mongoose, limit, before, attempts),
    setSkillState,
    unsetSkillState,
    listInstallsAfter,
    disableListingCopies,
    setInstallsDisabled,
    orphanListingInstalls,
    claimStaleInstall,
    markInstallUpdating,
    claimStaleUpdate,
    releaseInstallAttempt,
    claimSkillActivation,
    releaseSkillActivations: (userId, agentIds, except) =>
      releaseSkillActivations(skillLease, mongoose, userId, agentIds, except),
    touchInstall,
    listExhaustedInstalls,
  };
}
