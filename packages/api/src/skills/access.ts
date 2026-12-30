import { logger } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { LoadedSkillStates, LoadSkillStatesParams } from './skillStates';
import type { CheckAccessParams } from '~/middleware/access';
import type { SkillScope } from '~/agents/skills';
import { loadSkillStates, toSkillStatesRecord, resolveDefaultActiveOnShare } from './skillStates';
import { isPluginSkillId } from '~/plugins/library/ids';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveSkillActive } from '~/agents/skills';
import { checkAccess } from '~/middleware/access';

export interface SkillAccessParams extends Pick<LoadSkillStatesParams, 'appConfig'> {
  /** Whether the skills capability is enabled for the agent endpoint. */
  enabled: boolean;
  userId: string;
  role?: string | null;
  /** `null` when the user is known to have none; left out, each lookup reads it again. */
  idOnTheSource?: string | null;
}

export interface SkillAccessUser {
  userId: string;
  role?: string | null;
  idOnTheSource?: string | null;
}

export type FindPluginSkillIds<TId> = (user: SkillAccessUser) => Promise<TId[]>;

/**
 * Adding a plugin is what turns its skills on, so they count as switched on by the user until
 * they switch one off.
 */
const withPluginStates = (
  states: LoadedSkillStates['skillStates'],
  ids: readonly { toString(): string }[],
): LoadedSkillStates['skillStates'] =>
  ids.length === 0
    ? states
    : { ...Object.fromEntries(ids.map((id) => [id.toString(), true])), ...states };

export interface SkillAccessDeps<TId> extends Pick<LoadSkillStatesParams, 'getUserById'> {
  findAccessibleResources: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
    resourceType: ResourceType;
    requiredPermissions: number;
  }) => Promise<TId[]>;
  /** Adds the deployment skills every user can read to the VIEW set. */
  withDeploymentSkillIds: (ids: TId[]) => TId[];
  /** The skills of the plugins the user has switched on. */
  findPluginSkillIds: FindPluginSkillIds<TId>;
  /** The MCP servers of those plugins, by name. */
  findPluginServers?: FindPluginSkillIds<string>;
  canCreateSkill: () => Promise<boolean>;
  /** Whether the user's role may use skills at all, deployment skills included. */
  canUseSkills: () => Promise<boolean>;
}

export interface SkillAccess<TId> extends LoadedSkillStates {
  accessibleSkillIds: TId[];
  editableSkillIds: TId[];
  skillCreateAllowed: boolean;
  /** They follow the skills: an agent has them where it has all skills of the person. */
  pluginServers: string[];
}

/**
 * Resolves which skills a user can read and edit, whether they may create one, and which ones
 * they switched on or off, for an agent run. Only the last read waits for another one, so it
 * starts as soon as the readable skills are known; with the capability off nothing is read.
 * The role is checked beside the other reads, and without its grant the run gets no skill.
 */
export async function loadSkillAccess<TId extends { toString(): string }>(
  { enabled, userId, role, idOnTheSource, appConfig }: SkillAccessParams,
  deps: SkillAccessDeps<TId>,
): Promise<SkillAccess<TId>> {
  const { getUserById } = deps;
  const loadStates = (accessibleSkillIds: TId[]) =>
    loadSkillStates({ userId, appConfig, getUserById, accessibleSkillIds });
  const none = async () => ({
    ...(await loadStates([])),
    accessibleSkillIds: [],
    editableSkillIds: [],
    pluginServers: [],
    skillCreateAllowed: false,
  });
  if (!enabled) {
    return none();
  }
  const plugged = deps.findPluginSkillIds({ userId, role, idOnTheSource });
  const [allowed, pluginSkillIds, viewable, editableSkillIds, skillCreateAllowed, pluginServers] =
    await Promise.all([
      deps.canUseSkills(),
      plugged,
      deps
        .findAccessibleResources({
          userId,
          role,
          idOnTheSource,
          resourceType: ResourceType.SKILL,
          requiredPermissions: PermissionBits.VIEW,
        })
        .then(async (stored) => {
          const ids = deps.withDeploymentSkillIds(stored);
          return { ids, ...(await loadStates(ids.length > 0 ? ids : await plugged)) };
        }),
      deps.findAccessibleResources({
        userId,
        role,
        idOnTheSource,
        resourceType: ResourceType.SKILL,
        requiredPermissions: PermissionBits.EDIT,
      }),
      deps.canCreateSkill(),
      deps.findPluginServers?.({ userId, role, idOnTheSource }) ?? [],
    ]);
  if (!allowed) {
    return none();
  }
  const { ids, skillStates, defaultActiveOnShare } = viewable;
  return {
    pluginServers,
    editableSkillIds,
    skillCreateAllowed,
    defaultActiveOnShare,
    accessibleSkillIds: [...ids, ...pluginSkillIds],
    skillStates: withPluginStates(skillStates, pluginSkillIds),
  };
}

/** A skill a lookup found, as far as the use check reads it. */
export interface SkillCandidate {
  _id: { toString(): string };
  author?: { toString(): string };
  deployment?: boolean;
  deletingAt?: Date;
  marketplace?: { disabled?: boolean };
}

export interface SkillUser {
  id: string;
  role?: string;
  idOnTheSource: string | null;
  skillStates: LoadedSkillStates['skillStates'];
}

export interface SkillUseParams {
  req?: { user?: { id?: string }; config?: LoadSkillStatesParams['appConfig'] };
  /** The scopes of the agents the skill is for. Missing scope refuses use. */
  scopes?: ReadonlyArray<SkillScope>;
  /** Reload a prior choice without applying the current agent or shared activation default. */
  history?: boolean;
  /** The skills made in this run, which no scope has to name. */
  made?: ReadonlySet<string>;
}

