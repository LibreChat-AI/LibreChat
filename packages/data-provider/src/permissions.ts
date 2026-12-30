import { z } from 'zod';

/**
 * Enum for Permission Types
 */
export enum PermissionTypes {
  /**
   * Type for Prompt Permissions
   */
  PROMPTS = 'PROMPTS',
  /**
   * Type for Bookmark Permissions
   */
  BOOKMARKS = 'BOOKMARKS',
  /**
   * Type for Agent Permissions
   */
  AGENTS = 'AGENTS',
  /**
   * Type for Memory Permissions
   */
  MEMORIES = 'MEMORIES',
  /**
   * Type for Multi-Conversation Permissions
   */
  MULTI_CONVO = 'MULTI_CONVO',
  /**
   * Type for Temporary Chat
   */
  TEMPORARY_CHAT = 'TEMPORARY_CHAT',
  /**
   * Type for using the "Run Code" LC Code Interpreter API feature
   */
  RUN_CODE = 'RUN_CODE',
  /**
   * Type for using the "Web Search" feature
   */
  WEB_SEARCH = 'WEB_SEARCH',
  /**
   * Type for People Picker Permissions
   */
  PEOPLE_PICKER = 'PEOPLE_PICKER',
  /**
   * Type for Marketplace Permissions
   */
  MARKETPLACE = 'MARKETPLACE',
  /**
   * Type for using the "File Search" feature
   */
  FILE_SEARCH = 'FILE_SEARCH',
  /**
   * Type for using the "File Citations" feature in agents
   */
  FILE_CITATIONS = 'FILE_CITATIONS',
  /**
   * Type for MCP Server Permissions
   */
  MCP_SERVERS = 'MCP_SERVERS',
  /**
   * Type for Remote Agent (API) Permissions
   */
  REMOTE_AGENTS = 'REMOTE_AGENTS',
  /**
   * Type for Skill Permissions
   */
  SKILLS = 'SKILLS',
  /**
   * Type for Artifact Library Permissions: stored artifacts with their own versions and sharing.
   * Artifacts written inside a chat message are not affected.
   */
  ARTIFACTS = 'ARTIFACTS',
  /**
   * Type for Shared Link Permissions
   */
  SHARED_LINKS = 'SHARED_LINKS',
  /**
   * Type for Scheduled Chats Permissions
   */
  SCHEDULES = 'SCHEDULES',
  /**
   * Type for Chat Project Permissions
   */
  PROJECTS = 'PROJECTS',
  /**
   * Type for the plugins people add themselves
   */
  PLUGINS = 'PLUGINS',
  /**
   * Type for Agent Event Subscriptions Permissions
   */
  AGENT_EVENTS = 'AGENT_EVENTS',
}

/**
 * Maps PermissionTypes to their corresponding `interface` config field names.
 * Used to identify which interface fields seed role permissions at startup
 * and must NOT be overridden via DB config (use the role permissions editor instead).
 */
export const PERMISSION_TYPE_INTERFACE_FIELDS: Record<PermissionTypes, string> = {
  [PermissionTypes.PROMPTS]: 'prompts',
  [PermissionTypes.AGENTS]: 'agents',
  [PermissionTypes.BOOKMARKS]: 'bookmarks',
  [PermissionTypes.MEMORIES]: 'memories',
  [PermissionTypes.MULTI_CONVO]: 'multiConvo',
  [PermissionTypes.TEMPORARY_CHAT]: 'temporaryChat',
  [PermissionTypes.RUN_CODE]: 'runCode',
  [PermissionTypes.WEB_SEARCH]: 'webSearch',
  [PermissionTypes.FILE_SEARCH]: 'fileSearch',
  [PermissionTypes.FILE_CITATIONS]: 'fileCitations',
  [PermissionTypes.PEOPLE_PICKER]: 'peoplePicker',
  [PermissionTypes.MARKETPLACE]: 'marketplace',
  [PermissionTypes.MCP_SERVERS]: 'mcpServers',
  [PermissionTypes.REMOTE_AGENTS]: 'remoteAgents',
  [PermissionTypes.SKILLS]: 'skills',
  [PermissionTypes.ARTIFACTS]: 'artifacts',
  [PermissionTypes.SHARED_LINKS]: 'sharedLinks',
  [PermissionTypes.SCHEDULES]: 'schedules',
  [PermissionTypes.PROJECTS]: 'projects',
  [PermissionTypes.PLUGINS]: 'plugins',
  [PermissionTypes.AGENT_EVENTS]: 'agentEvents',
};

/** Set of interface config field names that correspond to role permissions. */
export const INTERFACE_PERMISSION_FIELDS = new Set(Object.values(PERMISSION_TYPE_INTERFACE_FIELDS));

/**
 * Interface fields that seed a permission (use/create) BUT also carry runtime
 * config that must survive DB/tenant/user overrides. For these, override
 * sanitizers strip only the permission sub-keys (use/create) from the object
 * form and PRESERVE the boolean form — for `schedules`, `interface.schedules: false`
 * is the runtime feature disable that `getLimits` reads, not a permission toggle.
 */
