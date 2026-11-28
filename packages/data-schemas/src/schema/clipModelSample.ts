import { Schema } from 'mongoose';
import type { IClipModelSample } from '~/types';

/**
 * The clip wizard's sample picture of one AI image model, shared by every user and kept across
 * restarts. While no picture exists it holds the failure count and the next allowed try, so a
 * bad provider token is retried with back-off instead of on every request.
 */
const clipModelSampleSchema: Schema<IClipModelSample> = new Schema<IClipModelSample>(
  {
    modelId: { type: String, required: true, unique: true },
    mime: { type: String },
    base64: { type: String },
    failures: { type: Number, default: 0 },
    retryAt: { type: Date },
    failureCode: { type: String },
  },
  { timestamps: true },
);

export default clipModelSampleSchema;
