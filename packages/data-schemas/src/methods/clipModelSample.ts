import type { Model } from 'mongoose';
import type { IClipModelSample, ClipModelSampleRecord, ClipModelSampleState } from '~/types';

export interface ClipModelSampleMethods {
  /** What is stored for the model (picture and/or failure state), or null. */
  findClipModelSample: (modelId: string) => Promise<ClipModelSampleState | null>;
  /** Stores the picture and clears the failure state. */
  saveClipModelSample: (sample: ClipModelSampleRecord) => Promise<void>;
  /** Counts one failed attempt and sets when the model may be tried again (epoch ms). */
  recordClipModelSampleFailure: (
    modelId: string,
    failureCode: string,
    retryAt: number,
  ) => Promise<void>;
}

export function createClipModelSampleMethods(
  mongoose: typeof import('mongoose'),
): ClipModelSampleMethods {
  const model = (): Model<IClipModelSample> =>
    mongoose.models.ClipModelSample as Model<IClipModelSample>;

  async function findClipModelSample(modelId: string): Promise<ClipModelSampleState | null> {
    const found = await model().findOne({ modelId }).lean();
    if (!found) {
      return null;
    }
    return {
      modelId: found.modelId,
      ...(found.mime && found.base64 ? { mime: found.mime, base64: found.base64 } : {}),
      failures: found.failures ?? 0,
      ...(found.retryAt ? { retryAt: found.retryAt.getTime() } : {}),
      ...(found.failureCode ? { failureCode: found.failureCode } : {}),
    };
  }

  async function saveClipModelSample(sample: ClipModelSampleRecord): Promise<void> {
    await model().updateOne(
      { modelId: sample.modelId },
      {
        $set: { mime: sample.mime, base64: sample.base64, failures: 0 },
        $unset: { retryAt: '', failureCode: '' },
      },
      { upsert: true },
    );
  }

  async function recordClipModelSampleFailure(
    modelId: string,
    failureCode: string,
    retryAt: number,
  ): Promise<void> {
    await model().updateOne(
      { modelId },
      { $inc: { failures: 1 }, $set: { retryAt: new Date(retryAt), failureCode } },
      { upsert: true },
    );
  }

  return { findClipModelSample, saveClipModelSample, recordClipModelSampleFailure };
}
