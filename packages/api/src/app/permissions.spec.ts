import { logger, loadDefaultInterface } from '@librechat/data-schemas';
import {
  SystemRoles,
  Permissions,
  roleDefaults,
  RetentionMode,
  PermissionTypes,
  getConfigDefaults,
  PERMISSION_TYPE_INTERFACE_FIELDS,
} from 'librechat-data-provider';
import type { TConfigDefaults, TCustomConfig } from 'librechat-data-provider';
import type { AppConfig, IRole } from '@librechat/data-schemas';
import { updateInterfacePermissions, createInterfacePermissionSync } from './permissions';

const mockUpdateAccessPermissions = jest.fn();
const mockGetRoleByName = jest.fn();
const mockMarkRoleMigration = jest.fn().mockResolvedValue(true);

describe('updateInterfacePermissions - permissions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Mock getRoleByName to return null (no existing permissions)
    mockGetRoleByName.mockResolvedValue(null);
  });

  it('should call updateAccessPermissions with the correct parameters when permission types are true', async () => {
    const config = {
      interface: {
        prompts: {
          use: true,
          share: false,
          public: false,
        },
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: {
          use: true,
          share: false,
          public: false,
        },
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: true,
        },
        mcpServers: {
          use: true,
          create: true,
          share: false,
          public: false,
        },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Check USER role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      null,
    );

    // Check ADMIN role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      null,
    );
  });

  it('does not rewrite a stored TEMPORARY_CHAT permission when retentionMode is ephemeral', async () => {
    const config = {
      interface: {
        retentionMode: RetentionMode.EPHEMERAL,
        temporaryChat: false,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    /** The forced mode is overlaid where the control is rendered; persisting it here would
     *  survive a later return to `temporary` and silently grant access the operator removed. */
    for (const role of [SystemRoles.USER, SystemRoles.ADMIN]) {
      expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
        role,
        expect.objectContaining({
          [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: false },
        }),
        null,
      );
    }
  });

  it.each([
    ['only categories', { categories: { list: [{ value: 'legal' }] } }, undefined],
    ['use: true', { use: true, categories: { list: [] } }, true],
    ['use: false', { use: false }, false],
  ])('applies marketplace access from a block with %s', async (_name, marketplace, expected) => {
    /** The stored access is the opposite of what would be written, so a reset is visible. */
    mockGetRoleByName.mockImplementation(async (name: string) => ({
      name,
      permissions: {
        ...roleDefaults[name as SystemRoles.USER].permissions,
        [PermissionTypes.MARKETPLACE]: {
          [Permissions.USE]: !(expected ?? false),
          [Permissions.PUBLISH]: false,
        },
      },
    }));
    const config = { interface: { marketplace } };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });

    await updateInterfacePermissions({
      appConfig: { config, interfaceConfig } as unknown as AppConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const written = mockUpdateAccessPermissions.mock.calls.find(
      ([role]) => role === SystemRoles.USER,
    )?.[1];
    expect(written?.[PermissionTypes.MARKETPLACE]?.[Permissions.USE]).toBe(expected);
  });

  it('should call updateAccessPermissions with false when permission types are false', async () => {
    const config = {
      interface: {
        prompts: {
          use: false,
          share: false,
          public: false,
        },
        bookmarks: false,
        memories: false,
        multiConvo: false,
        agents: {
          use: false,
          share: false,
          public: false,
        },
        temporaryChat: false,
        runCode: false,
        webSearch: false,
        fileSearch: false,
        fileCitations: false,
        peoplePicker: {
          users: false,
          groups: false,
          roles: false,
        },
        marketplace: {
          use: false,
        },
        mcpServers: {
          use: true,
          create: true,
          share: false,
          public: false,
        },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: false },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: false },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: false },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: false },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: false },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: false },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Check USER role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      null,
    );

    // Check ADMIN role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      null,
    );
  });

  it('should call updateAccessPermissions with role-specific defaults when permission types are not specified in config', async () => {
    const config = {};
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Check USER role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      null,
    );

    // Check ADMIN role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      null,
    );
  });

  it('should call updateAccessPermissions with mixed values for permission types', async () => {
    const config = {
      interface: {
        prompts: true,
        bookmarks: false,
        memories: true,
        multiConvo: undefined,
        agents: true,
        temporaryChat: undefined,
        runCode: false,
        webSearch: true,
        fileSearch: false,
        fileCitations: true,
      },
    };
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: false },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Check USER role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      null,
    );

    // Check ADMIN role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      null,
    );
  });

  it('should use default values when config is undefined', async () => {
    const config = undefined;
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Check USER role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      null,
    );

    // Check ADMIN role call
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      null,
    );
  });

  it('should only update permissions that do not exist when no config provided', async () => {
    // Mock that some permissions already exist (with SHARE/SHARE_PUBLIC as they would be post-#11283)
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = undefined;
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Should be called with all permissions EXCEPT prompts and agents (which already exist)
    const expectedPermissionsForUser = {
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      expect.objectContaining({
        permissions: expect.objectContaining({
          [PermissionTypes.PROMPTS]: expect.objectContaining({ [Permissions.USE]: false }),
          [PermissionTypes.AGENTS]: expect.objectContaining({ [Permissions.USE]: true }),
        }),
      }),
    );
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      expect.objectContaining({
        permissions: expect.objectContaining({
          [PermissionTypes.PROMPTS]: expect.objectContaining({ [Permissions.USE]: false }),
          [PermissionTypes.AGENTS]: expect.objectContaining({ [Permissions.USE]: true }),
        }),
      }),
    );
  });

  it('should override existing permissions when explicitly configured', async () => {
    // Mock that some permissions already exist (with SHARE/SHARE_PUBLIC as they would be post-#11283)
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      },
    });

    const config = {
      interface: {
        prompts: true, // Explicitly set, should override existing false
        // agents not specified, so existing false should be preserved
        // bookmarks not specified, so existing false should be preserved
      },
    };
    const configDefaults = {
      interface: {
        prompts: false,
        agents: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Should update prompts (explicitly configured) and all other permissions that don't exist
    const expectedPermissionsForUser = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        // CREATE/SHARE/SHARE_PUBLIC not included since prompts: true is boolean and PROMPTS already exists
      }, // Explicitly configured
      // All other permissions that don't exist in the database
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: false,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.CONFIGURE_OBO]: false,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
        [Permissions.SHARE_CHATS]: false,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    const expectedPermissionsForAdmin = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: true,
        // CREATE/SHARE/SHARE_PUBLIC not included since prompts: true is boolean and PROMPTS already exists
      }, // Explicitly configured
      // All other permissions that don't exist in the database
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.READ]: true,
        [Permissions.UPDATE]: true,
        [Permissions.OPT_OUT]: undefined,
      },
      [PermissionTypes.MULTI_CONVO]: { [Permissions.USE]: true },
      [PermissionTypes.TEMPORARY_CHAT]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.FILE_CITATIONS]: { [Permissions.USE]: true },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.CONFIGURE_OBO]: true,
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SHARED_LINKS]: {
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
        [Permissions.SHARE_CHATS]: true,
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
      },
    };

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      expectedPermissionsForUser,
      expect.objectContaining({
        permissions: expect.any(Object),
      }),
    );
    expect(mockUpdateAccessPermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      expectedPermissionsForAdmin,
      expect.objectContaining({
        permissions: expect.any(Object),
      }),
    );
  });

  it('should handle memories OPT_OUT based on personalization when memories are enabled', async () => {
    const config = {
      interface: {
        memories: true,
      },
      memory: {
        // Memory enabled with personalization
        agent: {
          id: 'test-agent-id',
        },
        personalize: true,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    // Both roles should have OPT_OUT set to true when personalization is enabled
    expect(userCall[1][PermissionTypes.MEMORIES][Permissions.OPT_OUT]).toBe(true);
    expect(adminCall[1][PermissionTypes.MEMORIES][Permissions.OPT_OUT]).toBe(true);
  });

  it('should use role-specific defaults for PEOPLE_PICKER when peoplePicker config is undefined', async () => {
    const config = {
      interface: {
        // peoplePicker is not defined at all
        prompts: true,
        bookmarks: true,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    expect(mockUpdateAccessPermissions).toHaveBeenCalledTimes(2);

    // Get the calls to updateAccessPermissions
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    // For USER role, PEOPLE_PICKER should use USER defaults (false)
    expect(userCall[1][PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]: false,
      [Permissions.VIEW_GROUPS]: false,
      [Permissions.VIEW_ROLES]: false,
    });

    // For ADMIN role, PEOPLE_PICKER should use ADMIN defaults (true)
    expect(adminCall[1][PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]: true,
      [Permissions.VIEW_GROUPS]: true,
      [Permissions.VIEW_ROLES]: true,
    });
  });

  it('should only call getRoleByName once per role for efficiency', async () => {
    const config = {
      interface: {
        prompts: true,
        bookmarks: true,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Should call getRoleByName exactly twice (once for USER, once for ADMIN)
    expect(mockGetRoleByName).toHaveBeenCalledTimes(2);
    expect(mockGetRoleByName).toHaveBeenCalledWith(SystemRoles.USER);
    expect(mockGetRoleByName).toHaveBeenCalledWith(SystemRoles.ADMIN);
  });

  it('should use role-specific defaults for complex permissions when not configured', async () => {
    const config = {
      interface: {
        // Only configure some permissions, leave others undefined
        bookmarks: true,
        multiConvo: false,
      },
    };
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        multiConvo: true,
        agents: true,
        temporaryChat: true,
        runCode: true,
        webSearch: true,
        fileSearch: true,
        fileCitations: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    // Check PROMPTS permissions use role defaults
    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });

    expect(adminCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });

    // Check AGENTS permissions use role defaults
    expect(userCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });

    expect(adminCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });

    // Check MEMORIES permissions use role defaults
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.READ]: true,
      [Permissions.UPDATE]: true,
      [Permissions.OPT_OUT]: undefined,
    });

    expect(adminCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.READ]: true,
      [Permissions.UPDATE]: true,
      [Permissions.OPT_OUT]: undefined,
    });
  });

  it('should populate missing PEOPLE_PICKER and MARKETPLACE permissions with role-specific defaults', async () => {
    // Mock that PEOPLE_PICKER and MARKETPLACE permissions don't exist yet
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.PROMPTS]: { [Permissions.USE]: true },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
        // PEOPLE_PICKER and MARKETPLACE are missing
      },
    });

    const config = {
      interface: {
        prompts: true,
        bookmarks: true,
      },
    };
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    // Check that PEOPLE_PICKER uses role-specific defaults from roleDefaults
    expect(userCall[1][PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_USERS
        ],
      [Permissions.VIEW_GROUPS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_GROUPS
        ],
      [Permissions.VIEW_ROLES]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_ROLES
        ],
    });

    expect(adminCall[1][PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_USERS
        ],
      [Permissions.VIEW_GROUPS]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_GROUPS
        ],
      [Permissions.VIEW_ROLES]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.PEOPLE_PICKER][
          Permissions.VIEW_ROLES
        ],
    });

    // Check that MARKETPLACE uses role-specific defaults from roleDefaults
    expect(userCall[1][PermissionTypes.MARKETPLACE]).toEqual({
      [Permissions.USE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MARKETPLACE][Permissions.USE],
      [Permissions.PUBLISH]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MARKETPLACE][
          Permissions.PUBLISH
        ],
    });

    expect(adminCall[1][PermissionTypes.MARKETPLACE]).toEqual({
      [Permissions.USE]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MARKETPLACE][Permissions.USE],
      [Permissions.PUBLISH]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MARKETPLACE][
          Permissions.PUBLISH
        ],
    });
  });

  it('backfills marketplace PUBLISH on a stored role that predates it, keeping USE', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true } },
    });
    const interfaceConfig = await loadDefaultInterface({
      config: undefined,
      configDefaults: { interface: { marketplace: { use: false } } } as TConfigDefaults,
    });

    await updateInterfacePermissions({
      appConfig: { interfaceConfig } as unknown as AppConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const callFor = (role: string) =>
      mockUpdateAccessPermissions.mock.calls.find((call) => call[0] === role)?.[1];
    expect(callFor(SystemRoles.USER)[PermissionTypes.MARKETPLACE]).toEqual({
      [Permissions.PUBLISH]: false,
    });
    expect(callFor(SystemRoles.ADMIN)[PermissionTypes.MARKETPLACE]).toEqual({
      [Permissions.PUBLISH]: true,
    });
  });

  it('should leave all existing permissions unchanged when nothing is configured', async () => {
    // Mock existing permissions with values that differ from defaults
    // SHARE/SHARE_PUBLIC included as they would be in a post-#11283 DB document
    const existingUserPermissions = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      [PermissionTypes.MEMORIES]: { [Permissions.USE]: false },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: true,
        [Permissions.VIEW_GROUPS]: false,
        [Permissions.VIEW_ROLES]: true,
      },
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: false },
    };

    mockGetRoleByName.mockResolvedValue({
      permissions: existingUserPermissions,
    });

    // No config provided
    const config = undefined;
    const configDefaults = {
      interface: {
        prompts: true,
        bookmarks: true,
        memories: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Should only update permissions that don't exist
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // Should only have permissions for things that don't exist in the role
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.PROMPTS);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.BOOKMARKS);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.MEMORIES);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.PEOPLE_PICKER);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.MARKETPLACE);

    // Should have other permissions that weren't in existingUserPermissions
    expect(userCall[1]).toHaveProperty(PermissionTypes.MULTI_CONVO);
    expect(userCall[1]).toHaveProperty(PermissionTypes.AGENTS);
  });

  it('should only update explicitly configured permissions and leave others unchanged', async () => {
    // Mock existing permissions (with SHARE/SHARE_PUBLIC as they would be post-#11283)
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
        [PermissionTypes.MEMORIES]: { [Permissions.USE]: false },
        [PermissionTypes.PEOPLE_PICKER]: {
          [Permissions.VIEW_USERS]: false,
          [Permissions.VIEW_GROUPS]: false,
          [Permissions.VIEW_ROLES]: false,
        },
        [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: false, [Permissions.PUBLISH]: false },
      },
    });

    // Only configure some permissions
    const config = {
      interface: {
        prompts: true, // Explicitly set to true
        bookmarks: true, // Explicitly set to true
        // memories not configured - should remain unchanged
        // peoplePicker not configured - should remain unchanged
        marketplace: {
          use: true, // Explicitly set to true
        },
      },
    };
    const configDefaults = {
      interface: {
        prompts: false,
        bookmarks: false,
        memories: true,
        peoplePicker: {
          users: true,
          groups: true,
          roles: true,
        },
        marketplace: {
          use: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // Explicitly configured permissions should be updated
    // CREATE/SHARE/SHARE_PUBLIC not included since prompts: true is boolean and PROMPTS already exists
    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
    });
    expect(userCall[1][PermissionTypes.BOOKMARKS]).toEqual({ [Permissions.USE]: true });
    expect(userCall[1][PermissionTypes.MARKETPLACE]).toEqual({ [Permissions.USE]: true });

    // Unconfigured permissions should not be present (left unchanged)
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.MEMORIES);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.PEOPLE_PICKER);

    // New permissions that didn't exist should still be added
    expect(userCall[1]).toHaveProperty(PermissionTypes.AGENTS);
    expect(userCall[1]).toHaveProperty(PermissionTypes.MULTI_CONVO);
  });

  it('should disable all memory permissions when memory.disabled is true', async () => {
    const config = {
      interface: {
        // Even if memories is not explicitly set to false in interface
        prompts: true,
        bookmarks: true,
      },
      memory: {
        disabled: true,
        // Other memory config doesn't matter when disabled
        agent: {
          id: 'test-agent-id',
        },
        personalize: true,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = {
      interface: {
        memories: true, // Default is true
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedMemoryPermissions = {
      [Permissions.USE]: false,
      [Permissions.CREATE]: false,
      [Permissions.READ]: false,
      [Permissions.UPDATE]: false,
      [Permissions.OPT_OUT]: false, // Even OPT_OUT should be false when memory is disabled
    };

    // Check USER role call
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual(expectedMemoryPermissions);

    // Check ADMIN role call
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );
    expect(adminCall[1][PermissionTypes.MEMORIES]).toEqual(expectedMemoryPermissions);
  });

  it('should enable memory permissions based on role defaults when memory is configured without disabled flag', async () => {
    const config = {
      interface: {
        memories: true,
      },
      memory: {
        // Memory is configured with an agent but not disabled
        agent: {
          provider: 'openai',
          model: 'gpt-4',
        },
        personalize: true,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = {
      interface: {
        memories: true,
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Check USER role call - should use role defaults for non-USE permissions
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.CREATE],
      [Permissions.READ]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.READ],
      [Permissions.UPDATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.UPDATE],
      [Permissions.OPT_OUT]: true, // Should be true when personalize is enabled
    });

    // Check ADMIN role call
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );
    expect(adminCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.CREATE],
      [Permissions.READ]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.READ],
      [Permissions.UPDATE]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.UPDATE],
      [Permissions.OPT_OUT]: true, // Should be true when personalize is enabled
    });
  });

  it('should re-enable memory permissions when memory.disabled changes from true to false', async () => {
    // Mock existing memory permissions that are disabled
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MEMORIES]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
          [Permissions.READ]: false,
          [Permissions.UPDATE]: false,
          [Permissions.OPT_OUT]: false,
        },
        // Other existing permissions
        [PermissionTypes.PROMPTS]: { [Permissions.USE]: true },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      },
    });

    const config = {
      interface: {
        // Not explicitly configuring memories in interface
        prompts: true,
        bookmarks: true,
      },
      memory: {
        disabled: false, // Memory is explicitly enabled (changed from true to false)
        agent: {
          id: 'test-agent-id',
        },
        personalize: true,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = {
      interface: {
        memories: true,
        prompts: true,
        bookmarks: true,
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Check USER role call
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    // Memory permissions should be re-enabled
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.CREATE],
      [Permissions.READ]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.READ],
      [Permissions.UPDATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.UPDATE],
      [Permissions.OPT_OUT]: true, // Should be true when personalize is enabled
    });

    // Check ADMIN role call
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );
    expect(adminCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.CREATE],
      [Permissions.READ]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.READ],
      [Permissions.UPDATE]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MEMORIES]?.[Permissions.UPDATE],
      [Permissions.OPT_OUT]: true, // Should be true when personalize is enabled
    });

    // Verify the existing role data was passed to updateAccessPermissions
    expect(userCall[2]).toMatchObject({
      permissions: expect.objectContaining({
        [PermissionTypes.MEMORIES]: expect.any(Object),
      }),
    });
  });

  it('should re-enable memory permissions when memory config exists without disabled field', async () => {
    // Mock existing memory permissions that are disabled
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MEMORIES]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
          [Permissions.READ]: false,
          [Permissions.UPDATE]: false,
          [Permissions.OPT_OUT]: false,
        },
      },
    });

    const config = {
      memory: {
        personalize: false,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Check USER role call - memory should be re-enabled
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.CREATE],
      [Permissions.READ]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.READ],
      [Permissions.UPDATE]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MEMORIES]?.[Permissions.UPDATE],
      [Permissions.OPT_OUT]: undefined, // Should be undefined when personalize is false
    });
  });

  it('should override existing memory permissions when memory.disabled is true', async () => {
    // Mock existing memory permissions that are enabled
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MEMORIES]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.READ]: true,
          [Permissions.UPDATE]: true,
          [Permissions.OPT_OUT]: true,
        },
        // Other existing permissions (with SHARE/SHARE_PUBLIC as they would be post-#11283)
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
      },
    });

    const config = {
      interface: {
        // Not explicitly configuring memories in interface
        prompts: true,
        bookmarks: true,
      },
      memory: {
        disabled: true, // Memory is explicitly disabled
        agent: {
          id: 'test-agent-id',
        },
        personalize: true,
      } as unknown as TCustomConfig['memory'],
    };
    const configDefaults = {
      interface: {
        memories: true, // Default would be true
        prompts: true,
        bookmarks: true,
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const expectedMemoryPermissions = {
      [Permissions.USE]: false,
      [Permissions.CREATE]: false,
      [Permissions.READ]: false,
      [Permissions.UPDATE]: false,
      [Permissions.OPT_OUT]: false,
    };

    // Check USER role call
    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    // Memory permissions should be updated even though they already exist
    expect(userCall[1][PermissionTypes.MEMORIES]).toEqual(expectedMemoryPermissions);
    // Prompts should be updated (explicitly configured) - CREATE/SHARE/SHARE_PUBLIC not included since prompts: true is boolean and PROMPTS already exists
    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
    });
    // Bookmarks should be updated (explicitly configured)
    expect(userCall[1][PermissionTypes.BOOKMARKS]).toEqual({ [Permissions.USE]: true });

    // Check ADMIN role call
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );
    // Memory permissions should be updated even though they already exist
    expect(adminCall[1][PermissionTypes.MEMORIES]).toEqual(expectedMemoryPermissions);
    // CREATE/SHARE/SHARE_PUBLIC not included since prompts: true is boolean and PROMPTS already exists
    expect(adminCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
    });
    expect(adminCall[1][PermissionTypes.BOOKMARKS]).toEqual({ [Permissions.USE]: true });

    // Verify the existing role data was passed to updateAccessPermissions
    expect(userCall[2]).toMatchObject({
      permissions: expect.objectContaining({
        [PermissionTypes.MEMORIES]: expect.any(Object),
      }),
    });
    expect(adminCall[2]).toMatchObject({
      permissions: expect.objectContaining({
        [PermissionTypes.MEMORIES]: expect.any(Object),
      }),
    });
  });

  it('should preserve existing SHARE/SHARE_PUBLIC values when using boolean config (regression test)', async () => {
    // This test ensures that when `agents: true` (boolean) is configured,
    // existing SHARE and SHARE_PUBLIC permissions are NOT reset to defaults.

    // Mock existing permissions where SHARE and SHARE_PUBLIC were enabled by user
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true, // User enabled this via admin panel
          [Permissions.SHARE_PUBLIC]: true, // User enabled this via admin panel
        },
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: true,
        },
      },
    });

    // Config uses boolean (not object), simulating `agents: true` in librechat.yaml
    const config = {
      interface: {
        agents: true, // Boolean config - should only update USE, not reset SHARE/SHARE_PUBLIC
        prompts: true, // Boolean config - should only update USE, not reset SHARE/SHARE_PUBLIC
      },
    };
    const configDefaults = {
      interface: {
        agents: true,
        prompts: true,
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // CRITICAL: When using boolean config and permissions already exist,
    // only USE should be updated. CREATE, SHARE, and SHARE_PUBLIC should NOT be in the update payload.
    // This means they will be preserved in the database (not reset to defaults).
    expect(userCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      // CREATE, SHARE, and SHARE_PUBLIC intentionally omitted - preserves existing DB values
    });
    expect(userCall[1][PermissionTypes.AGENTS]).not.toHaveProperty(Permissions.CREATE);
    expect(userCall[1][PermissionTypes.AGENTS]).not.toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.AGENTS]).not.toHaveProperty(Permissions.SHARE_PUBLIC);

    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      // CREATE, SHARE, and SHARE_PUBLIC intentionally omitted - preserves existing DB values
    });
    expect(userCall[1][PermissionTypes.PROMPTS]).not.toHaveProperty(Permissions.CREATE);
    expect(userCall[1][PermissionTypes.PROMPTS]).not.toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.PROMPTS]).not.toHaveProperty(Permissions.SHARE_PUBLIC);
  });

  it('should include SHARE/SHARE_PUBLIC when using object config (explicit configuration)', async () => {
    // When using object config like `agents: { share: true }`, SHARE/SHARE_PUBLIC SHOULD be updated
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {
      interface: {
        agents: {
          use: true,
          share: true, // Explicitly setting SHARE
          public: true, // Explicitly setting SHARE_PUBLIC
        },
      },
    };
    const configDefaults = {
      interface: {
        agents: {
          use: true,
          share: false,
          public: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // When object config is used with explicit share/public, they SHOULD be included
    expect(userCall[1][PermissionTypes.AGENTS]).toHaveProperty(Permissions.SHARE, true);
    expect(userCall[1][PermissionTypes.AGENTS]).toHaveProperty(Permissions.SHARE_PUBLIC, true);
  });

  it('should preserve SHARE/SHARE_PUBLIC when using object config without share/public keys', async () => {
    // When using object config like `agents: { use: true, create: false }` WITHOUT share/public,
    // existing SHARE and SHARE_PUBLIC should be preserved (not reset to defaults)
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true, // User enabled this via admin panel
          [Permissions.SHARE_PUBLIC]: true, // User enabled this via admin panel
        },
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: true,
        },
      },
    });

    const config = {
      interface: {
        agents: {
          use: true,
          create: false, // Only setting use and create, NOT share/public
        },
        prompts: {
          use: true,
          create: false, // Only setting use and create, NOT share/public
        },
      },
    };
    const configDefaults = {
      interface: {
        agents: {
          use: true,
          create: true,
          share: false,
          public: false,
        },
        prompts: {
          use: true,
          create: true,
          share: false,
          public: false,
        },
      },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // AGENTS: use and create should be updated, but SHARE/SHARE_PUBLIC should NOT be in payload
    expect(userCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: false,
    });
    expect(userCall[1][PermissionTypes.AGENTS]).not.toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.AGENTS]).not.toHaveProperty(Permissions.SHARE_PUBLIC);

    // PROMPTS: same behavior
    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: false,
    });
    expect(userCall[1][PermissionTypes.PROMPTS]).not.toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.PROMPTS]).not.toHaveProperty(Permissions.SHARE_PUBLIC);
  });

  it('should backfill SHARE/SHARE_PUBLIC when missing from an existing permission type (PR #11283 migration)', async () => {
    // Simulates an existing deployment that has PROMPTS/AGENTS permissions from before PR #11283
    // introduced SHARE/SHARE_PUBLIC. SHARED_GLOBAL existed previously; after the schema change
    // the DB document has neither SHARE nor SHARE_PUBLIC set.
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          // SHARE and SHARE_PUBLIC intentionally absent — legacy pre-#11283 document
        },
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          // SHARE and SHARE_PUBLIC intentionally absent — legacy pre-#11283 document
        },
        [PermissionTypes.MCP_SERVERS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          // SHARE_PUBLIC intentionally absent — added later
        },
      },
    });

    // Boolean configs — these should NOT override the backfilled values
    const config = {
      interface: {
        agents: true,
        prompts: true,
      },
    };
    const configDefaults = {
      interface: { agents: true, prompts: true },
    } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // AGENTS: SHARE and SHARE_PUBLIC should be backfilled with USER role defaults
    expect(userCall[1][PermissionTypes.AGENTS]).toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.AGENTS]).toHaveProperty(Permissions.SHARE_PUBLIC);
    // USER role default for SHARE is false
    expect(userCall[1][PermissionTypes.AGENTS][Permissions.SHARE]).toBe(false);
    expect(userCall[1][PermissionTypes.AGENTS][Permissions.SHARE_PUBLIC]).toBe(false);

    // PROMPTS: same backfill behaviour
    expect(userCall[1][PermissionTypes.PROMPTS]).toHaveProperty(Permissions.SHARE);
    expect(userCall[1][PermissionTypes.PROMPTS]).toHaveProperty(Permissions.SHARE_PUBLIC);
    expect(userCall[1][PermissionTypes.PROMPTS][Permissions.SHARE]).toBe(false);
    expect(userCall[1][PermissionTypes.PROMPTS][Permissions.SHARE_PUBLIC]).toBe(false);

    // MCP_SERVERS: SHARE already exists, only SHARE_PUBLIC should be backfilled
    expect(userCall[1][PermissionTypes.MCP_SERVERS]).toHaveProperty(Permissions.SHARE_PUBLIC);
    expect(userCall[1][PermissionTypes.MCP_SERVERS]).not.toHaveProperty(Permissions.SHARE);
  });

  it('sets SHARE_GROUPS from yaml shareGroups, or share without it, and leaves other roles alone', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: false },
        [PermissionTypes.SKILLS]: { [Permissions.SHARE]: true, [Permissions.SHARE_GROUPS]: true },
        [PermissionTypes.PROMPTS]: { [Permissions.SHARE]: true, [Permissions.SHARE_GROUPS]: true },
      },
    });
    const config = { interface: { prompts: { share: false }, skills: { shareGroups: false } } };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    expect(userCall[1][PermissionTypes.PROMPTS][Permissions.SHARE_GROUPS]).toBe(false);
    expect(userCall[1][PermissionTypes.SKILLS][Permissions.SHARE_GROUPS]).toBe(false);
    expect(userCall[1][PermissionTypes.AGENTS]?.[Permissions.SHARE_GROUPS]).toBeUndefined();
  });

  it('should backfill MCP_SERVERS.CONFIGURE_OBO for existing roles (post-OBO permission addition)', async () => {
    // Existing deployment: MCP_SERVERS row already present from before CONFIGURE_OBO existed.
    // initializeRoles only fills missing permission *types*, not sub-keys, so backfill is needed.
    mockGetRoleByName.mockImplementation(async (roleName: string) => {
      if (roleName === SystemRoles.USER) {
        return {
          permissions: {
            [PermissionTypes.MCP_SERVERS]: {
              [Permissions.USE]: true,
              [Permissions.CREATE]: false,
              [Permissions.SHARE]: false,
              [Permissions.SHARE_PUBLIC]: false,
              // CONFIGURE_OBO intentionally absent
            },
          },
        };
      }
      return {
        permissions: {
          [PermissionTypes.MCP_SERVERS]: {
            [Permissions.USE]: true,
            [Permissions.CREATE]: true,
            [Permissions.SHARE]: true,
            [Permissions.SHARE_PUBLIC]: true,
            // CONFIGURE_OBO intentionally absent
          },
        },
      };
    });

    const config = { interface: {} };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall?.[1]?.[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO]).toBe(false);
    expect(adminCall?.[1]?.[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO]).toBe(true);
  });

  it('should not overwrite an admin-set CONFIGURE_OBO value during backfill', async () => {
    // Operator explicitly set USER.CONFIGURE_OBO=true via the role permissions editor.
    mockGetRoleByName.mockImplementation(async (roleName: string) => {
      if (roleName === SystemRoles.USER) {
        return {
          permissions: {
            [PermissionTypes.MCP_SERVERS]: {
              [Permissions.USE]: true,
              [Permissions.CREATE]: false,
              [Permissions.SHARE]: false,
              [Permissions.SHARE_PUBLIC]: false,
              [Permissions.CONFIGURE_OBO]: true,
            },
          },
        };
      }
      return {
        permissions: {
          [PermissionTypes.MCP_SERVERS]: {
            [Permissions.USE]: true,
            [Permissions.CREATE]: true,
            [Permissions.SHARE]: true,
            [Permissions.SHARE_PUBLIC]: true,
            [Permissions.CONFIGURE_OBO]: true,
          },
        },
      };
    });

    const config = { interface: {} };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    // Either no update was queued, or the queued update does not flip CONFIGURE_OBO.
    if (userCall) {
      const queuedMcp = userCall[1]?.[PermissionTypes.MCP_SERVERS];
      if (queuedMcp && Permissions.CONFIGURE_OBO in queuedMcp) {
        expect(queuedMcp[Permissions.CONFIGURE_OBO]).toBe(true);
      }
    }
  });

  it('should apply explicit remoteAgents config to USER permissions (regression: loadDefaultInterface omission)', async () => {
    const config = {
      interface: {
        remoteAgents: { use: true, create: true, share: false, public: false },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall[1][PermissionTypes.REMOTE_AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_GROUPS]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });

    expect(adminCall[1][PermissionTypes.REMOTE_AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_GROUPS]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });
  });

  it('should enable all remoteAgents permissions when fully enabled in config', async () => {
    const config = {
      interface: {
        remoteAgents: { use: true, create: true, share: true, public: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.REMOTE_AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_GROUPS]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });
  });

  it('should use role defaults for remoteAgents when not configured (all false for USER)', async () => {
    const config = {
      interface: {
        bookmarks: true,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.REMOTE_AGENTS]).toEqual({
      [Permissions.USE]: false,
      [Permissions.CREATE]: false,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });
  });

  it('should populate all default agent permissions on fresh install with object use config (regression: #12306)', async () => {
    const config = {
      interface: {
        agents: { use: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });

    expect(adminCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });
  });

  it('should preserve admin-panel changes to USER agents.CREATE across restart (regression: #12306 restart)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {
      interface: {
        agents: { use: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: true,
    });
  });

  it('should preserve all admin-panel changes when agents is not in yaml config (regression: #12306 restart)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {};
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1]).not.toHaveProperty(PermissionTypes.AGENTS);
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.PROMPTS);
  });

  it('should not grant USER share for prompts when only use is configured (regression: #12306)', async () => {
    const config = {
      interface: {
        prompts: { use: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });

    expect(adminCall[1][PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });
  });

  it('should not grant USER create for mcpServers when only use is configured (regression: #12306)', async () => {
    const config = {
      interface: {
        mcpServers: { use: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall[1][PermissionTypes.MCP_SERVERS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: false,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
      [Permissions.CONFIGURE_OBO]: false,
    });

    expect(adminCall[1][PermissionTypes.MCP_SERVERS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
      [Permissions.CONFIGURE_OBO]: true,
    });
  });

  it('should preserve existing MCP_SERVERS permissions on restart when mcpServers not in yaml config (regression: #12306 restart)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MCP_SERVERS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {};
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.MCP_SERVERS]).toEqual({
      [Permissions.CREATE]: false,
      [Permissions.CONFIGURE_OBO]: false,
    });
  });

  it('should migrate existing MCP_SERVERS.CREATE=true to false for USER when no explicit config (regression: #12306 migration)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MCP_SERVERS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {};
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );
    const adminCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.ADMIN,
    );

    expect(userCall[1][PermissionTypes.MCP_SERVERS]).toEqual({
      [Permissions.CREATE]: false,
      [Permissions.CONFIGURE_OBO]: false,
    });
    expect(userCall[1]).not.toHaveProperty(PermissionTypes.AGENTS);

    // Admin's MCP_SERVERS doesn't migrate CREATE (already true) but does receive
    // the CONFIGURE_OBO backfill since the mocked role doc lacked that sub-key.
    expect(adminCall[1][PermissionTypes.MCP_SERVERS]).toEqual({
      [Permissions.CONFIGURE_OBO]: true,
    });
    expect(adminCall[1]).not.toHaveProperty(PermissionTypes.AGENTS);
  });

  it('should NOT migrate MCP_SERVERS.CREATE when yaml explicitly sets create: true (regression: #12306 migration)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.MCP_SERVERS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    });

    const config = {
      interface: {
        mcpServers: { use: true, create: true },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.MCP_SERVERS][Permissions.CREATE]).toBe(true);
  });

  describe('PROJECTS seeding', () => {
    const stored = {
      permissions: {
        [PermissionTypes.PROJECTS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
      },
    };
    const off = { [Permissions.SHARE]: false, [Permissions.SHARE_PUBLIC]: false };
    const on = { [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: true };
    const seed = async (
      projects?:
        | boolean
        | {
            use?: boolean;
            create?: boolean;
            share?: boolean;
            shareGroups?: boolean;
            public?: boolean;
            shareChats?: boolean;
          },
    ) => {
      const config = { interface: projects === undefined ? {} : { projects } };
      const configDefaults = { interface: {} } as TConfigDefaults;
      const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
      const appConfig = { config, interfaceConfig } as unknown as AppConfig;
      await updateInterfacePermissions({
        appConfig,
        getRoleByName: mockGetRoleByName,
        updateAccessPermissions: mockUpdateAccessPermissions,
        markRoleMigration: mockMarkRoleMigration,
      });
      return (role: SystemRoles) =>
        mockUpdateAccessPermissions.mock.calls.find((call) => call[0] === role)?.[1]?.[
          PermissionTypes.PROJECTS
        ];
    };

    it('turns projects off for both seeded roles with projects: false', async () => {
      mockGetRoleByName.mockResolvedValue(stored);
      const projects = await seed(false);
      expect(projects(SystemRoles.USER)).toEqual({ [Permissions.USE]: false, ...off });
      expect(projects(SystemRoles.ADMIN)).toEqual({ [Permissions.USE]: false, ...on });
    });

    it('fills in sharing for a role stored before it existed: off for USER, on for ADMIN', async () => {
      mockGetRoleByName.mockResolvedValue(stored);
      const projects = await seed();
      expect(projects(SystemRoles.USER)).toEqual(off);
      expect(projects(SystemRoles.ADMIN)).toEqual(on);
    });

    it('keeps the sharing an admin stored, and lets yaml set each scope', async () => {
      const permissions = {
        [PermissionTypes.PROJECTS]: {
          ...stored.permissions[PermissionTypes.PROJECTS],
          ...on,
          [Permissions.SHARE_GROUPS]: true,
        },
      };
      mockGetRoleByName.mockResolvedValue({ permissions });
      expect((await seed())(SystemRoles.USER)).toBeUndefined();

      mockUpdateAccessPermissions.mockClear();
      const projects = await seed({ share: true, shareGroups: false, public: false });
      expect(projects(SystemRoles.USER)).toMatchObject({
        [Permissions.SHARE]: true,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      });
    });

    it('refuses creation only with create: false', async () => {
      mockGetRoleByName.mockResolvedValue(stored);
      const projects = await seed({ use: true, create: false });
      expect(projects(SystemRoles.USER)).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: false,
        ...off,
      });
    });

    it('lets yaml say who may share chats, and leaves a stored choice alone without it', async () => {
      mockGetRoleByName.mockResolvedValue(stored);
      const set = (await seed({ shareChats: true }))(SystemRoles.USER);
      expect(set).toMatchObject({ [Permissions.SHARE_CHATS]: true });
      mockUpdateAccessPermissions.mockClear();
      const unset = (await seed({ share: true }))(SystemRoles.USER);
      expect(unset).not.toHaveProperty(Permissions.SHARE_CHATS);
    });

    it('seeds projects on for a role stored before the permission type existed', async () => {
      mockGetRoleByName.mockResolvedValue({ permissions: {} });
      const projects = await seed();
      expect(projects(SystemRoles.USER)).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        ...off,
        [Permissions.SHARE_CHATS]: false,
      });
    });

    it('keeps an admin-edited PROJECTS permission when yaml does not set projects', async () => {
      mockGetRoleByName.mockResolvedValue({
        permissions: {
          [PermissionTypes.PROJECTS]: {
            [Permissions.USE]: false,
            [Permissions.CREATE]: false,
            ...off,
          },
        },
      });
      const projects = await seed();
      expect(projects(SystemRoles.USER)).toBeUndefined();
    });
  });

  it('should disable all SHARED_LINKS permissions when sharedLinks: false (boolean)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.SHARED_LINKS]: {
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: true,
        },
        [PermissionTypes.SCHEDULES]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
        },
      },
    });

    const config = {
      interface: {
        sharedLinks: false,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.SHARED_LINKS]).toEqual({
      [Permissions.CREATE]: false,
      [Permissions.SHARE]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });
  });

  it('should enable all SHARED_LINKS permissions when sharedLinks: true (boolean)', async () => {
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.SHARED_LINKS]: {
          [Permissions.CREATE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.SCHEDULES]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
        },
      },
    });

    const config = {
      interface: {
        sharedLinks: true,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    const userCall = mockUpdateAccessPermissions.mock.calls.find(
      (call) => call[0] === SystemRoles.USER,
    );

    expect(userCall[1][PermissionTypes.SHARED_LINKS]).toEqual({
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });
  });

  it('turns agent event subscriptions on only where the operator does', async () => {
    mockGetRoleByName.mockResolvedValue(null);
    const seed = async (config: object) => {
      mockUpdateAccessPermissions.mockClear();
      const configDefaults = { interface: {} } as TConfigDefaults;
      const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
      await updateInterfacePermissions({
        appConfig: { config, interfaceConfig } as unknown as AppConfig,
        getRoleByName: mockGetRoleByName,
        updateAccessPermissions: mockUpdateAccessPermissions,
        markRoleMigration: mockMarkRoleMigration,
      });
      return Object.fromEntries(
        mockUpdateAccessPermissions.mock.calls.map((call) => [
          call[0],
          call[1][PermissionTypes.AGENT_EVENTS],
        ]),
      );
    };
    const off = { [Permissions.USE]: false, [Permissions.CREATE]: false };
    expect(await seed({ interface: {} })).toEqual({
      [SystemRoles.ADMIN]: off,
      [SystemRoles.USER]: off,
    });
    const on = { [Permissions.USE]: true, [Permissions.CREATE]: true };
    expect(await seed({ interface: { agentEvents: { use: true, create: true } } })).toEqual({
      [SystemRoles.ADMIN]: on,
      [SystemRoles.USER]: on,
    });
  });

  it('does not re-enable a DB-disabled schedules permission when only runtime limits are configured', async () => {
    // The role already has schedules USE disabled in the DB.
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.SCHEDULES]: { [Permissions.USE]: false, [Permissions.CREATE]: false },
      },
    });
    // Runtime-only limits — NOT a permission config; must not re-derive USE.
    const config = {
      interface: {
        schedules: { maxPerUser: 20, fireConcurrency: 2 },
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // Schedules must be preserved (omitted from every role update), not silently
    // re-enabled to USE:true from defaults just because limits were tuned.
    for (const call of mockUpdateAccessPermissions.mock.calls) {
      expect(call[1][PermissionTypes.SCHEDULES]).toBeUndefined();
    }
  });

  it('treats a boolean schedules kill switch as runtime-only (does not touch the permission)', async () => {
    // The role currently has schedules enabled.
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.SCHEDULES]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
      },
    });
    // `schedules: false` is the RUNTIME kill switch read by getLimits, NOT a permission
    // config: it must not write SCHEDULES into the role docs, so removing it later can
    // never leave USE stuck false (forbidden) until manual repair.
    const config = {
      interface: {
        schedules: false,
      },
    };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;

    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });

    // The kill switch is runtime-only: SCHEDULES is omitted from every role update,
    // leaving the existing USE:true untouched.
    for (const call of mockUpdateAccessPermissions.mock.calls) {
      expect(call[1][PermissionTypes.SCHEDULES]).toBeUndefined();
    }
  });
});

