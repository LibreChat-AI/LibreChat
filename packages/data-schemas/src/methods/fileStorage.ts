import { FileContext } from 'librechat-data-provider';
import type { QueryFilter, Model } from 'mongoose';
import type {
  FileStorageClaim,
  FileSearchUpload,
  FileProvisionClaim,
  FileProvisionCommit,
  FileStorageDeleteClaim,
  IMongoFile,
} from '~/types/file';
import { findReusedFiles, isPurgeDeferredByReuse, isPurgeIntact } from './usedFiles';
import { createDatabaseClock } from './resourceLock';
import { fileContentUpdate } from './fileContent';

function claimFilter(data: FileStorageClaim): QueryFilter<IMongoFile> {
  if (
    typeof data.file_id !== 'string' ||
    data.file_id.trim().length === 0 ||
    typeof data.userId !== 'string' ||
    !/^[a-f\d]{24}$/i.test(data.userId) ||
    typeof data.token !== 'string' ||
    data.token.trim().length === 0 ||
    (data.tenantId != null &&
      (typeof data.tenantId !== 'string' || data.tenantId.trim().length === 0))
  ) {
    throw new Error('A valid file storage owner scope and claim token are required');
  }
  return {
    file_id: data.file_id,
    user: data.userId,
    $and: [{ tenantId: data.tenantId ?? null }],
  };
}

/**
 * The search uploads behind a file's provisioning claims, or null unless every claim belongs to
 * a search upload that has finished. A claim that says nothing about itself, such as a code
 * upload's or one written by an older version, is never treated as finished.
 */
export function getSettledSearchUploads(
  operations: IMongoFile['storageOperations'],
  settledBefore?: Date,
): FileSearchUpload[] | null {
  const uploads: FileSearchUpload[] = [];
  for (const token of operations?.provisioning ?? []) {
    const upload = operations?.searchUploads?.find((entry) => entry.token === token);
    if (!upload?.namespace) return null;
    const expired = settledBefore != null && upload.startedAt <= settledBefore;
    if (upload.answered !== true && !expired) return null;
    uploads.push(upload);
  }
  return uploads;
}

export type FileClaimsQuery = { userId: string; tenantId?: string | null; fileIds: string[] };
export type FileClaims = Pick<IMongoFile, 'file_id' | 'storageOperations'>;

type DeleteState = {
  updatedAt?: Date;
  resumed: boolean;
  intact?: true;
  intactAt?: Date;
  complete?: true;
  searchUploads?: FileSearchUpload[];
};
type DeleteRelease = FileStorageClaim & {
  retainDeletion: boolean;
  restoreIntact?: boolean;
  restoreIntactAt?: Date;
  finished?: true;
  complete?: true;
};

/** All replicas must agree on storage ownership, independent of the configurable Trash sweep.
 * Legacy workers never renew. Start their longer grace period on first observation. */
export function deletionCutoff(now: Date, legacy = false): Date {
  return new Date(now.getTime() - (legacy ? 24 * 3_600_000 : 15 * 60_000));
}

type ProvisionRelease = FileStorageClaim & { deletionToken?: string };

