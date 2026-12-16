import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type {
  ArtifactReport,
  ArtifactReportKey,
  IArtifactReport,
  LeanArtifactReport,
} from '~/types/exhibit';

export interface ExhibitReportMethods {
  /** Replaces what this person reported before about the version. */
  saveArtifactReport: (
    key: ArtifactReportKey,
    renderId: string,
    report: ArtifactReport,
  ) => Promise<void>;
  /** The caller has checked that this person may see the artifact now. */
  getArtifactReport: (key: ArtifactReportKey) => Promise<LeanArtifactReport | null>;
}

const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

export function createExhibitReportMethods(
  mongoose: typeof import('mongoose'),
): ExhibitReportMethods {
  const keyOf = ({ artifactId, number, user, source }: ArtifactReportKey) => ({
    artifactId,
    number,
    source,
    user: new Types.ObjectId(user),
  });

  async function saveArtifactReport(
    key: ArtifactReportKey,
    renderId: string,
    { status, errors, failedRequests, violations, signals }: ArtifactReport,
  ): Promise<void> {
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    const save = () =>
      ArtifactReport.updateOne(
        keyOf(key),
        {
          $set: {
            status,
            errors,
            renderId,
            violations,
            failedRequests,
            ...(signals && { signals }),
          },
          ...(!signals && { $unset: { signals: 1 } }),
        },
        { upsert: true, runValidators: true },
      );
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
    return ArtifactReport.findOne(keyOf(key)).lean<LeanArtifactReport>();
  }

  return { saveArtifactReport, getArtifactReport };
}