describe('updateInterfacePermissions - flags the file does not name', () => {
  /** Every flag of the type stored as the opposite of its default, so any reset shows. */
  const invert = (role: SystemRoles, type: PermissionTypes) =>
    Object.fromEntries(
      Object.entries(roleDefaults[role].permissions[type] ?? {}).map(([flag, value]) => [
        flag,
        !value,
      ]),
    );

  const sync = async (
    type: PermissionTypes,
    section: unknown,
    stored = (role: SystemRoles): Record<string, boolean> => invert(role, type),
  ) => {
    jest.clearAllMocks();
    mockGetRoleByName.mockImplementation(async (role: SystemRoles) => ({
      migrations: ['mcpServers.create'],
      permissions: { [type]: stored(role) },
    }));
    const config = { interface: { [PERMISSION_TYPE_INTERFACE_FIELDS[type]]: section } };
    const interfaceConfig = await loadDefaultInterface({
      config: config as Partial<TCustomConfig>,
      configDefaults: getConfigDefaults(),
    });
    await updateInterfacePermissions({
      appConfig: { config, interfaceConfig } as unknown as AppConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });
    return (role: SystemRoles) =>
      mockUpdateAccessPermissions.mock.calls.find((call) => call[0] === role)?.[1]?.[type];
  };

  it.each([
    [PermissionTypes.SKILLS, { githubImport: false }],
    [PermissionTypes.SKILLS, { githubImportTimeoutMs: 1000, githubImportConcurrency: 1 }],
    [PermissionTypes.SKILLS, { defaultActiveOnShare: true }],
    [PermissionTypes.MCP_SERVERS, { placeholder: 'Servers' }],
    [PermissionTypes.MCP_SERVERS, { trustCheckbox: { label: 'I trust it' }, contacts: true }],
    [PermissionTypes.MCP_SERVERS, { toolsRefreshInterval: 0, statusRefreshInterval: 0 }],
    [PermissionTypes.MARKETPLACE, { retryDelaysMs: [] }],
    [PermissionTypes.MARKETPLACE, { categories: { list: [] }, retryDelaysMs: [] }],
    [PermissionTypes.SHARED_LINKS, { snapshotFiles: false, qrCode: false }],
    [PermissionTypes.SCHEDULES, { maxPerUser: 5 }],
    [PermissionTypes.AGENTS, {}],
  ])('keeps every stored %s flag with only %j', async (type, section) => {
    const update = await sync(type, section);
    expect(update(SystemRoles.USER)).toBeUndefined();
    expect(update(SystemRoles.ADMIN)).toBeUndefined();
  });

  it.each([
    [PermissionTypes.SKILLS, { create: false, githubImport: false }, { CREATE: false }],
    [PermissionTypes.AGENTS, { create: true }, { CREATE: true }],
    [PermissionTypes.PROMPTS, { public: true }, { SHARE_PUBLIC: true }],
    [PermissionTypes.PROJECTS, { shareChats: true }, { SHARE_CHATS: true }],
    [PermissionTypes.REMOTE_AGENTS, { create: true }, { CREATE: true }],
    [PermissionTypes.MCP_SERVERS, { configureObo: true }, { CONFIGURE_OBO: true }],
    [PermissionTypes.MARKETPLACE, { publish: true }, { PUBLISH: true }],
    [PermissionTypes.PEOPLE_PICKER, { roles: false }, { VIEW_ROLES: false }],
    [PermissionTypes.AGENT_EVENTS, { create: true }, { CREATE: true }],
    [PermissionTypes.SCHEDULES, { create: false }, { CREATE: false }],
    [PermissionTypes.SHARED_LINKS, { create: false }, { CREATE: false }],
    [PermissionTypes.SKILLS, { use: false, githubImport: false }, { USE: false }],
    [PermissionTypes.SKILLS, false, { USE: false }],
  ])('writes only the %s flag set by %j', async (type, section, flags) => {
    const update = await sync(type, section);
    expect(update(SystemRoles.USER)).toEqual(flags);
    expect(update(SystemRoles.ADMIN)).toEqual(flags);
  });

  it('gives a flag the role does not store yet its default', async () => {
    const update = await sync(PermissionTypes.SKILLS, { githubImport: false }, () => ({
      [Permissions.CREATE]: false,
    }));
    for (const role of [SystemRoles.USER, SystemRoles.ADMIN]) {
      const { USE, SHARE, SHARE_PUBLIC } = roleDefaults[role].permissions[PermissionTypes.SKILLS];
      expect(update(role)).toEqual({ USE, SHARE, SHARE_PUBLIC });
    }
  });

  it('checks sharing against the stored people picker lookups the file leaves out', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const picker = { VIEW_USERS: true, VIEW_GROUPS: true, VIEW_ROLES: true };
    mockGetRoleByName.mockResolvedValue({
      permissions: {
        [PermissionTypes.PEOPLE_PICKER]: picker,
        [PermissionTypes.AGENTS]: { USE: true, CREATE: true, SHARE: true, SHARE_PUBLIC: false },
      },
    });
    const config = { interface: { peoplePicker: { users: true } } };
    const interfaceConfig = await loadDefaultInterface({
      config,
      configDefaults: getConfigDefaults(),
    });
    await updateInterfacePermissions({
      appConfig: { config, interfaceConfig } as unknown as AppConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });
    const warnings = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(warnings.filter((message) => message.includes('AGENTS'))).toEqual([]);
  });
});

