import { Schema } from 'mongoose';
import type { IMemoryErasure } from '~/types/memory';

/** One row for each person who changed or deleted a memory; `_id` is the person. */
const memoryErasureSchema: Schema<IMemoryErasure> = new Schema<IMemoryErasure>(
  {
    _id: { type: String, required: true },
    revision: { type: Number, required: true },
    since: Date,
    at: Date,
  },
  { versionKey: false, read: 'primary' },
);

memoryErasureSchema.index({ since: 1 }, { sparse: true });

export default memoryErasureSchema;
