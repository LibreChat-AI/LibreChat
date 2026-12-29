import {
  Permissions,
  PermissionTypes,
  permissionsSchema,
  hasProjectsPermission,
} from './permissions';
import { SystemRoles, roleDefaults } from './roles';

const RESOURCE_MANAGEMENT_FIELDS: Permissions[] = [
  Permissions.CREATE,
  Permissions.SHARE,
  Permissions.SHARE_PUBLIC,
];

/**
 * Permission types where CREATE/SHARE/SHARE_PUBLIC must default to false for USER.
 * MEMORIES is excluded: its CREATE/READ/UPDATE apply to the user's own private data.
 * AGENTS/PROMPTS/PROJECTS are excluded: CREATE=true is intentional (users own them).
 * Add new types here if they gate shared/multi-user resources.
 */
const RESOURCE_PERMISSION_TYPES: PermissionTypes[] = [
  PermissionTypes.PLUGINS,
  PermissionTypes.MCP_SERVERS,
  PermissionTypes.REMOTE_AGENTS,
  PermissionTypes.AGENT_EVENTS,
];

describe('roleDefaults', () => {
  describe('USER role', () => {
    const userPerms = roleDefaults[SystemRoles.USER].permissions;

    it('should have explicit values for every field in every multi-field permission type', () => {
      const schemaShape = permissionsSchema.shape;

      for (const [permType, subSchema] of Object.entries(schemaShape)) {
        const fieldNames = Object.keys(subSchema.shape);
        if (fieldNames.length <= 1) {
          continue;
        }

        const userValues = userPerms[permType as PermissionTypes] as Record<string, boolean>;

        for (const field of fieldNames) {
          expect({
            permType,
            field,
            value: userValues[field],
          }).toEqual(
            expect.objectContaining({
              permType,
              field,
              value: expect.any(Boolean),
            }),
          );
        }
      }
    });

    it('should never grant CREATE, SHARE, or SHARE_PUBLIC by default for resource-management types', () => {
      for (const permType of RESOURCE_PERMISSION_TYPES) {
        const permissions = userPerms[permType] as Record<string, boolean>;
        for (const field of RESOURCE_MANAGEMENT_FIELDS) {
          if (permissions[field] === undefined) {
            continue;
          }
          expect({
            permType,
            field,
            value: permissions[field],
          }).toEqual(
            expect.objectContaining({
              permType,
              field,
              value: false,
            }),
          );
        }
      }
    });

    it('should cover every permission type that has CREATE, SHARE, or SHARE_PUBLIC fields', () => {
      const schemaShape = permissionsSchema.shape;
      const restrictedSet = new Set<string>(RESOURCE_PERMISSION_TYPES);

      for (const [permType, subSchema] of Object.entries(schemaShape)) {
        const fieldNames = Object.keys(subSchema.shape);
        const hasResourceFields = fieldNames.some((f) =>
          RESOURCE_MANAGEMENT_FIELDS.includes(f as Permissions),
        );
        if (!hasResourceFields) {
          continue;
        }

        const isTracked =
          restrictedSet.has(permType) ||
          permType === PermissionTypes.MEMORIES ||
          permType === PermissionTypes.PROMPTS ||
          permType === PermissionTypes.AGENTS ||
          permType === PermissionTypes.SKILLS ||
          permType === PermissionTypes.ARTIFACTS ||
          permType === PermissionTypes.SHARED_LINKS ||
          permType === PermissionTypes.SCHEDULES ||
          permType === PermissionTypes.PROJECTS;

        expect({
          permType,
          tracked: isTracked,
        }).toEqual(
          expect.objectContaining({
            permType,
            tracked: true,
          }),
        );
      }
    });
  });

  describe('ADMIN role', () => {
    const adminPerms = roleDefaults[SystemRoles.ADMIN].permissions;

    it('should have explicit values for every field in every permission type', () => {
      const schemaShape = permissionsSchema.shape;

      for (const [permType, subSchema] of Object.entries(schemaShape)) {
        const fieldNames = Object.keys(subSchema.shape);
        const adminValues = adminPerms[permType as PermissionTypes] as Record<string, boolean>;

        for (const field of fieldNames) {
          expect({
            permType,
            field,
            value: adminValues[field],
          }).toEqual(
            expect.objectContaining({
              permType,
              field,
              value: expect.any(Boolean),
            }),
          );
        }
      }
    });
  });

  describe('SKILLS permission defaults', () => {
    it('grants ADMIN all four skill permissions by default', () => {
      const adminSkills = roleDefaults[SystemRoles.ADMIN].permissions[
        PermissionTypes.SKILLS
      ] as Record<string, boolean>;
      expect(adminSkills).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_GROUPS]: true,
        [Permissions.SHARE_PUBLIC]: true,
      });
    });

    it('grants USER USE+CREATE but no sharing by default', () => {
      const userSkills = roleDefaults[SystemRoles.USER].permissions[
        PermissionTypes.SKILLS
      ] as Record<string, boolean>;
      expect(userSkills).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      });
    });
  });

  describe('ARTIFACTS permission defaults', () => {
    it('grants ADMIN all artifact library permissions by default', () => {
      const admin = roleDefaults[SystemRoles.ADMIN].permissions[
        PermissionTypes.ARTIFACTS
      ] as Record<string, boolean>;
      expect(admin).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_GROUPS]: true,
        [Permissions.SHARE_PUBLIC]: true,
      });
    });

    it('grants USER USE+CREATE but no sharing by default', () => {
      const user = roleDefaults[SystemRoles.USER].permissions[PermissionTypes.ARTIFACTS] as Record<
        string,
        boolean
      >;
      expect(user).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_GROUPS]: false,
        [Permissions.SHARE_PUBLIC]: false,
      });
    });
  });

  describe('MCP_SERVERS.CONFIGURE_OBO defaults', () => {
    it('grants ADMIN CONFIGURE_OBO by default', () => {
      const adminMcp = roleDefaults[SystemRoles.ADMIN].permissions[
        PermissionTypes.MCP_SERVERS
      ] as Record<string, boolean>;
      expect(adminMcp[Permissions.CONFIGURE_OBO]).toBe(true);
    });

    it('does not grant CONFIGURE_OBO to USER by default — gates the OBO config layer', () => {
      const userMcp = roleDefaults[SystemRoles.USER].permissions[
        PermissionTypes.MCP_SERVERS
      ] as Record<string, boolean>;
      expect(userMcp[Permissions.CONFIGURE_OBO]).toBe(false);
    });
  });
});