describe('updateInterfacePermissions - web search recovery', () => {
  it('preserves a stored denial on omission and restores it only with an explicit grant', async () => {
    const roles = new Map(
      [SystemRoles.USER, SystemRoles.ADMIN].map((name) => [
        name,
        { name, permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true } } },
      ]),
    );
    const getRoleByName = jest.fn(async (name: string) => roles.get(name as SystemRoles) as IRole);
    const updateAccessPermissions = jest.fn<
      ReturnType<Parameters<typeof updateInterfacePermissions>[0]['updateAccessPermissions']>,
      Parameters<Parameters<typeof updateInterfacePermissions>[0]['updateAccessPermissions']>
    >(async (name, updates) => {
      const role = roles.get(name as SystemRoles);
      const grant = updates[PermissionTypes.WEB_SEARCH]?.[Permissions.USE];
      if (role && grant !== undefined) {
        role.permissions[PermissionTypes.WEB_SEARCH][Permissions.USE] = grant;
      }
    });
    const sync = async (webSearch?: boolean) => {
      updateAccessPermissions.mockClear();
      const config = { interface: webSearch === undefined ? {} : { webSearch } };
      const interfaceConfig = await loadDefaultInterface({
        config,
        configDefaults: { interface: {} } as TConfigDefaults,
      });
      await updateInterfacePermissions({
        appConfig: { config, interfaceConfig } as unknown as AppConfig,
        getRoleByName,
        updateAccessPermissions,
        markRoleMigration: mockMarkRoleMigration,
      });
    };
    const grants = () =>
      [...roles.values()].map(
        (role) => role.permissions[PermissionTypes.WEB_SEARCH][Permissions.USE],
      );
    const expectPreserved = () => {
      for (const [, updates] of updateAccessPermissions.mock.calls) {
        expect(updates).not.toHaveProperty(PermissionTypes.WEB_SEARCH);
      }
    };

    await sync(false);
    expect(grants()).toEqual([false, false]);
    await sync();
    expect(grants()).toEqual([false, false]);
    expectPreserved();
    await sync(true);
    expect(grants()).toEqual([true, true]);
    await sync();
    expect(grants()).toEqual([true, true]);
    expectPreserved();
    await sync(false);
    expect(grants()).toEqual([false, false]);
  });
});

