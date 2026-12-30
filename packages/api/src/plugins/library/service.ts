import { randomBytes } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { AsyncResource } from 'async_hooks';
import { SystemCapabilities } from '@librechat/data-schemas';
import {
  AccessRoleIds,
  PermissionBits,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type {
  PluginInstallRecord,
  PluginVersionRecord,
  PluginVersionEntry,
  PluginRecord,
  AllMethods,
  AppConfig,
} from '@librechat/data-schemas';
import type {
  PluginChoices,
  PluginInstall,
  PluginPreview,
  PluginDetail,
  PluginEntry,
  PluginError,
  PluginGrant,
} from 'librechat-data-provider';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';
import type { SkillRepoDownload } from '~/skills/githubImport';
import type { PackageRequest, ReadPackage } from './read';
import type { GrantPermission } from '~/agents/host/own';
import type { ArtifactStore } from '~/exhibit/store';
import { PLUGIN_SKILLS_DIR, SKILL_MANIFEST_FILE } from '../constants';
import { PackageError, packPackage, readPackedFile } from './package';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getSafeErrorMetadata } from '~/utils/errors';
import { newGrants, summarize } from './contents';
import { pluginLimits } from './limits';
import { readPackage } from './read';

/** Who is asking, and the configuration that applies to them. */
export interface PluginCaller {
  user: CapabilityUser;
  config: AppConfig;
}

export type PluginOutcome<T> = { ok: true; value: T } | { ok: false; error: PluginError };
type Outcome<T> = Promise<PluginOutcome<T>>;

/** The package as it was shown: the same files, or nothing is stored. */
export interface PackageOrder extends PackageRequest {
  checksum: string;
}

/** Without an origin, an update comes from where the plugin came from. */
export type UpdateRequest = Omit<PackageRequest, 'origin'> &
  Partial<Pick<PackageRequest, 'origin'>>;
export type UpdateOrder = UpdateRequest & Pick<PackageOrder, 'checksum'>;

export interface InstallChange {
  enabled: boolean;
  /** Number of the version whose contents the person has just agreed to. */
  accept?: number;
}

export interface PluginServiceDeps {
  db: Pick<
    AllMethods,
    | 'getEffectivePermissionsForResources'
    | 'getCurrentPluginVersions'
    | 'getAgreedPluginVersion'
    | 'findAccessibleResources'
    | 'getEffectivePermissions'
    | 'countUserPlugins'
    | 'deletePluginInstall'
    | 'listPluginInstalls'
    | 'listRetiredPlugins'
    | 'listPluginVersions'
    | 'getUserPrincipals'
    | 'dropPluginVersion'
    | 'savePluginInstall'
    | 'savePluginVersion'
    | 'getPluginInstall'
    | 'getPluginVersion'
    | 'takePluginNumber'
    | 'publishPlugin'
    | 'retirePlugin'
    | 'createPlugin'
    | 'getUserNames'
    | 'purgePlugin'
    | 'getPlugins'
    | 'getPlugin'
  >;
  store: ArtifactStore;
  download: SkillRepoDownload;
  hasCapability: HasCapabilityFn;
  grantPermission: GrantPermission;
  /** Called after what somebody gets from plugins has changed. */
  onChange?: () => Promise<void>;
  logger: { error: (...args: unknown[]) => void };
}

export interface PluginService {
  /** Shows what is in a package. Stores nothing. */
  preview: (caller: PluginCaller, input: PackageRequest) => Outcome<PluginPreview | PluginChoices>;
  add: (caller: PluginCaller, input: PackageOrder) => Outcome<PluginDetail>;
  list: (caller: PluginCaller) => Outcome<{ plugins: PluginEntry[] }>;
  get: (caller: PluginCaller, id: string) => Outcome<PluginDetail>;
  /** The full text of one skill of the current version. */
  getSkill: (caller: PluginCaller, id: string, name: string) => Outcome<{ text: string }>;
  /** Shows an update, with what it would bring that the current version does not. */
  previewUpdate: (
    caller: PluginCaller,
    id: string,
    input: UpdateRequest,
  ) => Outcome<PluginPreview | PluginChoices>;
  update: (caller: PluginCaller, id: string, input: UpdateOrder) => Outcome<PluginDetail>;
  /** Switches the plugin on or off for the caller, and records what they agreed to. */
  saveInstall: (caller: PluginCaller, id: string, input: InstallChange) => Outcome<PluginInstall>;
  /** Takes the plugin out of the caller's own list, whoever else has it. */
  removeInstall: (caller: PluginCaller, id: string) => Outcome<null>;
  /** Removes the plugin for everybody. */
  remove: (caller: PluginCaller, id: string) => Outcome<null>;
}

