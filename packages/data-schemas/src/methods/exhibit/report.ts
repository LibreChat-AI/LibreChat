import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type {
  SaveArtifactReportInput,
  ArtifactReportKey,
  IArtifactReport,
  LeanArtifactReport,
} from '~/types/exhibit';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '~/methods/channelIndexes';

export interface ExhibitReportMethods {
  /** Replaces what this person reported before about the version. */
  saveArtifactReport: (input: SaveArtifactReportInput) => Promise<void>;
  /** The caller has checked that this person may see the artifact now. */
  getArtifactReport: (key: ArtifactReportKey) => Promise<LeanArtifactReport | null>;
}

const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

export function createExhibitReportMethods(
  mongoose: typeof import('mongoose'),
): ExhibitReportMethods {
  /** Names the partition, as a query without a tenant would find the rows of all tenants. */
  const keyOf = ({ artifactId, number, user, source }: ArtifactReportKey, operation: string) => ({
    ...tenantPartitionFilter(operation),
    artifactId,
    number,
    source,
    user: new Types.ObjectId(user),
  });

  /** Without the unique index, two first reports would make two rows. */
  const ensureIndexes = createChannelIndexGate(() => [mongoose.models.ArtifactReport]);

  async function saveArtifactReport(input: SaveArtifactReportInput): Promise<void> {
    const { renderId, expiresAt } = input;
    const { status, errors, failedRequests, violations, signals } = input.report;
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    const save = () =>
      ArtifactReport.updateOne(
        keyOf(input, 'saveArtifactReport'),
        {
          $set: {
            status,
            errors,
            renderId,
            expiresAt,
            violations,
            failedRequests,
            ...(signals && { signals }),
          },
          ...(!signals && { $unset: { signals: 1 } }),
        },
        { upsert: true, runValidators: true },
      );
    await ensureIndexes();
    try {
      await save();
    } catch (error) {
      if (!isDuplicate(error)) {
        throw error;
      }
      /** Two first reports at once: one made the row, which the other now finds. */
      await save();
    }
  }

  async function getArtifactReport(key: ArtifactReportKey): Promise<LeanArtifactReport | null> {
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    return ArtifactReport.findOne(keyOf(key, 'getArtifactReport')).lean<LeanArtifactReport>();
  }

  return { saveArtifactReport, getArtifactReport };
}