describe('updateInterfacePermissions - native web search warning', () => {
  const nativeSpec = { name: 'gpt-native', label: 'GPT', preset: { web_search: true } };

  const run = async (
    webSearch: boolean | undefined,
    list: unknown[] = [nativeSpec],
    endpoints?: unknown,
  ) => {
    const config = { interface: webSearch === undefined ? {} : { webSearch } };
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = {
      config,
      interfaceConfig,
      endpoints,
      modelSpecs: { list },
    } as unknown as AppConfig;
    await updateInterfacePermissions({
      appConfig,
      getRoleByName: mockGetRoleByName,
      updateAccessPermissions: mockUpdateAccessPermissions,
      markRoleMigration: mockMarkRoleMigration,
    });
  };

  const nativeWarnings = () =>
    warnSpy.mock.calls.filter(([message]) =>
      String(message).includes('provider-native web search'),
    );

  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRoleByName.mockResolvedValue(null);
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('warns when interface.webSearch: false blocks model specs that request native search', async () => {
    await run(false);
    const warnings = nativeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain('`interface.webSearch: false` denies');
    expect(warnings[0][0]).toContain('gpt-native');
    expect(warnings[0][0]).toContain('endpoints.agents.capabilities');
  });

  it('warns when the key is unset but a stored role still denies WEB_SEARCH', async () => {
    mockGetRoleByName.mockImplementation(async (roleName: string) => ({
      name: roleName,
      permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false } },
    }));
    await run(undefined);
    const warnings = nativeWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain('stored role permission keeps denying');
    expect(warnings[0][0]).toContain(SystemRoles.USER);
  });

  it('does not warn when web search is allowed or no spec requests native search', async () => {
    await run(true);
    await run(undefined);
    await run(false, [{ name: 'plain', label: 'Plain', preset: {} }]);
    mockGetRoleByName.mockImplementation(async (roleName: string) => ({
      name: roleName,
      permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false } },
    }));
    await run(true);
    expect(nativeWarnings()).toHaveLength(0);
  });

  describe('effective endpoint settings', () => {
    const customSpec = (preset: Record<string, unknown> = {}) => ({
      name: 'router-spec',
      label: 'Router',
      preset: { endpoint: 'Router', model: 'router-model', ...preset },
    });
    const custom = (params: Record<string, unknown>) => ({
      custom: [{ name: 'Router', apiKey: 'key', baseURL: 'https://router.test', ...params }],
    });
    const searchDefault = (value: unknown) => ({
      customParams: { paramDefinitions: [{ key: 'web_search', default: value }] },
    });

    it.each([
      ['addParams turns it on', custom({ addParams: { web_search: true } })],
      ['a customParams default turns it on', custom(searchDefault(true))],
    ])('warns when %s for a spec that leaves it unset', async (_label, endpoints) => {
      await run(false, [customSpec()], endpoints);
      const warnings = nativeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toContain('router-spec');
    });

    it.each([
      [
        'addParams turns it off',
        customSpec({ web_search: true }),
        custom({ addParams: { web_search: false } }),
      ],
      [
        'dropParams removes it',
        customSpec({ web_search: true }),
        custom({ dropParams: ['web_search'] }),
      ],
      [
        'the preset overrides a default',
        customSpec({ web_search: false }),
        custom(searchDefault(true)),
      ],
      ['a default is not a boolean', customSpec(), custom(searchDefault('true'))],
      ['the endpoint has no search setting', customSpec(), custom({})],
    ])('does not warn when %s', async (_label, spec, endpoints) => {
      await run(false, [spec], endpoints);
      expect(nativeWarnings()).toHaveLength(0);
    });

    it('applies the Azure group serving the spec model', async () => {
      const azureOpenAI = {
        modelGroupMap: { 'gpt-search': { group: 'search' }, 'gpt-plain': { group: 'plain' } },
        groupMap: {
          search: { addParams: { web_search: true } },
          plain: { dropParams: ['web_search'] },
        },
      };
      const azureSpec = (name: string, model: string, preset: Record<string, unknown> = {}) => ({
        name,
        label: name,
        preset: { endpoint: 'azureOpenAI', model, ...preset },
      });

      await run(
        false,
        [
          azureSpec('azure-search', 'gpt-search'),
          azureSpec('azure-plain', 'gpt-plain', { web_search: true }),
        ],
        { azureOpenAI },
      );

      const warnings = nativeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toContain('azure-search');
      expect(warnings[0][0]).not.toContain('azure-plain');
    });
  });
});