/** A skill file is text; a longer one is not shown. */
const SKILL_TEXT_BYTES = 1024 * 1024;
const OWNER_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

const failed = (code: PluginError['code']): { ok: false; error: PluginError } => ({
  ok: false,
  error: { code },
});

const toInstall = ({ enabled, version }: PluginInstallRecord): PluginInstall => ({
  enabled,
  version,
});

function toEntry(
  plugin: PluginRecord,
  version: PluginVersionEntry,
  {
    user,
    permissions,
    install,
    owner,
  }: {
    user: string;
    permissions: number;
    install?: PluginInstallRecord | null;
    owner?: string;
  },
): PluginEntry {
  const { skills, servers, hooks, label } = version.summary;
  return {
    id: plugin.pluginId,
    name: plugin.name,
    source: plugin.source,
    version: plugin.currentVersion,
    ...(plugin.displayName && { displayName: plugin.displayName }),
    ...(plugin.description && { description: plugin.description }),
    ...(version.commit && { commit: version.commit }),
    ...(label && { label }),
    counts: { skills: skills.length, servers, hooks },
    permissions,
    isOwn: plugin.owner === user,
    ...(owner && plugin.owner !== user && { owner }),
    ...(install && { install: toInstall(install) }),
    isWaiting: install != null && version.since > install.version,
    updatedAt: plugin.updatedAt.toISOString(),
  };
}

