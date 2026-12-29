import { logger } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PrincipalType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { LoadedSkillStates, LoadSkillStatesParams } from './skillStates';
import type { CheckAccessParams } from '~/middleware/access';
import type { SkillScope } from '~/agents/skills';
import { loadSkillStates, toSkillStatesRecord, resolveDefaultActiveOnShare } from './skillStates';
import { isPublicChannelRun } from '~/agents/ownAccess';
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
  /** Whether others read the answer, as in a channel. Asked beside the other reads. */
  isPublic?: Promise<boolean>;
}

export interface SkillAccessDeps<TId> extends Pick<LoadSkillStatesParams, 'getUserById'> {
  findAccessibleResources: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
    resourceType: ResourceType;
    requiredPermissions: number;
    /** Leaves out what was given to the user alone. */
    shared?: boolean;
  }) => Promise<TId[]>;
  /** Adds the deployment skills every user can read to the VIEW set. */
  withDeploymentSkillIds: (ids: TId[]) => TId[];
  canCreateSkill: () => Promise<boolean>;
  /** Whether the user's role may use skills at all, deployment skills included. */
  canUseSkills: () => Promise<boolean>;
}

export interface SkillAccess<TId> extends LoadedSkillStates {
  accessibleSkillIds: TId[];
  /**
   * Set when others read the answer: the readable skills without the user's own and those shared
   * with them by name. An agent gets only these, unless its author selected its skills.
   */
  sharedSkillIds?: TId[];
  editableSkillIds: TId[];
  skillCreateAllowed: boolean;
}

/**
 * Resolves which skills a user can read and edit, whether they may create one, and which ones
 * they switched on or off, for an agent run. Only the last read waits for another one, so it
 * starts as soon as the readable skills are known; with the capability off nothing is read.
 * The role is checked beside the other reads, and without its grant the run gets no skill.
 * A run whose answer others read creates and edits none.
 */
export async function loadSkillAccess<TId>(
  { enabled, userId, role, idOnTheSource, appConfig, isPublic }: SkillAccessParams,
  deps: SkillAccessDeps<TId>,
): Promise<SkillAccess<TId>> {
  const { getUserById } = deps;
  const loadStates = async (accessibleSkillIds: TId[]) => ({
    accessibleSkillIds,
    ...(await loadSkillStates({ userId, appConfig, getUserById, accessibleSkillIds })),
  });
  const none = async () => ({
    ...(await loadStates([])),
    editableSkillIds: [],
    skillCreateAllowed: false,
  });
  if (!enabled) {
    return none();
  }
  const find = (requiredPermissions: PermissionBits, shared?: true) =>
    deps.findAccessibleResources({
      userId,
      role,
      idOnTheSource,
      resourceType: ResourceType.SKILL,
      requiredPermissions,
      ...(shared && { shared }),
    });
  const findShared = async () =>
    (await isPublic)
      ? deps.withDeploymentSkillIds(await find(PermissionBits.VIEW, true))
      : undefined;
  const [allowed, viewable, sharedSkillIds, editableSkillIds, skillCreateAllowed] =
    await Promise.all([
      deps.canUseSkills(),
      find(PermissionBits.VIEW).then((ids) => loadStates(deps.withDeploymentSkillIds(ids))),
      findShared(),
      find(PermissionBits.EDIT),
      deps.canCreateSkill(),
    ]);
  if (!allowed) {
    return none();
  }
  if (sharedSkillIds) {
    return { ...viewable, sharedSkillIds, editableSkillIds: [], skillCreateAllowed: false };
  }
  return { ...viewable, editableSkillIds, skillCreateAllowed };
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

export interface SkillUseDeps<TPrincipal extends { principalType: string }> {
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

async function loadSkillUser<TPrincipal extends { principalType: string }>(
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
export function createSkillUseCheck<TPrincipal extends { principalType: string }>(
  deps: SkillUseDeps<TPrincipal>,
): SkillUseCheck {
  return ({ req, scopes, made, history }) => {
    const userId = req?.user?.id;
    let loaded: Promise<SkillUser | null> | undefined;
    let membership: Promise<TPrincipal[]> | undefined;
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
      const active = resolveSkillActive({
        skill: {
          _id: id,
          author: skill.author?.toString() ?? '',
          deployment: skill.deployment,
          marketplace: skill.marketplace,
        },
        userId: user.id,
        skillStates: user.skillStates,
        defaultActiveOnShare:
          history || resolveDefaultActiveOnShare(req?.config?.interfaceConfig?.skills),
        selectedByAgent: granting?.some((scope) => scope.selectedByAgent) === true,
      });
      if (!active) {
        return false;
      }
      if (skill.deployment === true) {
        return true;
      }
      try {
        membership ??= deps.getUserPrincipals({
          userId: user.id,
          role: user.role,
          idOnTheSource: user.idOnTheSource,
        });
        const principals = await membership;
        /** Where others read the answer, a skill that the author did not select counts only while
         *  it is shared with more than this person, as when the run's list is made. */
        const counted =
          granting?.some((scope) => scope.selectedByAgent) !== true && (await isPublicChannelRun())
            ? principals.filter(({ principalType }) => principalType !== PrincipalType.USER)
            : principals;
        return (
          counted.length > 0 &&
          (await deps.hasPermission(counted, ResourceType.SKILL, id, PermissionBits.VIEW))
        );
      } catch (error) {
        return unavailable(error);
      }
    };

    return { user: load, accept };
  };
}