describe('updateInterfacePermissions - role.synced audit', () => {
  type StoredPermissions = Record<string, Record<string, boolean>>;

  /** Role store whose writes mirror `updateAccessPermissions`' merge. */
  function createRoleStore(initial: Record<string, StoredPermissions>) {
    const roles = new Map(
      Object.entries(initial).map(([name, permissions]) => [name, { name, permissions }]),
    );
    const getRoleByName = jest.fn(async (name: string) => {
      const role = roles.get(name);
      return role ? (structuredClone(role) as unknown as IRole) : null;
    });
    const updateAccessPermissions = jest.fn(
      async (name: string, update: Record<string, Record<string, boolean | undefined>>) => {
        const role = roles.get(name);
        if (!role) {
          return;
        }
        for (const [permType, fields] of Object.entries(update)) {
          const next = { ...(role.permissions[permType] ?? {}) };
          for (const [field, value] of Object.entries(fields)) {
            if (value !== undefined) {
              next[field] = value;
            }
          }
          role.permissions[permType] = next;
        }
      },
    );
    /** The uncached read of the stored role, as `getPartitionRole` reads it. */
    const getPartitionRole = jest.fn(async (name: string) => {
      const role = roles.get(name);
      return role ? (structuredClone(role) as unknown as IRole) : null;
    });
    return { getRoleByName, getPartitionRole, updateAccessPermissions };
  }

  async function run(
    config: Partial<TCustomConfig>,
    store: ReturnType<typeof createRoleStore>,
    recordAuditEntry: jest.Mock,
  ) {
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    const appConfig = { config, interfaceConfig } as unknown as AppConfig;
    await updateInterfacePermissions({
      appConfig,
      getRoleByName: store.getRoleByName,
      updateAccessPermissions: store.updateAccessPermissions,
      markRoleMigration: jest.fn().mockResolvedValue(true),
      recordAuditEntry,
      getPartitionRole: store.getPartitionRole,
    });
  }

  /** Every permission type a role needs so the sync only touches explicit config. */
  function fullPermissions(role: SystemRoles): StoredPermissions {
    return structuredClone(roleDefaults[role].permissions) as unknown as StoredPermissions;
  }

  it('records role.synced with the persisted changes as a system actor', async () => {
    const user = fullPermissions(SystemRoles.USER);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: true };
    const store = createRoleStore({
      [SystemRoles.USER]: user,
      [SystemRoles.ADMIN]: fullPermissions(SystemRoles.ADMIN),
    });
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await run({ interface: { bookmarks: false } }, store, recordAuditEntry);

    const userEntry = recordAuditEntry.mock.calls.find(
      ([input]) => input.target.id === SystemRoles.USER,
    )?.[0];
    expect(userEntry).toEqual(
      expect.objectContaining({
        action: 'role.synced',
        actor: { type: 'system', name: 'librechat.yaml interface sync' },
        target: { type: 'role', id: SystemRoles.USER, name: SystemRoles.USER },
        metadata: expect.objectContaining({
          changes: expect.stringContaining('BOOKMARKS.USE=false'),
        }),
      }),
    );
  });

  it('records nothing when the stored permissions already match the config', async () => {
    const user = fullPermissions(SystemRoles.USER);
    const admin = fullPermissions(SystemRoles.ADMIN);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: false };
    admin[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: false };
    const store = createRoleStore({ [SystemRoles.USER]: user, [SystemRoles.ADMIN]: admin });
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await run({ interface: { bookmarks: false } }, store, recordAuditEntry);

    expect(store.updateAccessPermissions).toHaveBeenCalled();
    expect(recordAuditEntry).not.toHaveBeenCalled();
  });

  it('records a change the updater persisted even when the requested values already matched', async () => {
    const user = fullPermissions(SystemRoles.USER);
    const admin = fullPermissions(SystemRoles.ADMIN);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: false };
    admin[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: false };
    const store = createRoleStore({ [SystemRoles.USER]: user, [SystemRoles.ADMIN]: admin });
    const write = store.updateAccessPermissions.getMockImplementation()!;
    /** A legacy-document migration changes a flag the config never requested. */
    store.updateAccessPermissions.mockImplementation(async (name, update) => {
      await write(name, update);
      if (name === SystemRoles.USER) {
        await write(name, { [PermissionTypes.PROMPTS]: { [Permissions.USE]: false } });
      }
    });
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await run({ interface: { bookmarks: false } }, store, recordAuditEntry);

    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'role.synced',
        target: { type: 'role', id: SystemRoles.USER, name: SystemRoles.USER },
      }),
    );
  });

  it('records nothing when the write did not persist', async () => {
    const user = fullPermissions(SystemRoles.USER);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: true };
    const store = createRoleStore({
      [SystemRoles.USER]: user,
      [SystemRoles.ADMIN]: fullPermissions(SystemRoles.ADMIN),
    });
    store.updateAccessPermissions.mockResolvedValue(undefined);
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await run({ interface: { bookmarks: false } }, store, recordAuditEntry);

    expect(recordAuditEntry).not.toHaveBeenCalled();
  });

  it('records the committed change when the role cache still holds the pre-write role', async () => {
    const user = fullPermissions(SystemRoles.USER);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: true };
    const store = createRoleStore({
      [SystemRoles.USER]: user,
      [SystemRoles.ADMIN]: fullPermissions(SystemRoles.ADMIN),
    });
    /** The update committed, but its cache write failed, so cached reads stay pre-write. */
    const stale = new Map<string, IRole | null>();
    const read = store.getRoleByName.getMockImplementation()!;
    store.getRoleByName.mockImplementation(async (name: string) => {
      if (!stale.has(name)) {
        stale.set(name, await read(name));
      }
      return structuredClone(stale.get(name) ?? null);
    });
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await run({ interface: { bookmarks: false } }, store, recordAuditEntry);

    expect(store.getPartitionRole).toHaveBeenCalledWith(SystemRoles.USER);
    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'role.synced',
        target: { type: 'role', id: SystemRoles.USER, name: SystemRoles.USER },
        metadata: expect.objectContaining({
          changes: expect.stringContaining('BOOKMARKS.USE=false'),
        }),
      }),
    );
  });

  it('does not fail startup when the verification read fails', async () => {
    const user = fullPermissions(SystemRoles.USER);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: true };
    const store = createRoleStore({
      [SystemRoles.USER]: user,
      [SystemRoles.ADMIN]: fullPermissions(SystemRoles.ADMIN),
    });
    store.getPartitionRole.mockRejectedValueOnce(new Error('mongo unavailable'));
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await expect(
      run({ interface: { bookmarks: false } }, store, recordAuditEntry),
    ).resolves.toBeUndefined();
    expect(store.updateAccessPermissions).toHaveBeenCalledTimes(2);
    expect(recordAuditEntry).not.toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ id: SystemRoles.USER }) }),
    );
  });

  it('does not fail startup when the audit write fails', async () => {
    const user = fullPermissions(SystemRoles.USER);
    user[PermissionTypes.BOOKMARKS] = { [Permissions.USE]: true };
    const store = createRoleStore({
      [SystemRoles.USER]: user,
      [SystemRoles.ADMIN]: fullPermissions(SystemRoles.ADMIN),
    });
    const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));

    await expect(
      run({ interface: { bookmarks: false } }, store, recordAuditEntry),
    ).resolves.toBeUndefined();
    expect(recordAuditEntry).toHaveBeenCalled();
  });
});

