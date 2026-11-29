import { Schema } from 'mongoose';
import type { IClipProject } from '~/types';

/**
 * A multi-part clip project saved on the server (a topic or script, shared settings, parts with
 * storyboards). Owned by one user; it expires at `expiresAt`, which every save pushes out.
 */
const clipProjectSchema: Schema<IClipProject> = new Schema<IClipProject>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tenantId: { type: String, index: true },
    title: { type: String, required: true, maxlength: 200 },
    source: { type: String, required: true, maxlength: 20_000 },
    mode: { type: String, enum: ['topic', 'script'], required: true, default: 'topic' },
    settings: { type: Schema.Types.Mixed, default: {} },
    continuity: { type: String, default: '', maxlength: 2_000 },
    parts: {
      type: [
        new Schema(
          {
            index: { type: Number, required: true, min: 1 },
            title: { type: String, maxlength: 200 },
            outline: { type: String, maxlength: 2_000 },
            storyboard: { type: Schema.Types.Mixed },
            status: {
              type: String,
              enum: ['empty', 'drafted', 'rendering', 'done', 'failed'],
              required: true,
              default: 'empty',
            },
            jobId: { type: String },
            fileId: { type: String },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    version: { type: Number, required: true, default: 1 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

/** The database removes expired projects; reads also ignore them, as the sweep runs about once a minute. */
clipProjectSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
clipProjectSchema.index({ user: 1, updatedAt: -1 });

export default clipProjectSchema;