describe('hasProjectsPermission', () => {
  const stored = (PROJECTS?: Record<string, boolean>) => ({ BOOKMARKS: { USE: true }, PROJECTS });

  it('holds the defaults for a role stored before PROJECTS existed', () => {
    expect(hasProjectsPermission(stored(), Permissions.USE)).toBe(true);
    expect(hasProjectsPermission(stored(), Permissions.CREATE)).toBe(true);
    expect(hasProjectsPermission(undefined, Permissions.CREATE)).toBe(true);
  });

  it('fills a missing field with its default', () => {
    expect(hasProjectsPermission(stored({ USE: true }), Permissions.CREATE)).toBe(true);
  });

  it('honors a stored refusal', () => {
    expect(hasProjectsPermission(stored({ USE: false }), Permissions.USE)).toBe(false);
    expect(hasProjectsPermission(stored({ USE: true, CREATE: false }), Permissions.CREATE)).toBe(
      false,
    );
  });

  it('gives sharing chats only to a role that has it', () => {
    const may = (PROJECTS?: Record<string, boolean>) =>
      hasProjectsPermission(stored(PROJECTS), Permissions.SHARE_CHATS);
    expect([may(), may({ USE: true }), may({ USE: true, SHARE_CHATS: false })]).toEqual([
      false,
      false,
      false,
    ]);
    expect(may({ USE: true, SHARE_CHATS: true })).toBe(true);
    expect(may({ USE: false, SHARE_CHATS: true })).toBe(false);
  });

  it('refuses CREATE without USE', () => {
    expect(hasProjectsPermission(stored({ USE: false, CREATE: true }), Permissions.CREATE)).toBe(
      false,
    );
  });

  it.each([
    [SystemRoles.USER, false],
    [SystemRoles.ADMIN, true],
  ] as const)('seeds %s with projects on and sharing %s', (role, sharing) => {
    expect(roleDefaults[role].permissions[PermissionTypes.PROJECTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
      [Permissions.SHARE]: sharing,
      [Permissions.SHARE_GROUPS]: sharing,
      [Permissions.SHARE_PUBLIC]: sharing,
      [Permissions.SHARE_CHATS]: sharing,
    });
  });
});