describe('createInterfacePermissionSync', () => {
  const config = {
    interface: { agentEvents: { use: true, create: true }, prompts: { use: false } },
  } as TCustomConfig;

  async function appConfigFor(): Promise<AppConfig> {
    const configDefaults = { interface: {} } as TConfigDefaults;
    const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
    return { config, interfaceConfig } as unknown as AppConfig;
  }

  const role = (name: string) =>
    ({
      _id: `${name}-id`,
      name,
      permissions: roleDefaults[name as SystemRoles].permissions,
    }) as unknown as IRole;

  it('writes each configured type by its own flags, on the role it read, without unset values', async () => {
    const setRolePermissions = jest.fn(async (name: string) => role(name));
    const appConfig = await appConfigFor();

    await createInterfacePermissionSync({
      getAppConfig: async () => appConfig,
      getRoleByName: async (name) => role(name),
      setRolePermissions,
    })();

    expect(setRolePermissions).toHaveBeenCalledWith(
      SystemRoles.USER,
      PermissionTypes.AGENT_EVENTS,
      { [Permissions.USE]: true, [Permissions.CREATE]: true },
      { id: 'USER-id' },
    );
    expect(setRolePermissions).toHaveBeenCalledWith(
      SystemRoles.ADMIN,
      PermissionTypes.PROMPTS,
      { [Permissions.USE]: false },
      { id: 'ADMIN-id' },
    );
    for (const [, , flags] of setRolePermissions.mock.calls as unknown as [
      string,
      string,
      Record<string, unknown>,
    ][]) {
      expect(Object.values(flags)).not.toContain(undefined);
    }
  });

  it('rejects when a write finds no role, and when a write fails', async () => {
    const appConfig = await appConfigFor();
    const sync = (setRolePermissions: jest.Mock) =>
      createInterfacePermissionSync({
        getAppConfig: async () => appConfig,
        getRoleByName: async (name) => role(name),
        setRolePermissions,
      })();

    await expect(sync(jest.fn().mockResolvedValue(null))).rejects.toThrow(
      "Role 'USER' was not found",
    );
    await expect(sync(jest.fn().mockRejectedValue(new Error('write refused')))).rejects.toThrow(
      'write refused',
    );
  });

  it('reports a failed write only after every other write of the role settled', async () => {
    const appConfig = await appConfigFor();
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const setRolePermissions = jest.fn(async (name: string, type: string) => {
      if (type === PermissionTypes.PROMPTS) {
        throw new Error('write refused');
      }
      await pending;
      return role(name);
    });
    let settled = false;

    const sync = createInterfacePermissionSync({
      getAppConfig: async () => appConfig,
      getRoleByName: async (name) => role(name),
      setRolePermissions,
    })().finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(settled).toBe(false);
    release();
    await expect(sync).rejects.toThrow('write refused');
  });
});
