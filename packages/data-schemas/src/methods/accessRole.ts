import { AccessRoleIds, ResourceType } from 'librechat-data-provider';
import type { Model, Types, ClientSession, DeleteResult } from 'mongoose';
import type { IAccessRole } from '~/types';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createSeedIndexGate, isDuplicateKeyError } from '~/utils/seed';
import { RoleBits } from '~/common';

const DEFAULT_ACCESS_ROLES = [
  {
    accessRoleId: AccessRoleIds.AGENT_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.AGENT,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.AGENT_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.AGENT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.AGENT_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.AGENT,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.CODE_ENVIRONMENT_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.CODE_ENVIRONMENT,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.CODE_ENVIRONMENT_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.CODE_ENVIRONMENT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.CODE_ENVIRONMENT_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.CODE_ENVIRONMENT,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.SLACK_BOT_MANAGER,
    name: 'com_ui_slack_bot_role_manager',
    description: 'com_ui_slack_bot_role_manager_desc',
    resourceType: ResourceType.SLACK_BOT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.EVENT_CONNECTION_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.EVENT_CONNECTION,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.EVENT_CONNECTION_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.EVENT_CONNECTION,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.EVENT_CONNECTION_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.EVENT_CONNECTION,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.PLUGIN_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.PLUGIN,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.PLUGIN_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.PLUGIN,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.PLUGIN_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.PLUGIN,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.LISTING_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.LISTING,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.LISTING_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.LISTING,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.LISTING_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.LISTING,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.PROMPTGROUP,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.PROMPTGROUP_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.PROMPTGROUP,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.PROMPTGROUP_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.PROMPTGROUP,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
    name: 'com_ui_mcp_server_role_viewer',
    description: 'com_ui_mcp_server_role_viewer_desc',
    resourceType: ResourceType.MCPSERVER,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
    name: 'com_ui_mcp_server_role_editor',
    description: 'com_ui_mcp_server_role_editor_desc',
    resourceType: ResourceType.MCPSERVER,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
    name: 'com_ui_mcp_server_role_owner',
    description: 'com_ui_mcp_server_role_owner_desc',
    resourceType: ResourceType.MCPSERVER,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.REMOTE_AGENT_VIEWER,
    name: 'com_ui_remote_agent_role_viewer',
    description: 'com_ui_remote_agent_role_viewer_desc',
    resourceType: ResourceType.REMOTE_AGENT,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.REMOTE_AGENT_EDITOR,
    name: 'com_ui_remote_agent_role_editor',
    description: 'com_ui_remote_agent_role_editor_desc',
    resourceType: ResourceType.REMOTE_AGENT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.REMOTE_AGENT_OWNER,
    name: 'com_ui_remote_agent_role_owner',
    description: 'com_ui_remote_agent_role_owner_desc',
    resourceType: ResourceType.REMOTE_AGENT,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.SKILL_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.SKILL,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.SKILL_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.SKILL,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.SKILL_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.SKILL,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.ARTIFACT_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.ARTIFACT,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.ARTIFACT_COMMENTER,
    name: 'com_ui_role_commenter',
    description: 'com_ui_artifact_role_commenter_desc',
    resourceType: ResourceType.ARTIFACT,
    permBits: RoleBits.COMMENTER,
  },
  {
    accessRoleId: AccessRoleIds.ARTIFACT_CONTRIBUTOR,
    name: 'com_ui_artifact_role_contributor',
    description: 'com_ui_artifact_role_contributor_desc',
    resourceType: ResourceType.ARTIFACT,
    permBits: RoleBits.CONTRIBUTOR,
  },
  {
    accessRoleId: AccessRoleIds.ARTIFACT_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.ARTIFACT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.ARTIFACT_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.ARTIFACT,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.PROJECT_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.PROJECT,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.PROJECT_EDITOR,
    name: 'com_ui_role_editor',
    description: 'com_ui_role_editor_desc',
    resourceType: ResourceType.PROJECT,
    permBits: RoleBits.EDITOR,
  },
  {
    accessRoleId: AccessRoleIds.PROJECT_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.PROJECT,
    permBits: RoleBits.OWNER,
  },
  {
    accessRoleId: AccessRoleIds.SHARED_LINK_VIEWER,
    name: 'com_ui_role_viewer',
    description: 'com_ui_role_viewer_desc',
    resourceType: ResourceType.SHARED_LINK,
    permBits: RoleBits.VIEWER,
  },
  {
    accessRoleId: AccessRoleIds.SHARED_LINK_OWNER,
    name: 'com_ui_role_owner',
    description: 'com_ui_role_owner_desc',
    resourceType: ResourceType.SHARED_LINK,
    permBits: RoleBits.OWNER,
  },
] as const;