export const RUNTIME_CONFIG_INTERFACE_FIELDS = new Set<string>(['schedules']);

/**
 * YAML sub-keys within composite interface permission fields that map to permission bits.
 * When an interface permission field is an object, only these sub-keys are stripped from
 * DB overrides — other sub-keys (like `placeholder`, `trustCheckbox`) are UI-only and pass through.
 *
 * Mapping to Permissions enum:
 *   'use'           → Permissions.USE       (agents, prompts, mcpServers, remoteAgents, marketplace)
 *   'create'        → Permissions.CREATE    (agents, prompts, mcpServers, remoteAgents)
 *   'share'         → Permissions.SHARE     (agents, prompts, mcpServers, remoteAgents)
 *   'public'        → Permissions.SHARE_PUBLIC (agents, prompts, mcpServers, remoteAgents)
 *   'shareGroups'   → Permissions.SHARE_GROUPS (agents, prompts, mcpServers, remoteAgents, skills, artifacts)
 *   'shareChats'    → Permissions.SHARE_CHATS  (projects only)
 *   'users'         → Permissions.VIEW_USERS   (peoplePicker only)
 *   'groups'        → Permissions.VIEW_GROUPS  (peoplePicker only)
 *   'roles'         → Permissions.VIEW_ROLES   (peoplePicker only)
 *   'configureObo'  → Permissions.CONFIGURE_OBO (mcpServers only)
 *   'publish'       → Permissions.PUBLISH  (marketplace only)
 */
export const PERMISSION_SUB_KEYS = new Set([
  'use',
  'create',
  'share',
  'public',
  'shareGroups',
  'shareChats',
  'users',
  'groups',
  'roles',
  'configureObo',
  'publish',
]);

/**
 * Enum for Role-Based Access Control Constants
 */
export enum Permissions {
  USE = 'USE',
  CREATE = 'CREATE',
  UPDATE = 'UPDATE',
  READ = 'READ',
  READ_AUTHOR = 'READ_AUTHOR',
  SHARE = 'SHARE',
  /**
   * Can share with groups and roles. `SHARE` alone covers specific people on the
   * resource types in `SHARE_SCOPE_TYPES`; a role without this field inherits `SHARE`.
   */
  SHARE_GROUPS = 'SHARE_GROUPS',
  /** Can disable if desired */
  OPT_OUT = 'OPT_OUT',
  VIEW_USERS = 'VIEW_USERS',
  VIEW_GROUPS = 'VIEW_GROUPS',
  VIEW_ROLES = 'VIEW_ROLES',
  /** Can share resources publicly (with everyone) */
  SHARE_PUBLIC = 'SHARE_PUBLIC',
  /** Can show chats of their own to everybody who can open the chat project they are in */
  SHARE_CHATS = 'SHARE_CHATS',
  /**
   * Can configure MCP server On-Behalf-Of (OBO) token exchange. Gates the
   * `obo` field on MCP server configs because OBO silently mints and forwards
   * per-user delegated tokens to whatever URL the server points at.
   */
  CONFIGURE_OBO = 'CONFIGURE_OBO',
  /** Can publish resources to the marketplace (Marketplace v2). */
  PUBLISH = 'PUBLISH',
}

export const promptPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TPromptPermissions = z.infer<typeof promptPermissionsSchema>;

export const bookmarkPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TBookmarkPermissions = z.infer<typeof bookmarkPermissionsSchema>;

export const memoryPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.UPDATE]: z.boolean().default(true),
  [Permissions.READ]: z.boolean().default(true),
  [Permissions.OPT_OUT]: z.boolean().default(true),
});
export type TMemoryPermissions = z.infer<typeof memoryPermissionsSchema>;

export const agentPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TAgentPermissions = z.infer<typeof agentPermissionsSchema>;

export const multiConvoPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TMultiConvoPermissions = z.infer<typeof multiConvoPermissionsSchema>;

export const temporaryChatPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TTemporaryChatPermissions = z.infer<typeof temporaryChatPermissionsSchema>;

export const runCodePermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TRunCodePermissions = z.infer<typeof runCodePermissionsSchema>;

export const webSearchPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TWebSearchPermissions = z.infer<typeof webSearchPermissionsSchema>;

export const peoplePickerPermissionsSchema = z.object({
  [Permissions.VIEW_USERS]: z.boolean().default(true),
  [Permissions.VIEW_GROUPS]: z.boolean().default(true),
  [Permissions.VIEW_ROLES]: z.boolean().default(true),
});
export type TPeoplePickerPermissions = z.infer<typeof peoplePickerPermissionsSchema>;

export const marketplacePermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(false),
  [Permissions.PUBLISH]: z.boolean().default(false),
});
export type TMarketplacePermissions = z.infer<typeof marketplacePermissionsSchema>;

