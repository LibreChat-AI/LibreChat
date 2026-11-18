import mongoose, { Schema } from 'mongoose';
import { ISession } from '~/types';

const sessionSchema: Schema<ISession> = new Schema({
  refreshTokenHash: {
    type: String,
    required: true,
  },
  /** The tokens the latest rotations replaced, oldest first, which `findSession` can match briefly. */
  previousRefreshTokens: {
    type: [
      {
        _id: false,
        hash: { type: String, required: true },
        rotatedAt: { type: Date, required: true },
      },
    ],
    default: undefined,
  },
  expiration: {
    type: Date,
    required: true,
    expires: 0,
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  tenantId: {
    type: String,
    index: true,
  },
  providerSession: {
    type: {
      issuer: { type: String, required: true },
      clientId: { type: String, required: true },
      sid: { type: String, required: true },
    },
    required: false,
    _id: false,
  },
  authMethod: {
    type: String,
  },
});

sessionSchema.index({ user: 1, refreshTokenHash: 1 }, { unique: true });
/** `deleteSession({ refreshToken })` has no user in its filter, so the compound index above cannot serve it. */
sessionSchema.index({ refreshTokenHash: 1 });

export default sessionSchema;
