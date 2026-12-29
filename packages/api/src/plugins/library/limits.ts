import { agentPluginsConfigSchema } from 'librechat-data-provider';
import type { TPluginLibraryConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

export type PluginLimits = TPluginLibraryConfig;

/** What applies to the plugins of people in this configuration. */
export const pluginLimits = (config?: AppConfig): PluginLimits =>
  agentPluginsConfigSchema.parse(config?.config?.agentPlugins ?? {}).library;

/** One ZIP file and the few fields of `parseSource`. */
export const pluginUploadLimits = (
  config?: AppConfig,
): { fileSize: number; files: number; fields: number } => ({
  fileSize: pluginLimits(config).maxZipBytes,
  files: 1,
  fields: 8,
});
