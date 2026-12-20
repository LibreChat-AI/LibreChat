import mongoose, { Schema, Document, Types } from 'mongoose';

export interface IIntegration extends Document {
  user: Types.ObjectId;
  type: 'google-sheets' | 'gmail' | 'youtube';
  name: string;
  config: {
    sheetId?: string;
    sheetName?: string;
    apiKey?: string;
    refreshToken?: string;
    accessToken?: string;
    userEmail?: string;
    tokenType?: string;
    expiryDate?: number;
    scope?: string;
    authorizedAt?: number; // Timestamp when token was authorized
    expiresAt?: number; // Timestamp when configured expiration window expires (configurable via GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES)
    revokedAt?: number; // Timestamp when token was revoked
    [key: string]: unknown;
  };
  status: 'active' | 'inactive' | 'error';
  metadata?: {
    lastSyncedAt?: Date;
    rowCount?: number;
    columns?: string[];
    error?: string;
    [key: string]: unknown;
  };
  createdAt?: Date;
  updatedAt?: Date;
}

const integrationSchema: Schema<IIntegration> = new Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    type: {
      type: String,
      enum: ['google-sheets', 'gmail', 'youtube'],
      required: true,
    },
    name: {
      type: String,
      required: true,
    },
    config: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      default: {},
    },
    status: {
      type: String,
      enum: ['active', 'inactive', 'error'],
      default: 'active',
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  },
);

// Index for efficient querying by user and type
integrationSchema.index({ user: 1, type: 1 });

export default integrationSchema;