/** The plugins people add themselves: one stored package, one line for each person who has it. */
export function createPluginService(deps: PluginServiceDeps): PluginService {
  const { db, store, logger } = deps;

  const limitReads = createConcurrencyLimiter(1);

  /**
   * Reads a package once it is its turn: each one is held in memory until it is stored or shown.
   * Turns what it can be refused for into an answer; everything else stays an error.
   */
  async function attempt<T>({ config }: PluginCaller, run: () => Outcome<T>): Outcome<T> {
    try {
      limitReads.setConcurrency(pluginLimits(config).maxReadsAtOnce);
      /** Bound to its own request: it is started by whichever one ended before it. */
      return await limitReads(AsyncResource.bind(run));
    } catch (error) {
      if (error instanceof PackageError) {
        return { ok: false, error: error.error };
      }
      throw error;
    }
  }

  const principalsOf = ({ id, role, idOnTheSource }: CapabilityUser) =>
    db.getUserPrincipals({ userId: id, role, idOnTheSource });

  /** The plugin, if the person may do this with it. One they may not see does not exist for them. */
  async function open(
    { user }: PluginCaller,
    id: string,
    needed: PermissionBits,
  ): Outcome<{ plugin: PluginRecord; permissions: number }> {
    const plugin = await db.getPlugin(id);
    if (!plugin) {
      return failed('not_found');
    }
    const granted = await db.getEffectivePermissions(
      await principalsOf(user),
      ResourceType.PLUGIN,
      id,
    );
    if ((granted & needed) === needed) {
      return { ok: true, value: { plugin, permissions: granted } };
    }
    if (await deps.hasCapability(user, SystemCapabilities.MANAGE_PLUGINS)) {
      return { ok: true, value: { plugin, permissions: OWNER_BITS } };
    }
    return failed((granted & PermissionBits.VIEW) === 0 ? 'not_found' : 'forbidden');
  }

  async function currentOf(plugin: PluginRecord): Promise<PluginVersionRecord> {
    const version = await db.getPluginVersion(plugin.pluginId, plugin.currentVersion);
    if (!version) {
      throw new Error('[plugins] The current version of a plugin is missing');
    }
    return version;
  }

  async function detail(
    { user }: PluginCaller,
    plugin: PluginRecord,
    permissions: number,
  ): Promise<PluginDetail> {
    const [version, install, names] = await Promise.all([
      currentOf(plugin),
      db.getPluginInstall(user.id, plugin.pluginId),
      plugin.owner === user.id ? null : db.getUserNames([plugin.owner]),
    ]);
    const entry = toEntry(plugin, version, {
      install,
      permissions,
      user: user.id,
      owner: names?.get(plugin.owner),
    });
    const agreed =
      entry.isWaiting && install
        ? await db.getAgreedPluginVersion(plugin, install.version)
        : version;
    let added = newGrants(agreed?.grants ?? [], version.grants);
    if (entry.isWaiting && added.length === 0) {
      /** Something was taken out and came back: what it brought back is what waits. */
      const before = await db.getPluginVersion(plugin.pluginId, version.before);
      added = newGrants(before?.grants ?? [], version.grants);
    }
    return { ...entry, contents: version.contents, added };
  }

  const show = (read: ReadPackage): PluginPreview => ({
    type: 'preview',
    checksum: read.checksum,
    ...(read.commit && { commit: read.commit }),
    source: read.source,
    size: read.size,
    fileCount: read.files.size,
    contents: read.contents,
    texts: Object.fromEntries(read.texts),
  });

  /** Reads the package again and makes sure that it is the one the person was shown. */
  async function readOrdered(
    { config }: PluginCaller,
    { checksum, ...request }: PackageOrder,
  ): Promise<ReadPackage> {
    const read = await readPackage(request, deps.download, config);
    if (read.type === 'choices') {
      throw new PackageError('invalid_request');
    }
    if (read.checksum !== checksum) {
      throw new PackageError('package_changed');
    }
    return read;
  }

  /**
   * Whose agreement covers a new version: everybody's who agreed to a version that already had all
   * of it, also when others in between brought something that is gone again.
   */
  async function findAgreement(
    grants: PluginGrant[],
    number: number,
    base?: PluginVersionRecord,
  ): Promise<Pick<PluginVersionRecord, 'since' | 'before'>> {
    let covered = { since: number, before: base?.number ?? 0 };
    let earlier: PluginVersionRecord | null | undefined = base;
    while (earlier && newGrants(earlier.grants, grants).length === 0) {
      covered = { since: earlier.since, before: earlier.before };
      earlier =
        earlier.before > 0 ? await db.getPluginVersion(earlier.pluginId, earlier.before) : null;
    }
    return covered;
  }

  /**
   * Stores a version that nobody sees yet. The record goes first, so that the file is found again
   * whatever happens after it.
   */
  async function storeVersion(
    { user, config }: PluginCaller,
    read: ReadPackage,
    { pluginId, base }: { pluginId: string; base?: PluginVersionRecord },
  ): Promise<number | null> {
    const number = await db.takePluginNumber(pluginId, base?.number ?? 0);
    if (number === null) {
      return null;
    }
    const reserve = store.createReserver({ config, userId: user.id, tenantId: user.tenantId });
    const { storage, write } = await reserve(`plugin-${pluginId}-${number}.zip`);
    await db.savePluginVersion({
      pluginId,
      number,
      storage,
      createdBy: user.id,
      ...(await findAgreement(read.grants, number, base)),
      checksum: read.checksum,
      ...(read.commit && { commit: read.commit }),
      summary: summarize(read.contents),
      contents: read.contents,
      grants: read.grants,
      fileCount: read.files.size,
      size: read.size,
    });
    try {
      await write(await packPackage(read.files));
    } catch (error) {
      await dropVersion(pluginId, number);
      throw error;
    }
    return number;
  }

  /** A file that cannot be deleted now keeps its record, and goes with the plugin. */
  async function dropVersion(pluginId: string, number: number): Promise<void> {
    try {
      const version = await db.getPluginVersion(pluginId, number);
      if (version) {
        await store.remove(version);
        await db.dropPluginVersion(pluginId, number);
      }
    } catch (error) {
      logger.error('[plugins] An unused version was not removed', getSafeErrorMetadata(error));
    }
  }

  async function hasRoom({ user, config }: PluginCaller): Promise<boolean> {
    return (await db.countUserPlugins(user.id)) < pluginLimits(config).maxPerUser;
  }

  async function add(caller: PluginCaller, input: PackageOrder): Outcome<PluginDetail> {
    const { user } = caller;
    if (!(await hasRoom(caller))) {
      return failed('plugin_limit');
    }
    const read = await readOrdered(caller, input);
    const { info } = read.contents;
    const { source } = read;
    /** Shaped like the other ids that access entries refer to, but never taken from a database. */
    const pluginId = randomBytes(12).toString('hex');
    await db.createPlugin({ pluginId, owner: user.id, name: info.name, source });
    try {
      const number = await storeVersion(caller, read, { pluginId });
      if (number === null) {
        throw new Error('[plugins] Adding a plugin took too long');
      }
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: user.id,
        resourceType: ResourceType.PLUGIN,
        resourceId: pluginId,
        accessRoleId: AccessRoleIds.PLUGIN_OWNER,
        grantedBy: user.id,
      });
      await db.savePluginInstall({ user: user.id, pluginId, enabled: true, version: number });
      const plugin = await db.publishPlugin({ pluginId, number, base: 0, info, source });
      if (!plugin) {
        throw new Error('[plugins] Adding a plugin took too long');
      }
      return { ok: true, value: await detail(caller, plugin, OWNER_BITS) };
    } catch (error) {
      await db.retirePlugin(pluginId);
      throw error;
    }
  }

  const originOf = (plugin: PluginRecord, input: UpdateRequest): PackageRequest =>
    input.origin
      ? { ...input, origin: input.origin }
      : { ...input, origin: { source: plugin.source }, path: plugin.source.path ?? '' };

  async function previewUpdate(
    caller: PluginCaller,
    id: string,
    input: UpdateRequest,
  ): Outcome<PluginPreview | PluginChoices> {
    const opened = await open(caller, id, PermissionBits.EDIT);
    if (!opened.ok) {
      return opened;
    }
    const { plugin } = opened.value;
    const read = await readPackage(originOf(plugin, input), deps.download, caller.config);
    if (read.type === 'choices') {
      return { ok: true, value: read };
    }
    if (read.contents.info.name !== plugin.name) {
      return failed('plugin_name_changed');
    }
    const current = await currentOf(plugin);
    return {
      ok: true,
      value: {
        ...show(read),
        added: newGrants(current.grants, read.grants),
        isCurrent: read.checksum === current.checksum,
      },
    };
  }

  async function update(
    caller: PluginCaller,
    id: string,
    { checksum, ...input }: UpdateOrder,
  ): Outcome<PluginDetail> {
    const { user } = caller;
    const opened = await open(caller, id, PermissionBits.EDIT);
    if (!opened.ok) {
      return opened;
    }
    const { plugin, permissions } = opened.value;
    const read = await readOrdered(caller, { ...originOf(plugin, input), checksum });
    const { info } = read.contents;
    if (info.name !== plugin.name) {
      return failed('plugin_name_changed');
    }
    const base = await currentOf(plugin);
    if (base.checksum === read.checksum) {
      /** The same files from another place: no new version, but the next update comes from there. */
      const { source } = read;
      const moved = isDeepStrictEqual(source, plugin.source)
        ? plugin
        : await db.publishPlugin({
            info,
            source,
            pluginId: id,
            base: base.number,
            number: base.number,
          });
      return moved
        ? { ok: true, value: await detail(caller, moved, permissions) }
        : failed('version_conflict');
    }
    const number = await storeVersion(caller, read, { pluginId: id, base });
    if (number === null) {
      return failed('version_conflict');
    }
    const published = await db.publishPlugin({
      number,
      info,
      pluginId: id,
      base: base.number,
      source: read.source,
    });
    if (!published) {
      await dropVersion(id, number);
      return failed('version_conflict');
    }
    /** Whoever updates has just read what is new. */
    const install = await db.getPluginInstall(user.id, id);
    if (install) {
      await db.savePluginInstall({ ...install, version: number });
    }
    return { ok: true, value: await detail(caller, published, permissions) };
  }

  /** The change is stored already, so a failure here must not look like one of the change. */
  async function announce<T>(change: Outcome<T>): Outcome<T> {
    const result = await change;
    if (result.ok) {
      try {
        await deps.onChange?.();
      } catch (error) {
        deps.logger.error('[plugins] A change was not announced', getSafeErrorMetadata(error));
      }
    }
    return result;
  }

  const service: PluginService = {
    add: (caller, input) => attempt(caller, () => add(caller, input)),
    update: (caller, id, input) => attempt(caller, () => update(caller, id, input)),
    previewUpdate: (caller, id, input) => attempt(caller, () => previewUpdate(caller, id, input)),

    preview: (caller, input) =>
      attempt(caller, async () => {
        const read = await readPackage(input, deps.download, caller.config);
        return { ok: true, value: read.type === 'choices' ? read : show(read) };
      }),

    async list({ user }) {
      const principals = await principalsOf(user);
      const [ids, installs] = await Promise.all([
        db.findAccessibleResources(principals, ResourceType.PLUGIN, PermissionBits.VIEW),
        db.listPluginInstalls(user.id),
      ]);
      const plugins = await db.getPlugins(ids.map(String));
      const [versions, permissions, names] = await Promise.all([
        db.getCurrentPluginVersions(plugins),
        db.getEffectivePermissionsForResources(
          principals,
          ResourceType.PLUGIN,
          plugins.map(({ pluginId }) => pluginId),
        ),
        db.getUserNames(plugins.map(({ owner }) => owner).filter((owner) => owner !== user.id)),
      ]);
      const mine = new Map(installs.map((install) => [install.pluginId, install]));
      const entries = plugins.flatMap((plugin) => {
        const version = versions.get(plugin.pluginId);
        return version
          ? toEntry(plugin, version, {
              user: user.id,
              owner: names.get(plugin.owner),
              install: mine.get(plugin.pluginId),
              permissions: permissions.get(plugin.pluginId) ?? 0,
            })
          : [];
      });
      return { ok: true, value: { plugins: entries } };
    },

    async get(caller, id) {
      const opened = await open(caller, id, PermissionBits.VIEW);
      if (!opened.ok) {
        return opened;
      }
      const { plugin, permissions } = opened.value;
      return { ok: true, value: await detail(caller, plugin, permissions) };
    },

    async getSkill(caller, id, name) {
      const opened = await open(caller, id, PermissionBits.VIEW);
      if (!opened.ok) {
        return opened;
      }
      const version = await currentOf(opened.value.plugin);
      const skill = version.contents.skills.find((entry) => entry.name === name);
      if (!skill) {
        return failed('not_found');
      }
      const archive = await store.read(version, caller.config);
      const file = `${skill.path}/${SKILL_MANIFEST_FILE}`;
      const text = await readPackedFile(archive, file, SKILL_TEXT_BYTES);
      if (text === null) {
        throw new Error(`[plugins] A stored package lost a file of ${PLUGIN_SKILLS_DIR}`);
      }
      return { ok: true, value: { text } };
    },

    async saveInstall(caller, id, { enabled, accept }) {
      const opened = await open(caller, id, PermissionBits.VIEW);
      if (!opened.ok) {
        return opened;
      }
      const { currentVersion, owner } = opened.value.plugin;
      const user = caller.user.id;
      const install = await db.getPluginInstall(user, id);
      if (accept !== undefined && accept !== currentVersion) {
        return failed('version_conflict');
      }
      const version = accept ?? install?.version;
      if (version === undefined) {
        return failed('agreement_required');
      }
      /** One's own counts anyway. */
      if (!install && owner !== user && !(await hasRoom(caller))) {
        return failed('plugin_limit');
      }
      const saved = await db.savePluginInstall({ user, pluginId: id, enabled, version });
      return { ok: true, value: toInstall(saved) };
    },

    async removeInstall({ user }, id) {
      const removed = await db.deletePluginInstall(user.id, id);
      return removed ? { ok: true, value: null } : failed('not_found');
    },

    async remove(caller, id) {
      const opened = await open(caller, id, PermissionBits.DELETE);
      if (!opened.ok) {
        return opened;
      }
      await db.retirePlugin(id);
      return { ok: true, value: null };
    },
  };
  return {
    ...service,
    add: (...input) => announce(service.add(...input)),
    update: (...input) => announce(service.update(...input)),
    remove: (...input) => announce(service.remove(...input)),
    saveInstall: (...input) => announce(service.saveInstall(...input)),
    removeInstall: (...input) => announce(service.removeInstall(...input)),
  };
}
