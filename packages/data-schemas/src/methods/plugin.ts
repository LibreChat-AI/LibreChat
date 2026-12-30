import { ResourceType } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  SavePluginVersionInput,
  PluginInstallRecord,
  PluginVersionRecord,
  PluginServerRecord,
  StoredPluginVersion,
  PluginVersionEntry,
  PublishPluginInput,
  CreatePluginInput,
  PluginRecord,
} from '~/types/plugin';
import type { AclEntryMethods } from './aclEntry';
import { isValidObjectIdString } from '~/utils/objectId';

/** Longer than adding a plugin can take. What is left after that was given up halfway. */
export const PLUGIN_ADD_MS: number = 60 * 60 * 1000;

type PluginDeps = Pick<AclEntryMethods, 'deleteAclEntries' | 'getSoleOwnedResourceIds'>;

export interface PluginMethods {
  /** Reserves the plugin. Nobody sees it before its first version is published. */
  createPlugin: (input: CreatePluginInput) => Promise<void>;
  /** The number for a version made from `base`, or `null` if `base` is not current any more. */
  takePluginNumber: (pluginId: string, base: number) => Promise<number | null>;
  savePluginVersion: (input: SavePluginVersionInput) => Promise<void>;
  /** Makes a saved version current. `null` when another one was published since `base`. */
  publishPlugin: (input: PublishPluginInput) => Promise<PluginRecord | null>;
  /** Takes back a version that was not published. */
  dropPluginVersion: (pluginId: string, number: number) => Promise<void>;
  getPlugin: (pluginId: string) => Promise<PluginRecord | null>;
  getPlugins: (pluginIds: string[]) => Promise<PluginRecord[]>;
  getPluginVersion: (pluginId: string, number: number) => Promise<PluginVersionRecord | null>;
  /** The current version of each, by `pluginId`, without its two large fields. */
  getCurrentPluginVersions: (
    plugins: Pick<PluginRecord, 'pluginId' | 'currentVersion'>[],
  ) => Promise<Map<string, PluginVersionEntry>>;
  /**
   * The version a person gets who agreed to `agreed`: the current one, or the last one before
   * something was added that they have not agreed to.
   */
  getAgreedPluginVersion: (
    plugin: Pick<PluginRecord, 'pluginId' | 'currentVersion'>,
    agreed: number,
  ) => Promise<PluginVersionRecord | null>;
  getPluginInstall: (user: string, pluginId: string) => Promise<PluginInstallRecord | null>;
  listPluginInstalls: (user: string) => Promise<PluginInstallRecord[]>;
  /** How many plugins a person has: those they own, listed or not, and those of others in their list. */
  countUserPlugins: (user: string) => Promise<number>;
  /** Creates or changes the person's entry. */
  savePluginInstall: (
    input: Pick<PluginInstallRecord, 'pluginId' | 'user' | 'enabled' | 'version'>,
  ) => Promise<PluginInstallRecord>;
  deletePluginInstall: (user: string, pluginId: string) => Promise<boolean>;
  /** Takes a plugin away from everybody at once. Its content follows with `purgePlugin`. */
  retirePlugin: (pluginId: string) => Promise<void>;
  /** Retires what only this person owns and deletes their entries. */
  deleteUserPlugins: (user: string) => Promise<void>;
  listRetiredPlugins: (limit: number) => Promise<Pick<PluginRecord, 'pluginId' | 'tenantId'>[]>;
  listPluginVersions: (pluginId: string) => Promise<PluginVersionRecord[]>;
  /** The remote servers of all its versions, each once. */
  listPluginServers: (pluginId: string) => Promise<PluginServerRecord[]>;
  /** Those that may have versions nobody gets any more, the longest waiting first. */
  listPluginsToPrune: (limit: number) => Promise<PluginToPrune[]>;
  /** All versions of a plugin, in their order. */
  listStoredPluginVersions: (pluginId: string) => Promise<StoredPluginVersion[]>;
  /** The numbers people with this plugin agreed to, each once. */
  listInstalledNumbers: (pluginId: string) => Promise<number[]>;
  /** Records since when nobody gets these versions, or `null` for those that somebody gets again. */
  setPluginVersionsUnused: (
    pluginId: string,
    numbers: readonly number[],
    since: Date | null,
  ) => Promise<void>;
  /** Marks a version whose package is gone, and empties what described it. */
  clearPluginVersion: (pluginId: string, number: number) => Promise<void>;
  /** When to look again, or `null` for no need to. Does nothing after a change by somebody else. */
  setPluginPruning: (plugin: PluginToPrune, next: Date | null) => Promise<void>;
  /** Deletes the records of a retired plugin. Its stored packages have to be gone by then. */
  purgePlugin: (pluginId: string) => Promise<void>;
}

