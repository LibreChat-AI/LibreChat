import { validateSkillName } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
  SKILL_NAME_MAX_LENGTH,
} from 'librechat-data-provider';
import type { PluginMethods } from '@librechat/data-schemas';
import type { Types } from 'mongoose';
import type { DeploymentSkillBaseMethods, DeploymentSkill, SkillLayer } from '~/skills/deployment';
import type { StoredPackage, PackageContent, PackageCacheDeps } from './packages';
import type { CheckAccessParams } from '~/middleware/access';
import { DeploymentSkillRegistry, layerSkillMethods } from '~/skills/deployment';
import { isPluginSkillId, pluginSkillId } from './ids';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { createPackageCache } from './packages';
import { loadPluginSkills } from '../skills';

export const PLUGIN_SKILL_SOURCE = 'plugin';

export interface PluginUser {
  userId: string;
  role?: string | null;
  idOnTheSource?: string | null;
}

export interface PluginSkillsDeps extends Pick<PackageCacheDeps<never>, 'store' | 'loadConfig'> {
  db: Pick<
    PluginMethods,
    'listPluginInstalls' | 'getPlugins' | 'getCurrentPluginVersions' | 'getAgreedPluginVersion'
  >;
  getRoleByName: CheckAccessParams['getRoleByName'];
  findAccessibleResources: (
    params: PluginUser & { resourceType: ResourceType; requiredPermissions: number },
  ) => Promise<{ toString(): string }[]>;
  logger: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

export interface PluginSkills {
  /**
   * The skills of the plugins a person has switched on, in the versions they agreed to. This is the
   * only place that reads the database; everything else goes by the ids it returned.
   */
  findSkillIds: (user: PluginUser) => Promise<Types.ObjectId[]>;
  /** Adds the skills of plugins to the methods that read stored ones. */
  withSkills: <T extends DeploymentSkillBaseMethods>(base: T) => T;
  /** Reads a file of such a skill, and refuses every other path. */
  openFile: (filepath: string) => Promise<NodeJS.ReadableStream>;
}

/** Skills whose plugin is remembered. A forgotten one is found again as the next run starts. */
const MAX_KNOWN = 100_000;

const cut = (text: string, length: number): string =>
  text.slice(0, Math.max(0, length)).replace(/-+$/, '');

/**
 * The names the skills of one plugin have in a chat: the plugin's name goes in front, unless the
 * skill's own name starts with it. They depend on nothing else a person has, so that adding a
 * plugin never renames a skill that a chat or a prompt mentions.
 */
export function namePluginSkills(names: readonly string[], plugin: string): Map<string, string> {
  const prefix = plugin.replace(/[^a-z0-9]+/g, '-');
  const isPrefixed = (name: string) =>
    (name === prefix || name.startsWith(`${prefix}-`)) && validateSkillName(name).length === 0;
  /** Where both do not fit, the plugin's name is cut: the skill's own says more. */
  const qualify = (name: string) => {
    const front = cut(prefix, SKILL_NAME_MAX_LENGTH - name.length - 1);
    return front ? `${front}-${name}` : name;
  };
  const chosen = new Map<string, string>();
  const taken = new Set<string>();
  const ordered = [...new Set(names)].sort();
  for (const name of [
    ...ordered.filter(isPrefixed),
    ...ordered.filter((name) => !isPrefixed(name)),
  ]) {
    const wanted = isPrefixed(name) ? name : qualify(name);
    let result = wanted;
    for (let count = 2; taken.has(result); count++) {
      const end = `-${count}`;
      result = cut(wanted, SKILL_NAME_MAX_LENGTH - end.length) + end;
    }
    taken.add(result);
    chosen.set(name, result);
  }
  return chosen;
}

const COLLECTIONS = ['plugins', 'pluginversions', 'plugininstalls'] as const;

/** MongoDB's answer to a login that may not read a collection, as before its rights are renewed. */
const isRefused = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 13;

export function createPluginSkills(deps: PluginSkillsDeps): PluginSkills {
  const { db, logger } = deps;
  const known = new Map<string, StoredPackage>();
  let isMissingRights = false;
  const packages = createPackageCache({ ...deps, read: readSkills });

  /** The skills of an unpacked package as the ones LibreChat uses, by id. */
  async function readSkills(
    root: string,
    stored: StoredPackage,
  ): Promise<PackageContent<Map<string, DeploymentSkill>>> {
    const { skills } = await loadPluginSkills(root, `${stored.pluginId}:${stored.number}`);
    const names = namePluginSkills(
      skills.map(({ name }) => name),
      stored.name,
    );
    const shared = { createdAt: stored.createdAt, updatedAt: stored.createdAt };
    const sizes = new Map(
      skills.flatMap(({ files }) => files.map(({ filepath, bytes }) => [filepath, bytes])),
    );
    const value = new Map(
      skills.map((skill): [string, DeploymentSkill] => {
        const _id = pluginSkillId(stored, skill.name);
        return [
          _id.toString(),
          {
            ...skill,
            ...shared,
            _id,
            name: names.get(skill.name) ?? skill.name,
            version: stored.number,
            source: PLUGIN_SKILL_SOURCE,
            authorName: stored.displayName ?? stored.name,
            isPublic: false,
            deployment: false,
            sourceMetadata: {
              plugin: stored.name,
              directory: skill.sourceMetadata.directory,
            },
            /** The text of a file is kept once it is asked for, not for all of them. */
            files: skill.files.map(({ content: _content, isBinary: _isBinary, ...file }) => ({
              ...file,
              ...shared,
              skillId: _id,
              source: PLUGIN_SKILL_SOURCE,
            })),
          },
        ];
      }),
    );
    return { value, sizes };
  }

  function remember(id: string, stored: StoredPackage): void {
    known.delete(id);
    known.set(id, stored);
    if (known.size > MAX_KNOWN) {
      for (const [oldest] of known) {
        known.delete(oldest);
        break;
      }
    }
  }

  async function findVersions(user: PluginUser): Promise<StoredPackage[]> {
    const installs = new Map(
      (await db.listPluginInstalls(user.userId))
        .filter(({ enabled }) => enabled)
        .map(({ pluginId, version }) => [pluginId, version]),
    );
    if (installs.size === 0) {
      return [];
    }
    const [found, viewable] = await Promise.all([
      db.getPlugins([...installs.keys()]),
      deps.findAccessibleResources({
        ...user,
        resourceType: ResourceType.PLUGIN,
        requiredPermissions: PermissionBits.VIEW,
      }),
    ]);
    const visible = new Set(viewable.map(String));
    const plugins = found.filter(({ pluginId }) => visible.has(pluginId));
    const current = await db.getCurrentPluginVersions(plugins);
    const versions = await Promise.all(
      plugins.map(async (plugin): Promise<StoredPackage[]> => {
        const agreed = installs.get(plugin.pluginId) ?? 0;
        const latest = current.get(plugin.pluginId);
        const { owner, name, displayName } = plugin;
        if (latest && latest.since <= agreed) {
          return [{ ...latest, owner, name, displayName }];
        }
        const earlier = await db.getAgreedPluginVersion(plugin, agreed);
        if (!earlier) {
          return [];
        }
        const { contents: _contents, grants: _grants, ...version } = earlier;
        return [{ ...version, owner, name, displayName }];
      }),
    );
    return versions.flat();
  }

  async function findSkillIds(user: PluginUser): Promise<Types.ObjectId[]> {
    const { userId, role } = user;
    const isAllowed = await checkAccess({
      user: { id: userId, role: role ?? undefined },
      permissionType: PermissionTypes.PLUGINS,
      permissions: [Permissions.USE],
      getRoleByName: deps.getRoleByName,
    });
    if (!isAllowed) {
      return [];
    }
    try {
      const versions = await findVersions(user);
      return versions.flatMap((stored) =>
        stored.summary.skills.map((name) => {
          const id = pluginSkillId(stored, name);
          remember(id.toString(), stored);
          return id;
        }),
      );
    } catch (error) {
      if (!isRefused(error)) {
        throw error;
      }
      if (!isMissingRights) {
        isMissingRights = true;
        logger.warn(
          `[plugins] Plugins people added are left out of runs: the database login of this process may not read ${COLLECTIONS.join(', ')}. Renew its rights.`,
        );
      }
      return [];
    }
  }

  async function open(ids: readonly { toString(): string }[]): Promise<DeploymentSkillRegistry> {
    const wanted = new Set(ids.map(String).filter(isPluginSkillId));
    const stored = new Set<StoredPackage>();
    for (const id of wanted) {
      const found = known.get(id);
      if (found) {
        stored.add(found);
      }
    }
    const loaded = await Promise.all(
      [...stored].map((item) =>
        packages.get(item).catch((error) => {
          /** The other plugins still work. */
          logger.error('[plugins] The skills of a plugin cannot be read', {
            pluginId: item.pluginId,
            ...getSafeErrorMetadata(error),
          });
          return new Map<string, DeploymentSkill>();
        }),
      ),
    );
    const skills = new Map<string, DeploymentSkill>();
    for (const [id, skill] of loaded.flatMap((entries) => [...entries])) {
      /** Of two plugins with one name, the same one always wins. */
      const other = skills.get(skill.name);
      if (wanted.has(id) && (!other || id < other._id.toString())) {
        skills.set(skill.name, skill);
      }
    }
    return new DeploymentSkillRegistry(null, [...skills.values()]);
  }

  const layer: SkillLayer = {
    open,
    owns: isPluginSkillId,
    /** After the stored ones, so that a plugin with hundreds of skills does not push them out. */
    isLast: true,
    select: ({ on, off, allOn }) => {
      const [chosen, hidden] = [new Set(on), new Set(off)];
      return ({ _id }) => {
        const id = _id.toString();
        return chosen.has(id) || (allOn && !hidden.has(id));
      };
    },
  };

  return {
    findSkillIds,
    withSkills: (base) => layerSkillMethods(base, layer),
    openFile: packages.open,
  };
}
