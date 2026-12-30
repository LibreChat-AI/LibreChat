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
  /** When to look for versions that nobody gets any more. Set while there may be some. */
  pruneAt?: Date;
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

/** A remote server of a version, by the name that sign-ins are stored under. */
export interface PluginServerRecord {
  name: string;
  type: 'streamable-http' | 'sse';
  url: string;
}

/** Written once, and emptied when nobody gets it any more. */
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
  /** Kept with the version, so that sign-ins are found when its package cannot be read. */
  servers: PluginServerRecord[];
  fileCount: number;
  size: number;
  storage: ArtifactStorage;
  createdBy: string;
  /** Set once its package is gone. What it was agreed to for stays, since later versions refer to it. */
  clearedAt?: Date;
  tenantId?: string;
  createdAt: Date;
}

/** What decides whether a version is still needed, and what goes with it. */
export type StoredPluginVersion = Pick<
  PluginVersionRecord,
  'number' | 'since' | 'before' | 'servers' | 'storage' | 'clearedAt' | 'tenantId' | 'createdAt'
>;

/** A version without what only its own page and the cleaner need. */
export type PluginVersionEntry = Omit<PluginVersionRecord, 'contents' | 'grants' | 'servers'>;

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

export type SavePluginVersionInput = Omit<
  PluginVersionRecord,
  'createdAt' | 'clearedAt' | 'tenantId'
>;

export interface PublishPluginInput {
  pluginId: string;
  number: number;
  /** The current version this one was made from; 0 for the first. */
  base: number;
  info: Pick<PluginInfo, 'name' | 'displayName' | 'description'>;
  source: PluginSource;
  /** When the version it replaces may go, if nobody needs it. An earlier time that is set stays. */
  pruneAt?: Date;
}
