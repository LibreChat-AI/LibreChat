import { Schema } from 'mongoose';
import type { PluginInstallRecord, PluginVersionRecord, PluginRecord } from '~/types/plugin';

const sourceFields = {
  type: { type: String, enum: ['github', 'upload'], required: true },
  repository: { type: String },
  ref: { type: String },
  path: { type: String },
};

export const pluginSchema: Schema<PluginRecord> = new Schema<PluginRecord>(
  {
    pluginId: { type: String, required: true },
    owner: { type: String, required: true },
    name: { type: String, required: true },
    displayName: { type: String },
    description: { type: String },
    source: { type: new Schema(sourceFields, { _id: false }), required: true },
    currentVersion: { type: Number, required: true, default: 0 },
    lastNumber: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date },
    pruneAt: { type: Date },
    tenantId: { type: String },
  },
  { timestamps: true },
);

pluginSchema.index({ pluginId: 1, tenantId: 1 }, { unique: true });
/** Deleting an account. */
pluginSchema.index({ owner: 1 });
/** Clearing away. Not a TTL index: the stored packages have to go first. */
pluginSchema.index({ expiresAt: 1 }, { sparse: true });
/** Clearing old versions away. */
pluginSchema.index({ pruneAt: 1 }, { sparse: true });

export const pluginVersionSchema: Schema<PluginVersionRecord> = new Schema<PluginVersionRecord>(
  {
    pluginId: { type: String, required: true },
    number: { type: Number, required: true },
    since: { type: Number, required: true },
    before: { type: Number, required: true },
    checksum: { type: String, required: true },
    commit: { type: String },
    summary: { type: Schema.Types.Mixed, required: true },
    contents: { type: Schema.Types.Mixed, required: true },
    grants: { type: Schema.Types.Mixed, required: true },
    servers: { type: Schema.Types.Mixed, required: true },
    fileCount: { type: Number, required: true },
    size: { type: Number, required: true },
    storage: {
      type: new Schema(
        {
          source: { type: String, required: true },
          filepath: { type: String, required: true },
          storageKey: { type: String },
          storageRegion: { type: String },
          userId: { type: String, required: true },
        },
        { _id: false },
      ),
      required: true,
    },
    createdBy: { type: String, required: true },
    unusedAt: { type: Date },
    clearedAt: { type: Date },
    tenantId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

pluginVersionSchema.index({ pluginId: 1, number: 1, tenantId: 1 }, { unique: true });

export const pluginInstallSchema: Schema<PluginInstallRecord> = new Schema<PluginInstallRecord>(
  {
    pluginId: { type: String, required: true },
    user: { type: String, required: true },
    enabled: { type: Boolean, required: true },
    version: { type: Number, required: true },
    tenantId: { type: String },
  },
  { timestamps: true },
);

/** Starts with the person: every list and every run asks for one person's plugins. */
pluginInstallSchema.index({ user: 1, pluginId: 1, tenantId: 1 }, { unique: true });
/** Removing a plugin. */
pluginInstallSchema.index({ pluginId: 1 });
