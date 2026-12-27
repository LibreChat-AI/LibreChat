import { Schema } from 'mongoose';
import type { Model } from 'mongoose';

export interface UserTextKeyRecord {
  userId: string;
  /** A digest that names the deployment key under which `sealedKey` opens. */
  sealedWith: string;
  sealedKey: string;
}

const schema = new Schema<UserTextKeyRecord>(
  {
    userId: { type: String, required: true },
    sealedWith: { type: String, required: true },
    sealedKey: { type: String, required: true },
  },
  { versionKey: false, timestamps: { createdAt: true, updatedAt: false } },
);
schema.index({ userId: 1, sealedWith: 1 }, { unique: true });

/**
 * Found only by its user, who is unique in the deployment. It names no tenant, so a user who is
 * moved to one keeps their key.
 */
export function createUserTextKeyModel(
  mongoose: typeof import('mongoose'),
): Model<UserTextKeyRecord> {
  return mongoose.models.UserTextKey ?? mongoose.model<UserTextKeyRecord>('UserTextKey', schema);
}