export interface SkillUse {
  /** The user as stored now, when they still exist and their role may use skills. */
  user: () => Promise<SkillUser | null>;
  /** Whether the user may use this skill now. Failed lookups throw a safe error. */
  accept: (skill: SkillCandidate) => Promise<boolean>;
}

export type SkillUseCheck = (params: SkillUseParams) => SkillUse;

export interface SkillUseDeps<TPrincipal> {
  getUserById: (
    id: string,
    select: string,
  ) => Promise<
    | {
        role?: string | null;
        idOnTheSource?: string | null;
        skillStates?: Map<string, boolean> | Record<string, boolean>;
      }
    | null
    | undefined
  >;
  getRoleByName: CheckAccessParams['getRoleByName'];
  findPluginSkillIds: FindPluginSkillIds<{ toString(): string }>;
  /** The skills of the plugins that belong to an agent. */
  findAgentSkillIds?: (
    agent: NonNullable<SkillScope['plugins']>,
    user: SkillAccessUser,
  ) => Promise<string[]>;
  getUserPrincipals: (params: {
    userId: string;
    role?: string;
    idOnTheSource: string | null;
  }) => Promise<TPrincipal[]>;
  hasPermission: (
    principals: TPrincipal[],
    resourceType: ResourceType,
    resourceId: string,
    requiredPermission: number,
  ) => Promise<boolean>;
}

async function loadSkillUser<TPrincipal>(
  userId: string,
  { getUserById, getRoleByName }: SkillUseDeps<TPrincipal>,
): Promise<SkillUser | null> {
  const user = await getUserById(userId, 'role skillStates idOnTheSource');
  if (!user) {
    return null;
  }
  const role = user.role ?? undefined;
  const allowed = await checkAccess({
    user: { id: userId, role },
    permissionType: PermissionTypes.SKILLS,
    permissions: [Permissions.USE],
    getRoleByName,
  });
  if (!allowed) {
    return null;
  }
  return {
    id: userId,
    role,
    idOnTheSource: user.idOnTheSource ?? null,
    skillStates: toSkillStatesRecord(user.skillStates),
  };
}

/**
 * The one check of whether a skill may be used, asked at the moment of use about the skill a
 * lookup found: the role's grant, the scope of the run, a takedown or deletion, the user's
 * switch, and their access to it. The user is read once for each use check made, so ask for
 * one with every call.
 */
export function createSkillUseCheck<TPrincipal>(deps: SkillUseDeps<TPrincipal>): SkillUseCheck {
  return ({ req, scopes, made, history }) => {
    const userId = req?.user?.id;
    let loaded: Promise<SkillUser | null> | undefined;
    let membership: Promise<TPrincipal[]> | undefined;
    let plugged: Promise<Set<string>> | undefined;
    let conveyed: Promise<Set<string>> | undefined;
    const unavailable = (error: unknown): never => {
      logger.warn('[skillUse] Could not check access to a skill', getSafeErrorMetadata(error));
      throw new Error('Could not check skill access. Please try again.');
    };
    const load = (): Promise<SkillUser | null> => {
      loaded ??=
        userId && (history || scopes?.length)
          ? loadSkillUser(userId, deps).catch(unavailable)
          : Promise.resolve(null);
      return loaded;
    };

    /** Read again now: the plugin may be removed, switched off or no longer shared. */
    const hasPluginSkill = async ({ id, role, idOnTheSource }: SkillUser, skillId: string) => {
      plugged ??= deps
        .findPluginSkillIds({ userId: id, role, idOnTheSource })
        .then((ids) => new Set(ids.map(String)), unavailable);
      if ((await plugged).has(skillId)) {
        return true;
      }
      conveyed ??= Promise.all(
        (scopes ?? []).map(async ({ plugins }) =>
          plugins && deps.findAgentSkillIds
            ? deps.findAgentSkillIds(plugins, { userId: id, role, idOnTheSource })
            : [],
        ),
      ).then((found) => new Set(found.flat()), unavailable);
      return (await conveyed).has(skillId);
    };

    const accept = async (skill: SkillCandidate): Promise<boolean> => {
      const user = await load();
      if (!user || skill.deletingAt) {
        return false;
      }
      const id = String(skill._id);
      const granting = scopes?.filter((scope) => scope.ids.includes(id));
      if (!history && granting?.length === 0 && !made?.has(id)) {
        return false;
      }
      const isPlugin = isPluginSkillId(id);
      if (isPlugin && !(await hasPluginSkill(user, id))) {
        return false;
      }
      const active = resolveSkillActive({
        skill: {
          _id: id,
          author: skill.author?.toString() ?? '',
          deployment: skill.deployment,
          marketplace: skill.marketplace,
        },
        userId: user.id,
        skillStates: isPlugin ? withPluginStates(user.skillStates, [id]) : user.skillStates,
        defaultActiveOnShare:
          history || resolveDefaultActiveOnShare(req?.config?.interfaceConfig?.skills),
        selectedByAgent: granting?.some((scope) => scope.selectedByAgent) === true,
      });
      if (!active) {
        return false;
      }
      if (skill.deployment === true || isPlugin) {
        return true;
      }
      try {
        membership ??= deps.getUserPrincipals({
          userId: user.id,
          role: user.role,
          idOnTheSource: user.idOnTheSource,
        });
        const principals = await membership;
        return (
          principals.length > 0 &&
          (await deps.hasPermission(principals, ResourceType.SKILL, id, PermissionBits.VIEW))
        );
      } catch (error) {
        return unavailable(error);
      }
    };

    return { user: load, accept };
  };
}
