import type { Model } from 'mongoose';
import type { PluginInstallRecord, PluginVersionRecord, PluginRecord } from '~/types/plugin';
import { pluginInstallSchema, pluginVersionSchema, pluginSchema } from '~/schema/plugin';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

export function createPluginModel(mongoose: typeof import('mongoose')): Model<PluginRecord> {
  applyTenantIsolation(pluginSchema);
  return mongoose.models.Plugin || mongoose.model<PluginRecord>('Plugin', pluginSchema);
}

export function createPluginVersionModel(
  mongoose: typeof import('mongoose'),
): Model<PluginVersionRecord> {
  applyTenantIsolation(pluginVersionSchema);
  return (
    mongoose.models.PluginVersion ||
    mongoose.model<PluginVersionRecord>('PluginVersion', pluginVersionSchema)
  );
}

export function createPluginInstallModel(
  mongoose: typeof import('mongoose'),
): Model<PluginInstallRecord> {
  applyTenantIsolation(pluginInstallSchema);
  return (
    mongoose.models.PluginInstall ||
    mongoose.model<PluginInstallRecord>('PluginInstall', pluginInstallSchema)
  );
}
