import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { LoadedSkillStates, LoadSkillStatesParams } from './skillStates';
import { loadSkillStates } from './skillStates';

export interface SkillAccessParams extends Pick<LoadSkillStatesParams, 'appConfig'> {
  /** Whether the skills capability is enabled for the agent endpoint. */
  enabled: boolean;
  userId: string;
  role?: string | null;
  /** `null` when the user is known to have none; left out, each lookup reads it again. */
  idOnTheSource?: string | null;
}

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
  canCreateSkill: () => Promise<boolean>;
  /** Whether the user's role may use skills at all, deployment skills included. */
  canUseSkills: () => Promise<boolean>;
}

export interface SkillAccess<TId> extends LoadedSkillStates {
  accessibleSkillIds: TId[];
  editableSkillIds: TId[];
  skillCreateAllowed: boolean;
}

/**
 * Resolves which skills a user can read and edit, whether they may create one, and which ones
 * they switched on or off, for an agent run. Only the last read waits for another one, so it
 * starts as soon as the readable skills are known; with the capability off nothing is read.
 * The role is checked beside the other reads, and without its grant the run gets no skill.
 */
export async function loadSkillAccess<TId>(
  { enabled, userId, role, idOnTheSource, appConfig }: SkillAccessParams,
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
  const [allowed, viewable, editableSkillIds, skillCreateAllowed] = await Promise.all([
    deps.canUseSkills(),
    deps
      .findAccessibleResources({
        userId,
        role,
        idOnTheSource,
        resourceType: ResourceType.SKILL,
        requiredPermissions: PermissionBits.VIEW,
      })
      .then((ids) => loadStates(deps.withDeploymentSkillIds(ids))),
    deps.findAccessibleResources({
      userId,
      role,
      idOnTheSource,
      resourceType: ResourceType.SKILL,
      requiredPermissions: PermissionBits.EDIT,
    }),
    deps.canCreateSkill(),
  ]);
  if (!allowed) {
    return none();
  }
  return { ...viewable, editableSkillIds, skillCreateAllowed };
}
