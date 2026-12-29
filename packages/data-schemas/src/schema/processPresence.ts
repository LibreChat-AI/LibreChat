import { Schema } from 'mongoose';
import type { IProcessPresence } from '~/types';

/**
 * One row for each server process that executes runs, renewed while it lives. No TTL index: a row
 * that ran out is how the runs of a process that is gone are found, and whoever ends them removes it.
 */
const processPresenceSchema: Schema<IProcessPresence> = new Schema<IProcessPresence>(
  {
    _id: { type: String, required: true },
    publicationFloor: Date,
    expiresAt: { type: Date, required: true },
  },
  // A lagging replica would show a process that renewed as gone.
  { versionKey: false, read: 'primary' },
);

export default processPresenceSchema;
