import {
  ShareScope,
  getShareScopes,
  resolveSharingUpdate,
  getSharingPreconditions,
} from './sharing';
import { Permissions, PermissionTypes } from './permissions';

const lookupsOff = {
  [PermissionTypes.PEOPLE_PICKER]: {
    [Permissions.VIEW_USERS]: false,
    [Permissions.VIEW_GROUPS]: false,
    [Permissions.VIEW_ROLES]: false,
  },
};

describe('resolveSharingUpdate', () => {
  it('turns on the lookups a scope needs when the update turns the scope on', () => {
    const result = resolveSharingUpdate(lookupsOff, {
      [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true, [Permissions.SHARE_GROUPS]: true },
    });

    expect(result).toEqual({
      ok: true,
      value: {
        [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true, [Permissions.SHARE_GROUPS]: true },
        [PermissionTypes.PEOPLE_PICKER]: {
          [Permissions.VIEW_USERS]: true,
          [Permissions.VIEW_GROUPS]: true,
          [Permissions.VIEW_ROLES]: true,
        },
      },
    });
  });

  it('turns on the group lookups when SHARE turns on a group scope a legacy role inherits', () => {
    const result = resolveSharingUpdate(
      { ...lookupsOff, [PermissionTypes.AGENTS]: { [Permissions.SHARE]: false } },
      { [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true } },
    );

    expect(result.ok && result.value[PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]: true,
      [Permissions.VIEW_GROUPS]: true,
      [Permissions.VIEW_ROLES]: true,
    });
  });

  it('refuses an update that turns a scope on and its lookup off', () => {
    const result = resolveSharingUpdate(lookupsOff, {
      [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true },
      [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_USERS]: false },
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.conflicts).toEqual([
      {
        permissionType: PermissionTypes.AGENTS,
        scope: ShareScope.PEOPLE,
        lookup: Permissions.VIEW_USERS,
      },
    ]);
  });

  it('refuses turning a lookup off while a stored scope of another resource needs it', () => {
    const result = resolveSharingUpdate(
      {
        [PermissionTypes.PROMPTS]: { [Permissions.SHARE]: false, [Permissions.SHARE_GROUPS]: true },
        [PermissionTypes.PEOPLE_PICKER]: {
          [Permissions.VIEW_USERS]: true,
          [Permissions.VIEW_GROUPS]: true,
          [Permissions.VIEW_ROLES]: true,
        },
      },
      { [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_GROUPS]: false } },
    );

    expect(result.ok).toBe(false);
  });
});

describe('getShareScopes', () => {
  it('lets a role stored before SHARE_GROUPS keep sharing with groups through SHARE', () => {
    expect(
      getShareScopes({ [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: false }),
    ).toEqual({
      [ShareScope.PEOPLE]: true,
      [ShareScope.GROUPS]: true,
      [ShareScope.EVERYONE]: false,
    });
  });
});

describe('getSharingPreconditions', () => {
  it('ties turning a lookup off to the scope bits it was checked against', () => {
    const expected = getSharingPreconditions(
      { [PermissionTypes.AGENTS]: { [Permissions.SHARE]: false } },
      { [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_USERS]: false } },
    );

    expect(expected[`${PermissionTypes.AGENTS}.${Permissions.SHARE}`]).toBe(false);
    expect(expected[`${PermissionTypes.AGENTS}.${Permissions.SHARE_GROUPS}`]).toBeNull();
  });

  it('ties turning a scope on to the lookups it needs being on', () => {
    expect(
      getSharingPreconditions(
        {},
        {
          [PermissionTypes.SKILLS]: {
            [Permissions.SHARE]: true,
            [Permissions.SHARE_GROUPS]: false,
          },
        },
      ),
    ).toEqual({ [`${PermissionTypes.PEOPLE_PICKER}.${Permissions.VIEW_USERS}`]: true });
  });
});