const DEFAULT_ACCESS_ROLE_IDS = DEFAULT_ACCESS_ROLES.map((role) => role.accessRoleId);

export function createAccessRoleMethods(mongoose: typeof import('mongoose')): {
  createRole: (roleData: Partial<IAccessRole>) => Promise<IAccessRole>;
  updateRole: (
    accessRoleId: string | Types.ObjectId,
    updateData: Partial<IAccessRole>,
  ) => Promise<IAccessRole | null>;
  deleteRole: (accessRoleId: string | Types.ObjectId) => Promise<DeleteResult>;
  seedDefaultRoles: () => Promise<Record<string, IAccessRole>>;
  findRoleByIdentifier: (
    accessRoleId: string | Types.ObjectId,
    session?: ClientSession,
  ) => Promise<IAccessRole | null>;
  findRolesByResourceType: (
    resourceType: string,
    session?: ClientSession,
  ) => Promise<IAccessRole[]>;
} {
  const { ensureSeedIndexes: ensureAccessRoleSeedIndexes, ensureIndexes: ensureAccessRoleIndexes } =
    createSeedIndexGate({
      model: () => mongoose.models.AccessRole,
      uniqueKeys: { accessRoleId: 1, tenantId: 1 },
      duplicateKey: (doc) => [doc.accessRoleId ?? null, doc.tenantId ?? null],
      describeGroup: (doc) => `access role "${String(doc.accessRoleId ?? '')}"`,
      remediationHint:
        'Resolve duplicate accessroles manually after checking aclentries.roleId references so the unique index can be built.',
      hasExistingDefaults: async () => {
        const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
        const partition = tenantPartitionFilter('seedDefaultRoles');
        const found = await AccessRole.find(
          { accessRoleId: { $in: DEFAULT_ACCESS_ROLE_IDS }, ...partition },
          { accessRoleId: 1 },
        )
          .read('primary')
          .lean<{ accessRoleId: string }[]>();
        const ids = new Set(found.map((doc) => doc.accessRoleId));
        return DEFAULT_ACCESS_ROLE_IDS.every((id) => ids.has(id));
      },
    });

  /** True inside a tenant's own context; false with no context or a system one. */
  function inTenantScope(): boolean {
    const tenantId = getTenantId();
    return tenantId != null && tenantId !== SYSTEM_TENANT_ID;
  }

  /**
   * Every access role visible inside the active tenant: the global defaults with the
   * tenant's own copies substituted by `accessRoleId`.
   *
   * The default roles are seeded once, globally, with no `tenantId`. A request
   * running inside a tenant context has its queries scoped to `{ tenantId: T }` by
   * the isolation plugin, so those seeded roles never match and every caller that
   * resolves a role by identifier — the owner grant on resource creation above all
   * — fails with `Role <id> not found`.
   *
   * Unfiltered by design: the merge happens first and every selection is applied to
   * its result. Substitution by identifier is only total that way — a tenant copy
   * that changes a field the caller selects on, `resourceType` above all, still has
   * to displace the global row it overrides, and a query that narrowed both sides
   * first would miss the copy and leave that row visible under its old type. The
   * read is bounded to one tenant's roles plus the global defaults, so this is a
   * few dozen small documents rather than a collection scan.
   *
   * The unique index on `(accessRoleId, tenantId)` makes the substitution unambiguous.
   */
  async function visibleTenantRoles(session?: ClientSession): Promise<IAccessRole[]> {
    const tenantId = getTenantId();
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;

    /** Capture the tenant before entering system context, and execute the bounded
     * query inside it. MongoDB's null match includes absent tenantId fields. */
    const roles = await runAsSystem(async () =>
      AccessRole.find({ tenantId: { $in: [tenantId ?? null, null] } })
        .session(session ?? null)
        .read('primary')
        .lean<IAccessRole[]>()
        .exec(),
    );

    const rolesById = new Map<string, IAccessRole>();
    for (const role of roles) {
      const id = String(role.accessRoleId);
      if (role.tenantId === tenantId || !rolesById.has(id)) {
        rolesById.set(id, role);
      }
    }
    return [...rolesById.values()];
  }

  /**
   * Find an access role by its unique identifier
   * @param accessRoleId - The unique identifier (e.g., "agent_viewer")
   * @returns The role document or null if not found
   */
  async function findRoleByIdentifier(
    accessRoleId: string | Types.ObjectId,
    session?: ClientSession,
  ): Promise<IAccessRole | null> {
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
    if (!inTenantScope()) {
      return await AccessRole.findOne({ accessRoleId: accessRoleId.toString() })
        .session(session ?? null)
        .read('primary')
        .lean<IAccessRole>()
        .exec();
    }
    const roles = await visibleTenantRoles(session);
    return roles.find((role) => String(role.accessRoleId) === String(accessRoleId)) ?? null;
  }

  /**
   * Find all access roles for a specific resource type
   *
   * The tenant's own copies are merged over the global default roles by
   * `accessRoleId`, so a tenant that overrides one role still sees the rest.
   *
   * @param resourceType - The type of resource ('agent', 'project', 'file')
   * @returns Array of role documents
   */
  async function findRolesByResourceType(
    resourceType: string,
    session?: ClientSession,
  ): Promise<IAccessRole[]> {
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
    if (!inTenantScope()) {
      return await AccessRole.find({ resourceType })
        .session(session ?? null)
        .read('primary')
        .lean<IAccessRole[]>()
        .exec();
    }
    /** Filtered after the merge, so a tenant copy that moves an identifier to another
     * resource type withdraws the global row from this list instead of leaving it
     * visible — and callers such as `bulkUpdatePermissions`, which key this result by
     * `accessRoleId`, cannot grant bits the tenant has superseded. */
    const roles = await visibleTenantRoles(session);
    return roles.filter((role) => role.resourceType === resourceType);
  }

  /**
   * Create a new access role
   * @param roleData - Role data (accessRoleId, name, description, resourceType, permBits)
   * @returns The created role document
   */
  async function createRole(roleData: Partial<IAccessRole>): Promise<IAccessRole> {
    await ensureAccessRoleIndexes();
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
    return await AccessRole.create(roleData);
  }

  /**
   * Update an existing access role
   * @param accessRoleId - The unique identifier of the role to update
   * @param updateData - Data to update
   * @returns The updated role document or null if not found
   */
  async function updateRole(
    accessRoleId: string | Types.ObjectId,
    updateData: Partial<IAccessRole>,
  ): Promise<IAccessRole | null> {
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
    return await AccessRole.findOneAndUpdate(
      { accessRoleId: accessRoleId.toString() },
      { $set: updateData },
      { returnDocument: 'after' },
    ).lean<IAccessRole>();
  }

  /**
   * Delete an access role
   * @param accessRoleId - The unique identifier of the role to delete
   * @returns The result of the delete operation
   */
  async function deleteRole(accessRoleId: string | Types.ObjectId): Promise<DeleteResult> {
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;
    return await AccessRole.deleteOne({ accessRoleId: accessRoleId.toString() });
  }

  /**
   * Seed default roles if they don't exist
   * @returns Object containing created roles
   */
  async function seedDefaultRoles(): Promise<Record<string, IAccessRole>> {
    const AccessRole = mongoose.models.AccessRole as Model<IAccessRole>;

    await ensureAccessRoleSeedIndexes();
    const partition = tenantPartitionFilter('seedDefaultRoles');
    const existing = await AccessRole.find(partition).read('primary').lean<IAccessRole[]>();
    const existingById = new Map(existing.map((role) => [role.accessRoleId, role]));
    const result: Record<string, IAccessRole> = {};

    const missing: (typeof DEFAULT_ACCESS_ROLES)[number][] = [];
    for (const role of DEFAULT_ACCESS_ROLES) {
      const found = existingById.get(role.accessRoleId);
      if (found) {
        result[role.accessRoleId] = found;
      } else {
        missing.push(role);
      }
    }

    const seeded = await Promise.all(
      missing.map(async (role) => {
        try {
          const upserted = await AccessRole.findOneAndUpdate(
            { accessRoleId: role.accessRoleId, ...partition },
            { $setOnInsert: role },
            { upsert: true, returnDocument: 'after' },
          ).lean<IAccessRole>();
          if (!upserted) {
            throw new Error(`Failed to seed access role "${role.accessRoleId}"`);
          }
          return [role.accessRoleId, upserted] as const;
        } catch (error) {
          if (!isDuplicateKeyError(error)) {
            throw error;
          }
          const winner = await AccessRole.findOne({
            accessRoleId: role.accessRoleId,
            ...partition,
          })
            .read('primary')
            .lean<IAccessRole>();
          if (!winner) {
            throw error;
          }
          return [role.accessRoleId, winner] as const;
        }
      }),
    );

    for (const [id, role] of seeded) {
      result[id] = role;
    }

    return result;
  }

  return {
    createRole,
    updateRole,
    deleteRole,
    seedDefaultRoles,
    findRoleByIdentifier,
    findRolesByResourceType,
  };
}

export type AccessRoleMethods = ReturnType<typeof createAccessRoleMethods>;
