import { randomUUID } from 'node:crypto';
import type { TArtifactRecordChange } from 'librechat-data-provider';
import type { Model, QueryFilter, UpdateQuery } from 'mongoose';
import type { IArtifact, StoredArtifactRow } from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';

interface Target {
  /** The database id on which the caller checked the grant. */
  id: string;
  version: number;
}

interface Snapshot {
  rows: StoredArtifactRow[];
  revision: string;
}

type Status = 'saved' | 'conflict' | 'full' | 'gone';

export interface ExhibitRecordMethods {
  /** Null once this version is no longer current or the artifact is gone. */
  getArtifactRecords: (target: Target) => Promise<Snapshot | null>;
  changeArtifactRecord: (
    target: Target,
    change: TArtifactRecordChange,
    maxRows: number,
  ) => Promise<Status>;
}

function active({ id, version }: Target): QueryFilter<IArtifact> {
  return {
    ...tenantPartitionFilter('artifactRecords'),
    _id: id,
    currentVersion: version,
    isLive: true,
    records: true,
    archivedAt: { $exists: false },
    deletingAt: { $exists: false },
  };
}

export function createExhibitRecordMethods(
  mongoose: typeof import('mongoose'),
): ExhibitRecordMethods {
  async function getArtifactRecords(target: Target): Promise<Snapshot | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const found = await Artifact.findOne(active(target))
      .select('recordRevision +rows')
      .lean<IArtifact>();
    return found ? { rows: found.rows ?? [], revision: found.recordRevision ?? 'empty' } : null;
  }

  /**
   * Changes one row with a single conditional write. Independent adds can both succeed.
   * An edit must still match the row the person saw, even after a deletion and re-add.
   */
  async function changeArtifactRecord(
    target: Target,
    change: TArtifactRecordChange,
    maxRows: number,
  ): Promise<Status> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const filter = active(target);
    const { id, action } = change;
    const revision = randomUUID();
    const update: UpdateQuery<IArtifact> = { $set: { recordRevision: revision } };
    if (action === 'add') {
      filter['rows.id'] = { $ne: id };
      filter[`rows.${maxRows - 1}`] = { $exists: false };
      update.$push = { rows: { id, revision, json: JSON.stringify(change.values) } };
    } else {
      filter.rows = { $elemMatch: { id, revision: change.revision } };
      if (action === 'remove') {
        update.$pull = { rows: { id } };
      } else {
        update.$set = {
          recordRevision: revision,
          'rows.$': { id, revision, json: JSON.stringify(change.values) },
        };
      }
    }
    const result = await Artifact.updateOne(filter, update, { timestamps: false });
    if (result.matchedCount === 1) {
      return 'saved';
    }
    const current = await getArtifactRecords(target);
    if (!current) {
      return 'gone';
    }
    if (action === 'add') {
      const previous = current.rows.find((row) => row.id === id);
      if (previous) {
        /** Retrying a submission after losing the answer must not add another row. */
        return previous.json === JSON.stringify(change.values) ? 'saved' : 'conflict';
      }
      if (current.rows.length >= maxRows) {
        return 'full';
      }
    }
    return 'conflict';
  }
  return { getArtifactRecords, changeArtifactRecord };
}