export const fileSearchPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TFileSearchPermissions = z.infer<typeof fileSearchPermissionsSchema>;

export const fileCitationsPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
});
export type TFileCitationsPermissions = z.infer<typeof fileCitationsPermissionsSchema>;

export const mcpServersPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
  [Permissions.CONFIGURE_OBO]: z.boolean().default(false),
});
export type TMcpServersPermissions = z.infer<typeof mcpServersPermissionsSchema>;

export const remoteAgentsPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(false),
  [Permissions.CREATE]: z.boolean().default(false),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TRemoteAgentsPermissions = z.infer<typeof remoteAgentsPermissionsSchema>;

export const skillPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TSkillPermissions = z.infer<typeof skillPermissionsSchema>;

/** Off for every role until it is allowed, because a plugin brings instructions and servers. */
export const pluginPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(false),
  [Permissions.CREATE]: z.boolean().default(false),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TPluginPermissions = z.infer<typeof pluginPermissionsSchema>;

export const artifactPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TArtifactPermissions = z.infer<typeof artifactPermissionsSchema>;

export const schedulesPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
});
export type TSchedulesPermissions = z.infer<typeof schedulesPermissionsSchema>;

export const projectsPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(true),
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(false),
  [Permissions.SHARE_GROUPS]: z.boolean().optional(),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
  [Permissions.SHARE_CHATS]: z.boolean().default(false),
});
export type TProjectsPermissions = z.infer<typeof projectsPermissionsSchema>;

export type ProjectsAction = Permissions.USE | Permissions.CREATE | Permissions.SHARE_CHATS;

/**
 * Whether a role's stored permissions allow a Chat Projects action. Projects predate the
 * permission type, so a role with no `PROJECTS` entry, or one missing the field, holds the
 * schema default (allowed) instead of losing projects on upgrade. Sharing chats is new with its
 * permission, so there a missing field means no. `USE` is required for every action, so a role
 * that may create but not use projects may do neither.
 */
export function hasProjectsPermission(
  permissions: Partial<Record<string, Partial<Record<string, boolean>> | undefined>> | undefined,
  permission: ProjectsAction,
): boolean {
  const stored = permissions?.[PermissionTypes.PROJECTS];
  const allows = (field: ProjectsAction) => stored?.[field] ?? field !== Permissions.SHARE_CHATS;
  return allows(Permissions.USE) && (permission === Permissions.USE || allows(permission));
}

/** Off until an operator turns it on: a subscription runs an agent on text outsiders write. */
export const agentEventsPermissionsSchema = z.object({
  [Permissions.USE]: z.boolean().default(false),
  [Permissions.CREATE]: z.boolean().default(false),
});
export type TAgentEventsPermissions = z.infer<typeof agentEventsPermissionsSchema>;

export const sharedLinksPermissionsSchema = z.object({
  [Permissions.CREATE]: z.boolean().default(true),
  [Permissions.SHARE]: z.boolean().default(true),
  [Permissions.SHARE_PUBLIC]: z.boolean().default(false),
});
export type TSharedLinksPermissions = z.infer<typeof sharedLinksPermissionsSchema>;

// Define a single permissions schema that holds all permission types.
export const permissionsSchema = z.object({
  [PermissionTypes.PROMPTS]: promptPermissionsSchema,
  [PermissionTypes.BOOKMARKS]: bookmarkPermissionsSchema,
  [PermissionTypes.MEMORIES]: memoryPermissionsSchema,
  [PermissionTypes.AGENTS]: agentPermissionsSchema,
  [PermissionTypes.MULTI_CONVO]: multiConvoPermissionsSchema,
  [PermissionTypes.TEMPORARY_CHAT]: temporaryChatPermissionsSchema,
  [PermissionTypes.RUN_CODE]: runCodePermissionsSchema,
  [PermissionTypes.WEB_SEARCH]: webSearchPermissionsSchema,
  [PermissionTypes.PEOPLE_PICKER]: peoplePickerPermissionsSchema,
  [PermissionTypes.MARKETPLACE]: marketplacePermissionsSchema,
  [PermissionTypes.FILE_SEARCH]: fileSearchPermissionsSchema,
  [PermissionTypes.FILE_CITATIONS]: fileCitationsPermissionsSchema,
  [PermissionTypes.MCP_SERVERS]: mcpServersPermissionsSchema,
  [PermissionTypes.REMOTE_AGENTS]: remoteAgentsPermissionsSchema,
  [PermissionTypes.SKILLS]: skillPermissionsSchema,
  [PermissionTypes.ARTIFACTS]: artifactPermissionsSchema,
  [PermissionTypes.SHARED_LINKS]: sharedLinksPermissionsSchema,
  [PermissionTypes.SCHEDULES]: schedulesPermissionsSchema,
  [PermissionTypes.PROJECTS]: projectsPermissionsSchema,
  [PermissionTypes.PLUGINS]: pluginPermissionsSchema,
  [PermissionTypes.AGENT_EVENTS]: agentEventsPermissionsSchema,
});