/** A plugin whose old versions are due to be looked at. */
export type PluginToPrune = Required<Pick<PluginRecord, 'pluginId' | 'currentVersion' | 'pruneAt'>>;

/** The database's own key and version counter stay inside this module. */
const plain = { _id: 0, __v: 0 } as const;
const present = { expiresAt: { $exists: false } } as const;

export function createPluginMethods(
  mongoose: typeof import('mongoose'),
  deps: PluginDeps,
): PluginMethods {
  const plugins = (): Model<PluginRecord> => mongoose.models.Plugin;
  const versions = (): Model<PluginVersionRecord> => mongoose.models.PluginVersion;
  const installs = (): Model<PluginInstallRecord> => mongoose.models.PluginInstall;

  async function createPlugin(input: CreatePluginInput): Promise<void> {
    await plugins().create({ ...input, expiresAt: new Date(Date.now() + PLUGIN_ADD_MS) });
  }

  /** A plugin without a version is still being added; any other one must not be retired. */
  const at = (pluginId: string, base: number) => ({
    pluginId,
    currentVersion: base,
    ...(base === 0 ? { expiresAt: { $gt: new Date() } } : present),
  });

  async function takePluginNumber(pluginId: string, base: number): Promise<number | null> {
    const taken = await plugins()
      .findOneAndUpdate(
        at(pluginId, base),
        { $inc: { lastNumber: 1 } },
        { returnDocument: 'after', timestamps: false, projection: plain },
      )
      .lean<PluginRecord>();
    return taken?.lastNumber ?? null;
  }

  async function savePluginVersion(input: SavePluginVersionInput): Promise<void> {
    await versions().create(input);
  }

  async function publishPlugin(input: PublishPluginInput): Promise<PluginRecord | null> {
    const { pluginId, number, base, info, source } = input;
    const { name, displayName, description } = info;
    return plugins()
      .findOneAndUpdate(
        at(pluginId, base),
        {
          $set: {
            name,
            source,
            currentVersion: number,
            /** It may have replaced a version that nobody gets any more. */
            ...(base > 0 && number !== base && { pruneAt: new Date() }),
            ...(displayName !== undefined && { displayName }),
            ...(description !== undefined && { description }),
          },
          $unset: {
            expiresAt: 1,
            ...(displayName === undefined && { displayName: 1 }),
            ...(description === undefined && { description: 1 }),
          },
        },
        { returnDocument: 'after', projection: plain },
      )
      .lean<PluginRecord>();
  }

  async function dropPluginVersion(pluginId: string, number: number): Promise<void> {
    await versions().deleteOne({ pluginId, number });
  }

  async function getPlugin(pluginId: string): Promise<PluginRecord | null> {
    return plugins()
      .findOne({ pluginId, ...present }, plain)
      .lean<PluginRecord>();
  }

  async function getPlugins(pluginIds: string[]): Promise<PluginRecord[]> {
    return plugins()
      .find({ pluginId: { $in: pluginIds }, ...present }, plain)
      .sort({ name: 1, pluginId: 1 })
      .lean<PluginRecord[]>();
  }

  async function getPluginVersion(
    pluginId: string,
    number: number,
  ): Promise<PluginVersionRecord | null> {
    return versions().findOne({ pluginId, number }, plain).lean<PluginVersionRecord>();
  }

  async function getCurrentPluginVersions(
    records: Pick<PluginRecord, 'pluginId' | 'currentVersion'>[],
  ): Promise<Map<string, PluginVersionEntry>> {
    if (records.length === 0) {
      return new Map();
    }
    const wanted = records.map(({ pluginId, currentVersion }) => ({
      pluginId,
      number: currentVersion,
    }));
    const found = await versions()
      .find({ $or: wanted }, { ...plain, contents: 0, grants: 0, servers: 0 })
      .lean<PluginVersionEntry[]>();
    return new Map(found.map((version) => [version.pluginId, version]));
  }

  async function getAgreedPluginVersion(
    { pluginId, currentVersion }: Pick<PluginRecord, 'pluginId' | 'currentVersion'>,
    agreed: number,
  ): Promise<PluginVersionRecord | null> {
    let version = await getPluginVersion(pluginId, currentVersion);
    while (version && version.since > agreed) {
      version = await getPluginVersion(pluginId, version.before);
    }
    return version?.clearedAt ? null : version;
  }

  async function getPluginInstall(
    user: string,
    pluginId: string,
  ): Promise<PluginInstallRecord | null> {
    return installs().findOne({ user, pluginId }, plain).lean<PluginInstallRecord>();
  }

  async function listPluginInstalls(user: string): Promise<PluginInstallRecord[]> {
    return installs().find({ user }, plain).lean<PluginInstallRecord[]>();
  }

  async function countUserPlugins(user: string): Promise<number> {
    const listed = await installs()
      .find({ user }, { pluginId: 1, _id: 0 })
      .lean<Pick<PluginInstallRecord, 'pluginId'>[]>();
    return plugins().countDocuments({
      $and: [
        { $or: [{ owner: user }, { pluginId: { $in: listed.map(({ pluginId }) => pluginId) } }] },
        { $or: [present, { expiresAt: { $gt: new Date() } }] },
      ],
    });
  }

  async function savePluginInstall({
    user,
    pluginId,
    enabled,
    version,
  }: Parameters<PluginMethods['savePluginInstall']>[0]): Promise<PluginInstallRecord> {
    const saved = await installs()
      .findOneAndUpdate(
        { user, pluginId },
        { $set: { enabled, version } },
        { upsert: true, returnDocument: 'after', projection: plain },
      )
      .lean<PluginInstallRecord>();
    if (!saved) {
      throw new Error('[plugins] The entry of a person was not saved');
    }
    return saved;
  }

  async function deletePluginInstall(user: string, pluginId: string): Promise<boolean> {
    const { deletedCount } = await installs().deleteOne({ user, pluginId });
    return deletedCount > 0;
  }

  async function retirePlugin(pluginId: string): Promise<void> {
    await plugins().updateOne({ pluginId }, { $set: { expiresAt: new Date() } });
  }

  async function deleteUserPlugins(user: string): Promise<void> {
    if (!isValidObjectIdString(user)) {
      return;
    }
    const [owned, unfinished] = await Promise.all([
      deps.getSoleOwnedResourceIds(new mongoose.Types.ObjectId(user), ResourceType.PLUGIN),
      /** Retired before, or never finished: neither has to have an access entry. */
      plugins()
        .find({ owner: user, expiresAt: { $exists: true } }, { pluginId: 1, _id: 0 })
        .lean<Pick<PluginRecord, 'pluginId'>[]>(),
      installs().deleteMany({ user }),
    ]);
    const pluginIds = [
      ...new Set([...owned.map(String), ...unfinished.map(({ pluginId }) => pluginId)]),
    ];
    if (pluginIds.length > 0) {
      await plugins().updateMany(
        { pluginId: { $in: pluginIds } },
        { $set: { expiresAt: new Date() } },
      );
    }
  }

  async function listRetiredPlugins(
    limit: number,
  ): Promise<Pick<PluginRecord, 'pluginId' | 'tenantId'>[]> {
    return plugins()
      .find({ expiresAt: { $lte: new Date() } }, { pluginId: 1, tenantId: 1, _id: 0 })
      .sort({ expiresAt: 1 })
      .limit(limit)
      .lean<Pick<PluginRecord, 'pluginId' | 'tenantId'>[]>();
  }

  async function listPluginVersions(pluginId: string): Promise<PluginVersionRecord[]> {
    return versions().find({ pluginId }, plain).lean<PluginVersionRecord[]>();
  }

  async function listPluginServers(pluginId: string): Promise<PluginServerRecord[]> {
    const found = await versions()
      .find({ pluginId }, { servers: 1, _id: 0 })
      .lean<Partial<Pick<PluginVersionRecord, 'servers'>>[]>();
    const servers = found.flatMap((version) => version.servers ?? []);
    return [...new Map(servers.map((server) => [server.name, server])).values()];
  }

  async function listPluginsToPrune(limit: number): Promise<PluginToPrune[]> {
    return plugins()
      .find(
        { pruneAt: { $lte: new Date() }, ...present },
        { pluginId: 1, currentVersion: 1, pruneAt: 1, _id: 0 },
      )
      .sort({ pruneAt: 1 })
      .limit(limit)
      .lean<PluginToPrune[]>();
  }

  async function listStoredPluginVersions(pluginId: string): Promise<StoredPluginVersion[]> {
    return versions()
      .find({ pluginId }, { ...plain, contents: 0, grants: 0, summary: 0 })
      .sort({ number: 1 })
      .lean<StoredPluginVersion[]>();
  }

  async function listInstalledNumbers(pluginId: string): Promise<number[]> {
    return installs().distinct('version', { pluginId });
  }

  async function setPluginVersionsUnused(
    pluginId: string,
    numbers: readonly number[],
    since: Date | null,
  ): Promise<void> {
    if (numbers.length === 0) {
      return;
    }
    await versions().updateMany(
      { pluginId, number: { $in: numbers } },
      since ? { $set: { unusedAt: since } } : { $unset: { unusedAt: 1 } },
    );
  }

  async function clearPluginVersion(pluginId: string, number: number): Promise<void> {
    await versions().updateOne(
      { pluginId, number },
      {
        $set: {
          servers: [],
          clearedAt: new Date(),
          'contents.skills': [],
          'contents.servers': [],
          'contents.hooks': [],
          'contents.notices': [],
        },
      },
    );
  }

  async function setPluginPruning(
    { pluginId, currentVersion, pruneAt }: PluginToPrune,
    next: Date | null,
  ): Promise<void> {
    /** An update in the meantime needs a look of its own. */
    await plugins().updateOne(
      { pluginId, currentVersion, pruneAt },
      next ? { $set: { pruneAt: next } } : { $unset: { pruneAt: 1 } },
      { timestamps: false },
    );
  }

  async function purgePlugin(pluginId: string): Promise<void> {
    await Promise.all([
      installs().deleteMany({ pluginId }),
      versions().deleteMany({ pluginId }),
      deps.deleteAclEntries({ resourceType: ResourceType.PLUGIN, resourceId: pluginId }),
    ]);
    /** Last, so that a purge that failed halfway is found again. */
    await plugins().deleteOne({ pluginId, expiresAt: { $lte: new Date() } });
  }

  return {
    createPlugin,
    takePluginNumber,
    savePluginVersion,
    publishPlugin,
    dropPluginVersion,
    getPlugin,
    getPlugins,
    getPluginVersion,
    getCurrentPluginVersions,
    getAgreedPluginVersion,
    getPluginInstall,
    listPluginInstalls,
    countUserPlugins,
    savePluginInstall,
    deletePluginInstall,
    retirePlugin,
    deleteUserPlugins,
    listRetiredPlugins,
    listPluginVersions,
    listPluginServers,
    listPluginsToPrune,
    listStoredPluginVersions,
    listInstalledNumbers,
    setPluginVersionsUnused,
    clearPluginVersion,
    setPluginPruning,
    purgePlugin,
  };
}
