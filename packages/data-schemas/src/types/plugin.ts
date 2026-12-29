import type {
  PluginContents,
  PluginSource,
  PluginGrant,
  PluginInfo,
} from 'librechat-data-provider';
import type { ArtifactStorage } from './exhibit';

export interface PluginRecord {
  /** Our own key, also in access entries. */
  pluginId: string;
  owner: string;
  name: string;
  displayName?: string;
  description?: string;
  source: PluginSource;
  /** 0 until the first version is complete. */
  currentVersion: number;
  /** The highest number given out, also to a version that was never finished. */
  lastNumber: number;
  /** Set while the plugin is not there for anybody: being added, or removed. Then it is cleared away. */
  expiresAt?: Date;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** The few facts of a version that are needed for every plugin of a person at once. */
export interface PluginSummary {
  /** Names of its skills. */
  skills: string[];
  /** How many of each it has. */
  servers: number;
  hooks: number;
  /** What the package calls its version. */
  label?: string;
}

/** Never changed after writing. */
export interface PluginVersionRecord {
  pluginId: string;
  number: number;
  /** The lowest version whose agreement covers this one: nothing new was added since. */
  since: number;
  /** The version published before `since`, or 0. */
  before: number;
  /** Of the files, not of the archive, so that packing it again changes nothing. */
  checksum: string;
  commit?: string;
  summary: PluginSummary;
  contents: PluginContents;
  grants: PluginGrant[];
  fileCount: number;
  size: number;
  storage: ArtifactStorage;
  createdBy: string;
  tenantId?: string;
  createdAt: Date;
}

/** A version without its two large fields. */
export type PluginVersionEntry = Omit<PluginVersionRecord, 'contents' | 'grants'>;

/** A person's own entry for a plugin, theirs or shared. */
export interface PluginInstallRecord {
  pluginId: string;
  user: string;
  enabled: boolean;
  /** The version whose contents the person agreed to. */
  version: number;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePluginInput {
  pluginId: string;
  owner: string;
  name: string;
  source: PluginSource;
}

export type SavePluginVersionInput = Omit<PluginVersionRecord, 'createdAt' | 'tenantId'>;

export interface PublishPluginInput {
  pluginId: string;
  number: number;
  /** The current version this one was made from; 0 for the first. */
  base: number;
  info: Pick<PluginInfo, 'name' | 'displayName' | 'description'>;
  source: PluginSource;
}
