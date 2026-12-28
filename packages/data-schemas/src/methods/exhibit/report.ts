import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type {
  SaveArtifactReportInput,
  ArtifactReportKey,
  ArtifactAnswer,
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
  /** The report and whether the question `ask` was declined, in one read. Same condition. */
  getArtifactAnswer: (
    key: Omit<ArtifactReportKey, 'source'> & { ask: string },
  ) => Promise<ArtifactAnswer>;
}

export const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

export function createExhibitReportMethods(
  mongoose: typeof import('mongoose'),
): ExhibitReportMethods {
  /** Names the partition, as a query without a tenant would find the rows of all tenants. */
  const versionOf = (
    { artifactId, number, user }: Omit<ArtifactReportKey, 'source'>,
    operation: string,
  ) => ({
    ...tenantPartitionFilter(operation),
    artifactId,
    number,
    user: new Types.ObjectId(user),
  });
  const keyOf = (key: ArtifactReportKey, operation: string) => ({
    ...versionOf(key, operation),
    source: key.source,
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

  async function getArtifactAnswer({
    ask,
    ...key
  }: Omit<ArtifactReportKey, 'source'> & { ask: string }): Promise<ArtifactAnswer> {
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    /** At most two rows, found by the unique index. */
    const rows = await ArtifactReport.find(versionOf(key, 'getArtifactAnswer')).lean<
      LeanArtifactReport[]
    >();
    return {
      report: rows.find(({ source }) => source === 'viewer') ?? null,
      declined: rows.some(({ source, renderId }) => source === 'declined' && renderId === ask),
    };
  }

  return { saveArtifactReport, getArtifactReport, getArtifactAnswer };
}