/** Only another delete of the same file may overlap an interrupted delete. */
export function createFileStorageMethods(mongoose: typeof import('mongoose')): {
  acquireFileProvision: (data: FileProvisionClaim) => Promise<boolean>;
  settleFileProvision: (data: FileStorageClaim) => Promise<boolean>;
  releaseFileProvision: (data: ProvisionRelease) => Promise<boolean>;
  commitFileProvision: (data: FileProvisionCommit) => Promise<boolean>;
  acquireFileDeletion: (data: FileStorageDeleteClaim) => Promise<DeleteState | null>;
  renewFileDeletion: (data: FileStorageClaim) => Promise<boolean>;
  releaseFileDeletion: (data: DeleteRelease) => Promise<boolean>;
  /** The files among these, all of one owner, that an upload still holds. */
  getClaimedFiles: (data: FileClaimsQuery) => Promise<FileClaims[]>;
} {
  const readTime = createDatabaseClock(mongoose);

  async function acquireFileProvision(data: FileProvisionClaim): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const result = await File.updateOne(
      {
        ...claimFilter(data),
        'storageOperations.deletionPending': { $ne: true },
        'storageOperations.deleting': { $exists: false },
      },
      {
        $addToSet: { 'storageOperations.provisioning': data.token },
        ...(data.search && {
          $push: {
            'storageOperations.searchUploads': {
              token: data.token,
              namespace: data.search.namespace,
              startedAt: new Date(),
            },
          },
        }),
        $unset: { expiresAt: '' },
      },
      { timestamps: false },
    );
    return result.matchedCount === 1;
  }

  /** Records that a search upload was answered, although what it stored is unknown. */
  async function settleFileProvision(data: FileStorageClaim): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const result = await File.updateOne(
      { ...claimFilter(data), 'storageOperations.searchUploads.token': data.token },
      { $set: { 'storageOperations.searchUploads.$.answered': true } },
      { timestamps: false },
    );
    return result.matchedCount === 1;
  }

  /** Safe releases also discard unfinished snapshots when the last claimant leaves. */
  async function releaseFileProvision(data: ProvisionRelease): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const scope = claimFilter(data);
    if (data.deletionToken) scope['storageOperations.deleting'] = data.deletionToken;
    const disposable: QueryFilter<IMongoFile> = {
      context: FileContext.execute_code_snapshot,
      filepath: { $exists: false },
      bytes: { $exists: false },
      storageKey: { $exists: false },
      'storageOperations.provisioning': [data.token],
      'storageOperations.deletionPending': { $ne: true },
      'storageOperations.deleting': { $exists: false },
    };
    for (;;) {
      if (!data.deletionToken) {
        const deleted = await File.deleteOne({ ...scope, ...disposable });
        if (deleted.deletedCount === 1) return true;
      }
      const result = await File.updateOne(
        // A concurrent release can leave us as the last claimant after the delete missed.
        { ...scope, $nor: [disposable] },
        {
          $pull: {
            'storageOperations.provisioning': data.token,
            'storageOperations.searchUploads': { token: data.token },
          },
        },
        { timestamps: false },
      );
      if (result.matchedCount === 1) return true;
      if (data.deletionToken) return false;
      // A lost delete acknowledgement must be safe to retry without recreating the row.
      if ((await File.exists(scope)) == null) return true;
    }
  }

  async function commitFileProvision(data: FileProvisionCommit): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    if (data.releaseOnly) {
      return (
        (await File.exists({
          ...claimFilter(data.claim),
          'storageOperations.provisioning': data.claim.token,
          'storageOperations.deletionPending': { $ne: true },
          'storageOperations.deleting': { $exists: false },
        })) != null
      );
    }
    const update: Record<string, unknown> = {};
    if (data.output) {
      const { file } = data.output;
      if (
        file.file_id !== data.claim.file_id ||
        file.user !== data.claim.userId ||
        (file.tenantId ?? null) !== (data.claim.tenantId ?? null)
      ) {
        throw new Error('Generated output does not match its storage claim');
      }
      Object.assign(update, file);
      delete update.file_id;
    }
    if (data.code) {
      const { routeKey, ref, legacyRef } = data.code;
      if (!routeKey || routeKey.includes('.') || routeKey.startsWith('$')) {
        throw new Error('Invalid code environment route key');
      }
      update[`metadata.codeEnvRefs.${routeKey}`] = ref;
      if (legacyRef) update['metadata.codeEnvRef'] = legacyRef;
    }
    if (data.embedded === true) update.embedded = true;
    if (Object.keys(update).length === 0) throw new Error('Missing provisioning result');
    const content = fileContentUpdate(update);
    if (data.entityId) {
      const owners = content.$addToSet?.['metadata.embeddedEntities']?.$each ?? [];
      content.$addToSet = { 'metadata.embeddedEntities': { $each: [...owners, data.entityId] } };
    }
    const result = await File.updateOne(
      {
        ...claimFilter(data.claim),
        'storageOperations.provisioning': data.claim.token,
        'storageOperations.deletionPending': { $ne: true },
        'storageOperations.deleting': { $exists: false },
        ...(data.output?.sourceDispatchedAt != null
          ? {
              $or: [
                { 'metadata.sourceDispatchedAt': { $exists: false } },
                { 'metadata.sourceDispatchedAt': { $lte: data.output.sourceDispatchedAt } },
              ],
            }
          : {}),
      },
      {
        ...content,
        $unset: { expiresAt: '' },
      },
    );
    return result.matchedCount === 1;
  }

  async function acquireFileDeletion(data: FileStorageDeleteClaim): Promise<DeleteState | null> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const snapshot: QueryFilter<IMongoFile> = {
      ...claimFilter(data),
      updatedAt: data.updatedAt ?? { $exists: false },
      // v0.8.9 increments usage without advancing updatedAt.
      ...(data.purgeClaim && {
        purgeStartedAt: data.purgeClaim.startedAt,
        usage: data.purgeClaim.usage,
      }),
      // An expiry-driven delete only goes ahead while the file is still dated as the deleter saw
      // it and no holder has marked it since, so a hold that landed first keeps the file.
      ...(data.expiredAt != null
        ? { expiredAt: new Date(data.expiredAt), retentionHold: null }
        : {}),
    };
    const free = { 'storageOperations.deleting': { $exists: false } };
    const idle = { 'storageOperations.provisioning.0': { $exists: false } };
    const claim = (filter: QueryFilter<IMongoFile>, takeover = false) =>
      File.findOneAndUpdate(
        { ...snapshot, ...filter },
        {
          $set: {
            'storageOperations.deleting': data.token,
            'storageOperations.deletionPending': true,
          },
          // Invalidate pre-upgrade deleters' content snapshots too. They do not check receipts.
          $currentDate: {
            'storageOperations.heartbeat': true,
            ...(takeover && { updatedAt: true }),
          },
          $unset: {
            expiresAt: '',
            ...(!data.purgeClaim && { purgeIntact: '', purgeIntactAt: '' }),
            'storageOperations.observedToken': '',
            'storageOperations.firstSeen': '',
            'storageOperations.deletionReceipt': '',
          },
        },
        { returnDocument: takeover ? 'after' : 'before', timestamps: false },
      )
        .select({
          updatedAt: 1,
          trashedAt: 1,
          trashUsage: 1,
          trashUsageAt: 1,
          expiredAt: 1,
          trashUploadExpiry: 1,
          purgeStartedAt: 1,
          purgeIntact: 1,
          purgeIntactAt: 1,
          'storageOperations.deletionPending': 1,
          'storageOperations.deletionComplete': 1,
        })
        .lean();
    let searchUploads: FileSearchUpload[] = [];
    let result = await claim({ ...free, ...idle });
    let takeover = false;
    if (!result) {
      const held = await File.findOne(snapshot)
        .select({
          storageOperations: 1,
          context: 1,
          'metadata.codeEnvRef': 1,
          'metadata.codeEnvRefs': 1,
        })
        .lean();
      if (!held) return null;
      const ops = held.storageOperations;
      const settled = getSettledSearchUploads(ops, data.searchSettledBefore);
      if (!settled) return null;
      searchUploads = settled;
      const provisioning = settled.length
        ? { 'storageOperations.provisioning': { $eq: settled.map(({ token }) => token) } }
        : idle;
      if (!ops?.deleting) {
        result = await claim({ ...free, ...provisioning });
      } else {
        // Re-uploaded copies have their own sessions. An older output can instead point to
        // a mutable sandbox path, so do not overlap its delete without an upload receipt.
        if (held.context === FileContext.execute_code) {
          // Reconciliation can clear a reference without advancing updatedAt.
          if (data.unverifiedCodeRef) return null;
          const refs = [
            held.metadata?.codeEnvRef,
            ...Object.values(held.metadata?.codeEnvRefs ?? {}),
          ];
          if (refs.some((ref) => ref && !Number.isFinite(ref.provisionedAt))) return null;
        }
        const owner = { _id: held._id, 'storageOperations.deleting': ops.deleting };
        if (!ops.heartbeat && (ops.observedToken !== ops.deleting || !ops.firstSeen)) {
          // A legacy release may leave our observation behind for an entirely different token.
          await File.updateOne(
            {
              ...snapshot,
              ...owner,
              'storageOperations.heartbeat': null,
              $or: [
                { 'storageOperations.observedToken': { $ne: ops.deleting } },
                { 'storageOperations.firstSeen': null },
              ],
            },
            {
              $set: { 'storageOperations.observedToken': ops.deleting },
              $currentDate: { 'storageOperations.firstSeen': true },
            },
            { timestamps: false },
          );
          return null;
        }
        const now = await readTime();
        const stale = ops.heartbeat
          ? {
              'storageOperations.heartbeat': { $eq: ops.heartbeat, $lte: deletionCutoff(now) },
            }
          : {
              'storageOperations.heartbeat': null,
              'storageOperations.observedToken': ops.deleting,
              'storageOperations.firstSeen': {
                $eq: ops.firstSeen,
                $lte: deletionCutoff(now, true),
              },
            };
        takeover = true;
        result = await claim({ ...owner, ...provisioning, ...stale }, true);
      }
    }
    if (!result) return null;
    const resumed = takeover || result.storageOperations?.deletionPending === true;
    const intactAt = !resumed && isPurgeIntact(result) ? result.purgeStartedAt : undefined;
    if (data.purgeClaim) {
      // A new holder can be saved without touching usage. Check under the
      // storage claim before authorizing any provider to remove a copy.
      const file = {
        file_id: data.file_id,
        user: data.userId,
        trashedAt: result.trashedAt,
        trashUsage: result.trashUsage,
        trashUsageAt: result.trashUsageAt,
        expiredAt: result.expiredAt,
        trashUploadExpiry: result.trashUploadExpiry,
      };
      let allowed = false;
      try {
        const reused = await findReusedFiles(mongoose, [file], data.tenantId ?? null);
        if (
          !isPurgeDeferredByReuse(
            file,
            reused,
            data.purgeClaim.startedAt,
            data.purgeClaim.retentionMs,
          )
        ) {
          // A stopped verification has not touched storage. Give up the proof
          // only once this token can actually start removing copies.
          const ready = await File.updateOne(
            {
              _id: result._id,
              'storageOperations.deleting': data.token,
              purgeStartedAt: data.purgeClaim.startedAt,
              usage: data.purgeClaim.usage,
            },
            { $unset: { purgeIntact: '', purgeIntactAt: '' } },
            { timestamps: false },
          );
          allowed = ready.matchedCount === 1;
        }
      } finally {
        if (!allowed) await releaseFileDeletion({ ...data, retainDeletion: resumed });
      }
      if (!allowed) return null;
    }
    return {
      resumed,
      ...(intactAt && { intact: true, intactAt }),
      ...(takeover && { updatedAt: result.updatedAt }),
      ...(searchUploads.length > 0 && { searchUploads }),
      ...(resumed && result.storageOperations?.deletionComplete === true ? { complete: true } : {}),
    };
  }

  async function renewFileDeletion(data: FileStorageClaim): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const result = await File.updateOne(
      { ...claimFilter(data), 'storageOperations.deleting': data.token },
      { $currentDate: { 'storageOperations.heartbeat': true } },
      { timestamps: false },
    );
    return result.matchedCount === 1;
  }

  async function releaseFileDeletion(data: DeleteRelease): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const complete = data.retainDeletion && data.complete === true;
    const restoreIntactAt =
      !data.retainDeletion && data.restoreIntact === true ? data.restoreIntactAt : undefined;
    const result = await File.updateOne(
      { ...claimFilter(data), 'storageOperations.deleting': data.token },
      {
        $set: {
          ...(complete && { 'storageOperations.deletionComplete': true }),
          ...(restoreIntactAt && { purgeIntact: true, purgeIntactAt: restoreIntactAt }),
          ...(data.finished && { 'storageOperations.deletionReceipt': data.token }),
        },
        $unset: {
          'storageOperations.deleting': '',
          'storageOperations.heartbeat': '',
          ...(!data.retainDeletion && {
            'storageOperations.deletionPending': '',
            'storageOperations.deletionComplete': '',
          }),
        },
      },
      { timestamps: false },
    );
    if (result.matchedCount === 1) return true;
    // A lost release acknowledgement must not clear pending intent or a newer token.
    return (
      (await File.exists({
        ...claimFilter(data),
        'storageOperations.deleting': { $exists: false },
        ...(complete && { 'storageOperations.deletionComplete': true }),
        ...(data.finished && { 'storageOperations.deletionReceipt': data.token }),
      })) != null
    );
  }

  async function getClaimedFiles(data: FileClaimsQuery): Promise<FileClaims[]> {
    const File = mongoose.models.File as Model<IMongoFile>;
    return File.find({
      file_id: { $in: data.fileIds },
      user: data.userId,
      tenantId: data.tenantId ?? null,
      'storageOperations.provisioning.0': { $exists: true },
    })
      .select({ _id: 0, file_id: 1, storageOperations: 1 })
      .lean<FileClaims[]>();
  }

  return {
    acquireFileProvision,
    settleFileProvision,
    releaseFileProvision,
    commitFileProvision,
    acquireFileDeletion,
    renewFileDeletion,
    releaseFileDeletion,
    getClaimedFiles,
  };
}

export type FileStorageMethods = ReturnType<typeof createFileStorageMethods>;
