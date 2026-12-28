import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import { inPublicRun } from '~/agents/__tests__/helpers/publicRun';
import { createSkillUseCheck, loadSkillAccess } from './access';

function makeDeps() {
  return {
    findAccessibleResources: jest.fn(
      async ({ requiredPermissions }: { requiredPermissions: number }) =>
        requiredPermissions === PermissionBits.EDIT ? ['edit-1'] : ['view-1'],
    ),
    withDeploymentSkillIds: jest.fn((ids: string[]) => [...ids, 'deployment-1']),
    canCreateSkill: jest.fn(async () => true),
    canUseSkills: jest.fn(async () => true),
    getUserById: jest.fn(async () => ({ skillStates: { 'view-1': false } })),
  };
}

describe('loadSkillAccess', () => {
  it('reads nothing while the skills capability is off', async () => {
    const deps = makeDeps();
    const access = await loadSkillAccess({ enabled: false, userId: 'user-1', role: 'USER' }, deps);

    expect(access).toEqual({
      accessibleSkillIds: [],
      editableSkillIds: [],
      skillCreateAllowed: false,
      skillStates: {},
      defaultActiveOnShare: false,
    });
    expect(deps.getUserById).not.toHaveBeenCalled();
    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(deps.canCreateSkill).not.toHaveBeenCalled();
  });

  it('starts the view, edit and create reads together', async () => {
    const deps = makeDeps();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.findAccessibleResources.mockImplementationOnce(async () => {
      await gate;
      return ['view-1'];
    });

    const pending = loadSkillAccess(
      { enabled: true, userId: 'user-1', role: 'USER', idOnTheSource: null },
      deps,
    );
    await Promise.resolve();
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(2);
    expect(deps.canCreateSkill).toHaveBeenCalledTimes(1);
    release();

    expect(await pending).toEqual({
      accessibleSkillIds: ['view-1', 'deployment-1'],
      editableSkillIds: ['edit-1'],
      skillCreateAllowed: true,
      skillStates: { 'view-1': false },
      defaultActiveOnShare: false,
    });
    expect(deps.findAccessibleResources).toHaveBeenCalledWith({
      userId: 'user-1',
      role: 'USER',
      idOnTheSource: null,
      resourceType: ResourceType.SKILL,
      requiredPermissions: PermissionBits.VIEW,
    });
  });

  it('for an answer that others read, tells the shared skills apart and gives none to change', async () => {
    const deps = makeDeps();
    const find = async ({
      requiredPermissions,
      shared,
    }: {
      requiredPermissions: number;
      shared?: boolean;
    }) => {
      if (requiredPermissions === PermissionBits.EDIT) return ['own'];
      return shared ? ['team'] : ['own', 'team'];
    };
    const access = await loadSkillAccess(
      { enabled: true, userId: 'user-1', role: 'USER', isPublic: Promise.resolve(true) },
      { ...deps, findAccessibleResources: find },
    );
    expect(access).toMatchObject({
      accessibleSkillIds: ['own', 'team', 'deployment-1'],
      sharedSkillIds: ['team', 'deployment-1'],
      editableSkillIds: [],
      skillCreateAllowed: false,
    });
  });
});

describe('createSkillUseCheck in a run that others read', () => {
  it('takes a skill its author did not select only while more than the person have it', async () => {
    const check = createSkillUseCheck({
      getUserById: async () => ({ role: 'USER' }),
      getRoleByName: async () => ({ permissions: { SKILLS: { USE: true } } }) as never,
      getUserPrincipals: async () => [
        { principalType: PrincipalType.USER },
        { principalType: PrincipalType.PUBLIC },
      ],
      /* Unshared since the run's list was made: only the person's own grant is left. */
      hasPermission: async (principals) =>
        principals.some(({ principalType }) => principalType === PrincipalType.USER),
    });
    const accepts = (selectedByAgent: boolean) =>
      check({
        req: { user: { id: 'user' } },
        scopes: [{ ids: ['skill'], selectedByAgent }],
      }).accept({ _id: 'skill', author: 'user' });

    await expect(
      inPublicRun(async () => [await accepts(false), await accepts(true)]),
    ).resolves.toEqual([false, true]);
  });
});
