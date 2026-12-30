import { Types } from 'mongoose';
import { validateSkillName } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
  SKILL_NAME_MAX_LENGTH,
} from 'librechat-data-provider';
import type { PluginMethods } from '@librechat/data-schemas';
import type {
  DeploymentSkillBaseMethods,
  LayeredSkillMethods,
  DeploymentSkill,
  SkillLayer,
} from '~/skills/deployment';
import type { StoredPackage, PackageContent, PackageCacheDeps } from './packages';
import type { CheckAccessParams } from '~/middleware/access';
import { DeploymentSkillRegistry, layerSkillMethods } from '~/skills/deployment';
import { PLUGIN_SKILL_SOURCE, isPluginSkillId, pluginSkillId } from './ids';
import { createPackageCache, hasCode } from './packages';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { loadPluginSkills } from '../skills';

export interface PluginUser {
  userId: string;
  role?: string | null;
  idOnTheSource?: string | null;
}

export interface PluginSkillsDeps<TId>
  extends Pick<PackageCacheDeps<never>, 'store' | 'loadConfig'> {
  /** An id as the caller's database has it. */
  toId: (id: string) => TId;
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

export interface FindSkillsOptions {
  /** Also the plugins in the person's list that are switched off. */
  withOff?: boolean;
}

export interface PluginSkills<TId> {
  /**
   * The skills of the plugins a person has switched on, in the versions they agreed to. This is the
   * only place that reads the database; everything else goes by the ids it returned.
   */
  findSkillIds: (user: PluginUser, options?: FindSkillsOptions) => Promise<TId[]>;
  /** Adds the skills of plugins to the methods that read stored ones. */
  withSkills: <T extends DeploymentSkillBaseMethods>(base: T) => T & LayeredSkillMethods;
  /** Reads a file of such a skill, and refuses every other path. */
  openFile: (filepath: string) => Promise<NodeJS.ReadableStream>;
}

/** A run keeps to the version it started with while newer ones arrive. */
const MAX_VERSIONS = 3;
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
const isRefused = (error: unknown): boolean => hasCode(error, 13);

export function createPluginSkills<TId>(deps: PluginSkillsDeps<TId>): PluginSkills<TId> {
  const { db, logger } = deps;
  /** The versions behind an id, newest first. */
  const known = new Map<string, StoredPackage[]>();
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
        const id = pluginSkillId(stored, skill.name);
        const _id = new Types.ObjectId(id);
        return [
          id,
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
    const others = (known.get(id) ?? []).filter(({ number }) => number !== stored.number);
    known.delete(id);
    known.set(id, [stored, ...others].sort((a, b) => b.number - a.number).slice(0, MAX_VERSIONS));
    if (known.size > MAX_KNOWN) {
      for (const [oldest] of known) {
        known.delete(oldest);
        break;
      }
    }
  }

  async function findVersions(
    user: PluginUser,
    { withOff = false }: FindSkillsOptions = {},
  ): Promise<StoredPackage[]> {
    const installs = new Map(
      (await db.listPluginInstalls(user.userId))
        .filter(({ enabled }) => enabled || withOff)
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

  async function findSkillIds(user: PluginUser, options?: FindSkillsOptions): Promise<TId[]> {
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
      const versions = await findVersions(user, options);
      return versions.flatMap((stored) =>
        stored.summary.skills.map((name) => {
          const id = pluginSkillId(stored, name);
          remember(id, stored);
          return deps.toId(id);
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

  async function open(
    ids: readonly { toString(): string }[],
    version?: number,
  ): Promise<DeploymentSkillRegistry> {
    const wanted = new Set(ids.map(String).filter(isPluginSkillId));
    const stored = new Set<StoredPackage>();
    for (const id of wanted) {
      const versions = known.get(id) ?? [];
      const found =
        version === undefined ? versions[0] : versions.find(({ number }) => number === version);
      if (found) {
        stored.add(found);
      }
    }
    /** By name, with the id. */
    const unreadable = new Map<string, string>();
    const loaded = await Promise.all(
      [...stored].map((item) =>
        packages.get(item).catch((error) => {
          /** The other plugins still work. */
          logger.error('[plugins] The skills of a plugin cannot be read', {
            pluginId: item.pluginId,
            ...getSafeErrorMetadata(error),
          });
          for (const [own, name] of namePluginSkills(item.summary.skills, item.name)) {
            const id = pluginSkillId(item, own);
            if (wanted.has(id) && id < (unreadable.get(name) ?? '~')) {
              unreadable.set(name, id);
            }
          }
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
    for (const [name, id] of unreadable) {
      const other = skills.get(name);
      if (other && other._id.toString() < id) {
        unreadable.delete(name);
      } else {
        skills.delete(name);
      }
    }
    return new DeploymentSkillRegistry(null, [...skills.values()], new Set(unreadable.keys()));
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
