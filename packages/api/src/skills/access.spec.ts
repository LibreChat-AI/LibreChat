import { PermissionBits, ResourceType } from 'librechat-data-provider';
import { loadSkillAccess } from './access';

function makeDeps() {
  return {
    findAccessibleResources: jest.fn(
      async ({ requiredPermissions }: { requiredPermissions: number }) =>
        requiredPermissions === PermissionBits.EDIT ? ['edit-1'] : ['view-1'],
    ),
    withDeploymentSkillIds: jest.fn((ids: string[]) => [...ids, 'deployment-1']),
    findPluginSkillIds: jest.fn(async () => [] as string[]),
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
      pluginServers: [],
      skillCreateAllowed: false,
      skillStates: {},
      defaultActiveOnShare: false,
    });
    expect(deps.getUserById).not.toHaveBeenCalled();
    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(deps.canCreateSkill).not.toHaveBeenCalled();
  });

  it('names the servers of plugins only for a role that may use skills', async () => {
    const deps = { ...makeDeps(), findPluginServers: jest.fn(async () => ['kit-docs']) };
    const user = { enabled: true, userId: 'user-1', role: 'USER' };
    expect((await loadSkillAccess(user, deps)).pluginServers).toEqual(['kit-docs']);
    deps.canUseSkills.mockResolvedValue(false);
    expect((await loadSkillAccess(user, deps)).pluginServers).toEqual([]);
    deps.findPluginServers.mockClear();
    await loadSkillAccess({ ...user, enabled: false }, deps);
    expect(deps.findPluginServers).not.toHaveBeenCalled();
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
      pluginServers: [],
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
});
