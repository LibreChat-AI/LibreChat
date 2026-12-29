import {
  logger,
  getTenantId,
  runAsSystem,
  tenantStorage,
  SYSTEM_TENANT_ID,
} from '@librechat/data-schemas';
import {
  SystemRoles,
  Permissions,
  roleDefaults,
  EModelEndpoint,
  PermissionTypes,
  SHARE_SCOPE_TYPES,
  getConfigDefaults,
  getSharingConflicts,
  normalizeEndpointName,
  PERMISSION_TYPE_INTERFACE_FIELDS,
} from 'librechat-data-provider';
import type { TPreset, ShareScopeType } from 'librechat-data-provider';
import type { IRole, AppConfig } from '@librechat/data-schemas';
import type { RecordAuditEntry } from '~/admin/audit';
import { getOpenAIEndpointParameters } from '~/endpoints/openai/parameters';
import { diffRolePermissions, recordSystemAuditEntry } from '~/admin/audit';
import { extractDefaultParams } from '~/endpoints/openai/llm';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isMemoryEnabled } from '~/memory/config';

type RolePermissions = Partial<Record<PermissionTypes, Record<string, boolean | undefined>>>;

/** The librechat.yaml `interface` section of each resource type with sharing scopes that has one. */
const shareSections = {
  [PermissionTypes.AGENTS]: 'agents',
  [PermissionTypes.PROMPTS]: 'prompts',
  [PermissionTypes.MCP_SERVERS]: 'mcpServers',
  [PermissionTypes.REMOTE_AGENTS]: 'remoteAgents',
  [PermissionTypes.SKILLS]: 'skills',
  [PermissionTypes.ARTIFACTS]: 'artifacts',
  [PermissionTypes.PROJECTS]: 'projects',
} as const satisfies Partial<Record<ShareScopeType, string>>;

/** The preset fields that select a spec's endpoint and its `web_search` request. */
type SpecPreset = Partial<Pick<TPreset, 'endpoint' | 'model' | 'web_search'>>;

/**
 * The key that sets each role flag in the object form of an `interface` section. `undefined` where
 * no such key is read here. Every permission has to be listed: one that is missing would never be
 * taken from the file.
 */
const flagKeys = new Map<string, string | undefined>(
  Object.entries({
    [Permissions.USE]: 'use',
    [Permissions.CREATE]: 'create',
    [Permissions.SHARE]: 'share',
    [Permissions.SHARE_PUBLIC]: 'public',
    [Permissions.SHARE_CHATS]: 'shareChats',
    [Permissions.CONFIGURE_OBO]: 'configureObo',
    [Permissions.PUBLISH]: 'publish',
    [Permissions.VIEW_USERS]: 'users',
    [Permissions.VIEW_GROUPS]: 'groups',
    [Permissions.VIEW_ROLES]: 'roles',
    /** `shareGroups` is applied on its own, in `updateInterfacePermissions`. */
    [Permissions.SHARE_GROUPS]: undefined,
    /** Only memories have the first three, and `interface.memories` is a boolean. */
    [Permissions.READ]: undefined,
    [Permissions.UPDATE]: undefined,
    [Permissions.OPT_OUT]: undefined,
    [Permissions.READ_AUTHOR]: undefined,
  } satisfies Record<Permissions, string | undefined>),
);

/**
 * Leaves out each flag the role already stores and an object section does not set, so neither a
 * key that is no permission (`skills.githubImport`) nor one that sets another flag
 * (`agents.create`) resets it to its default. The boolean form names no flags and passes through.
 */
function omitUnnamedFlags(
  interfaceConfig: AppConfig['interfaceConfig'],
  permissionType: PermissionTypes,
  permissions: Record<string, boolean | undefined>,
  stored: Record<string, boolean | undefined>,
): Record<string, boolean | undefined> {
  const section = new Map(Object.entries(interfaceConfig ?? {})).get(
    PERMISSION_TYPE_INTERFACE_FIELDS[permissionType],
  );
  if (typeof section !== 'object' || section == null) {
    return permissions;
  }
  const keys = new Map(Object.entries(section));
  return Object.fromEntries(
    Object.entries(permissions).filter(
      ([flag]) => stored[flag] === undefined || keys.get(flagKeys.get(flag) ?? '') !== undefined,
    ),
  );
}

/**
 * Checks if a permission type has explicit configuration
 */
function hasExplicitConfig(
  interfaceConfig: AppConfig['interfaceConfig'],
  permissionType: PermissionTypes,
) {
  switch (permissionType) {
    case PermissionTypes.PROMPTS:
      return interfaceConfig?.prompts !== undefined;
    case PermissionTypes.BOOKMARKS:
      return interfaceConfig?.bookmarks !== undefined;
    case PermissionTypes.MEMORIES:
      return interfaceConfig?.memories !== undefined;
    case PermissionTypes.MULTI_CONVO:
      return interfaceConfig?.multiConvo !== undefined;
    case PermissionTypes.AGENTS:
      return interfaceConfig?.agents !== undefined;
    case PermissionTypes.TEMPORARY_CHAT:
      return interfaceConfig?.temporaryChat !== undefined;
    case PermissionTypes.RUN_CODE:
      return interfaceConfig?.runCode !== undefined;
    case PermissionTypes.WEB_SEARCH:
      return interfaceConfig?.webSearch !== undefined;
    case PermissionTypes.PEOPLE_PICKER:
      return interfaceConfig?.peoplePicker !== undefined;
    case PermissionTypes.MARKETPLACE:
      return interfaceConfig?.marketplace !== undefined;
    case PermissionTypes.FILE_SEARCH:
      return interfaceConfig?.fileSearch !== undefined;
    case PermissionTypes.FILE_CITATIONS:
      return interfaceConfig?.fileCitations !== undefined;
    case PermissionTypes.MCP_SERVERS:
      return interfaceConfig?.mcpServers !== undefined;
    case PermissionTypes.REMOTE_AGENTS:
      return interfaceConfig?.remoteAgents !== undefined;
    case PermissionTypes.AGENT_EVENTS:
      return interfaceConfig?.agentEvents !== undefined;
    case PermissionTypes.SKILLS:
      return interfaceConfig?.skills !== undefined;
    case PermissionTypes.ARTIFACTS:
      return interfaceConfig?.artifacts !== undefined;
    case PermissionTypes.SHARED_LINKS:
      return interfaceConfig?.sharedLinks !== undefined;
    case PermissionTypes.PROJECTS:
      return interfaceConfig?.projects !== undefined;
    case PermissionTypes.SCHEDULES: {
      // `schedules` is dual-purpose. The BOOLEAN form is the RUNTIME kill switch read
      // by getLimits, NOT a permission config: treating it as explicit would write
      // SCHEDULES.USE into the role docs, and removing the kill switch later would
      // leave that disabled permission stuck (forbidden) until manual repair. Only an
      // OBJECT carrying explicit use/create is permission intent; runtime-only limits
      // (maxPerUser, fireConcurrency, …) are not.
      const schedules = interfaceConfig?.schedules;
      if (typeof schedules !== 'object' || schedules == null) {
        return false;
      }
      return schedules.use !== undefined || schedules.create !== undefined;
    }
    default:
      return false;
  }
}

/**
 * The endpoint parameters that reach a spec's `web_search` switch: a custom endpoint's
 * `addParams`, `dropParams` and `customParams.paramDefinitions` defaults, or the Azure group
 * serving the spec's model. Matched the way `initializeCustom` and `initializeOpenAI` match them.
 */
function getSpecEndpointParams(
  appConfig: AppConfig,
  preset: SpecPreset,
): {
  addParams?: Record<string, unknown>;
  dropParams?: string[];
  defaultParams?: Record<string, unknown>;
} {
  const endpoint = preset.endpoint ?? '';
  if (endpoint === EModelEndpoint.azureOpenAI) {
    return getOpenAIEndpointParameters(appConfig, endpoint, preset.model ?? undefined);
  }
  const name = normalizeEndpointName(endpoint);
  const custom = appConfig.endpoints?.[EModelEndpoint.custom]?.find(
    (config) => normalizeEndpointName(config.name) === name,
  );
  if (custom == null) {
    return {};
  }
  return {
    addParams: custom.addParams,
    dropParams: custom.dropParams,
    defaultParams: extractDefaultParams(custom.customParams?.paramDefinitions),
  };
}

/**
 * Whether a spec's request turns provider-native search on, resolved in the order every
 * provider builder applies: the preset's value, an endpoint default when the preset leaves it
 * unset, then `addParams`, and `dropParams` last. A spec on the agents endpoint is read from its
 * preset alone, since the agent's own parameters are not known at startup.
 */
function requestsNativeWebSearch(appConfig: AppConfig, preset: SpecPreset): boolean {
  const { addParams, dropParams, defaultParams } = getSpecEndpointParams(appConfig, preset);
  let enabled = preset.web_search;
  if (enabled === undefined && typeof defaultParams?.web_search === 'boolean') {
    enabled = defaultParams.web_search;
  }
  if (typeof addParams?.web_search === 'boolean') {
    enabled = addParams.web_search;
  }
  if (dropParams?.includes('web_search') === true) {
    enabled = false;
  }
  return enabled === true;
}

/**
 * `WEB_SEARCH.USE` gates provider-native search (the `web_search` model parameter) as well as
 * LibreChat's `web_search` tool. Warns when model specs ask for native search that a role's
 * effective permission blocks, whether `interface.webSearch: false` sets it or a stored role keeps it.
 */
function warnNativeWebSearchDenied(
  appConfig: AppConfig,
  deniedRoles: string[],
  isExplicitlyConfigured: boolean,
): void {
  if (deniedRoles.length === 0) {
    return;
  }
  const specs = (appConfig.modelSpecs?.list ?? [])
    .filter((spec) => spec.preset != null && requestsNativeWebSearch(appConfig, spec.preset))
    .map((spec) => spec.name);
  if (specs.length === 0) {
    return;
  }
  const source = isExplicitlyConfigured
    ? '`interface.webSearch: false` denies'
    : '`interface.webSearch` is not set, and the stored role permission keeps denying';
  logger.warn(
    `Model specs request provider-native web search (\`preset.web_search\`, or their endpoint's \`addParams\` or \`customParams\` defaults), but ${source} the \`WEB_SEARCH\` permission for roles ${deniedRoles.join(', ')}, which also blocks native search: ${specs.join(', ')}. ` +
      "To offer native search without LibreChat's search tool, set `interface.webSearch: true` and remove `web_search` from `endpoints.agents.capabilities`. " +
      'Removing `interface.webSearch` alone keeps the stored role permission; set it explicitly or update the role in the admin settings. See "Native-only web search" in UPGRADING.md.',
  );
}

/** Auditing verifies each sync against the stored role, so it takes an uncached read. */
type RoleSyncAudit =
  | { recordAuditEntry?: undefined; getPartitionRole?: undefined }
  | {
      /** Records a `role.synced` entry for each role whose stored permissions changed. */
      recordAuditEntry: RecordAuditEntry;
      /**
       * Reads the role as committed, bypassing the role cache, which can still hold the
       * pre-write role when the update's cache write fails after the database write.
       */
      getPartitionRole: (roleName: string) => Promise<IRole | null>;
    };

type GetRoleByName = (
  roleName: string,
  fieldsToSelect?: string | string[],
) => Promise<IRole | null>;

/** The role methods `interface` permission seeding reads and writes through. */
export type InterfacePermissionDeps = {
  getRoleByName: GetRoleByName;
  updateAccessPermissions: (
    roleName: string,
    permissionsUpdate: RolePermissions,
    roleData?: IRole | null,
  ) => Promise<void>;
} & RoleSyncAudit;

type MigrationOptions = { id?: string; expected?: Record<string, Record<string, boolean>> };

type MarkRoleMigration = (
  roleName: string,
  migration: string,
  options?: MigrationOptions,
) => Promise<boolean>;

/** Marks the USER role once its stale `MCP_SERVERS.CREATE` default has been corrected. */
const MCP_CREATE_MIGRATION = 'mcpServers.create';

/**
 * Records a one-time role migration. A failed or unmatched write leaves the migration pending
 * for the next start rather than failing this one.
 */
async function recordMigration(
  mark: MarkRoleMigration,
  roleName: string,
  migration: string,
  options: MigrationOptions,
): Promise<void> {
  try {
    if (!(await mark(roleName, migration, options))) {
      logger.warn(
        `[updateInterfacePermissions] '${migration}' migration of role '${roleName}' did not persist; it will run again on the next start`,
      );
    }
  } catch (err) {
    logger.warn(
      `[updateInterfacePermissions] could not record the '${migration}' migration of role '${roleName}'; it will run again on the next start`,
      getSafeErrorMetadata(err),
    );
  }
}

/**
 * Startup runs the one-time corrections and records each on the role it corrected; a reload
 * skips them and needs no recorder.
 */
type MigrationMode =
  | {
      /**
       * Runs the startup corrections that rewrite a stored value the file does not name (the
       * `USER` `MCP_SERVERS.CREATE` correction), each once per role. Defaults to true; a reload
       * passes false so it keeps every value an admin set that the file leaves alone.
       */
      migrate?: true;
      /**
       * Records a one-time role migration as applied; with `expected`, only while the stored
       * flags hold those values. Resolves whether the role now carries the marker.
       */
      markRoleMigration: MarkRoleMigration;
    }
  | { migrate: false; markRoleMigration?: undefined };

/**
 * Applies librechat.yaml's `interface` permissions to the base roles. A permission type is
 * written when the role lacks it or when `interface` sets it explicitly (`hasExplicitConfig`), and
 * then only the flags the file names (`omitUnnamedFlags`); any other stored value, such as one an
 * admin changed through the roles routes, is kept. Startup and the admin config reload both run
 * it, so a file edit lands the same way either way.
 */
export async function updateInterfacePermissions(
  params: {
    appConfig: AppConfig;
    /**
     * Optional tenant ID for scoping role updates to a specific tenant.
     * When provided (and not SYSTEM_TENANT_ID), runs inside `tenantStorage.run({ tenantId })`.
     * When omitted or SYSTEM_TENANT_ID, uses the caller's existing ALS context.
     */
    tenantId?: string;
  } & MigrationMode &
    InterfacePermissionDeps,
): Promise<void> {
  const { tenantId } = params;
  if (tenantId && tenantId !== SYSTEM_TENANT_ID) {
    return tenantStorage.run({ tenantId }, async () =>
      updateInterfacePermissions({ ...params, tenantId: undefined }),
    );
  }
  const {
    appConfig,
    migrate = true,
    getRoleByName,
    getPartitionRole,
    recordAuditEntry,
    markRoleMigration,
    updateAccessPermissions,
  } = params;

  const loadedInterface = appConfig?.interfaceConfig;
  if (!loadedInterface) {
    return;
  }
  /** Configured values for interface object structure */
  const interfaceConfig = appConfig?.config?.interface;
  const memoryConfig = appConfig?.config?.memory;
  const memoryEnabled = isMemoryEnabled(memoryConfig);
  /** Check if memory is explicitly disabled (memory.disabled === true) */
  const isMemoryExplicitlyDisabled = memoryConfig?.disabled === true;
  /** Check if memory should be enabled (explicitly enabled or configured) */
  const shouldEnableMemory =
    memoryConfig?.disabled === false ||
    (memoryConfig && memoryEnabled && memoryConfig.disabled === undefined);
  /** Check if personalization is enabled (defaults to true if memory is configured and enabled) */
  const isPersonalizationEnabled =
    memoryConfig && memoryEnabled && memoryConfig.personalize !== false;

  /** Helper to get permission value with proper precedence */
  const getPermissionValue = (
    configValue?: boolean,
    roleDefault?: boolean,
    schemaDefault?: boolean,
  ) => {
    if (configValue !== undefined) return configValue;
    if (roleDefault !== undefined) return roleDefault;
    return schemaDefault;
  };

  const defaults = getConfigDefaults().interface;
  const webSearchDeniedRoles: string[] = [];

  /**
   * Re-reads the stored role so the entry lists what was persisted rather than what was
   * requested (`updateAccessPermissions` logs and swallows its own failures).
   */
  const recordRoleSync = async (
    record: RecordAuditEntry,
    read: (roleName: string) => Promise<IRole | null>,
    roleName: string,
    before: RolePermissions | undefined,
  ) => {
    let after: IRole | null;
    let changes: string[];
    try {
      after = await read(roleName);
      changes = diffRolePermissions(before, after?.permissions as RolePermissions | undefined);
    } catch (err) {
      /** The verification read is part of auditing, which must not fail startup. */
      logger.error(
        `[updateInterfacePermissions] could not verify '${roleName}' for audit`,
        getSafeErrorMetadata(err),
      );
      return;
    }
    if (!after || changes.length === 0) {
      return;
    }
    const tenantId = getTenantId();
    await recordSystemAuditEntry(
      record,
      {
        action: 'role.synced',
        severity: 'warning',
        actor: { type: 'system', name: 'librechat.yaml interface sync' },
        target: { type: 'role', id: roleName, name: roleName },
        metadata: { changes: changes.join(', '), changeCount: changes.length },
        tenantId: tenantId && tenantId !== SYSTEM_TENANT_ID ? tenantId : undefined,
      },
      '[updateInterfacePermissions]',
    );
  };

  // Permission precedence order:
  // 1. Explicit user configuration (from librechat.yaml)
  // 2. Role-specific defaults (from roleDefaults)
  // 3. Interface schema defaults (from interfaceSchema.default())
  for (const roleName of [SystemRoles.USER, SystemRoles.ADMIN]) {
    const defaultPerms = roleDefaults[roleName]?.permissions;

    const existingRole = await getRoleByName(roleName);
    const existingPermissions = existingRole?.permissions as
      | Partial<Record<PermissionTypes, Record<string, boolean | undefined>>>
      | undefined;
    const permissionsToUpdate: Partial<
      Record<PermissionTypes, Record<string, boolean | undefined>>
    > = {};

    /**
     * Helper to add permission if it should be updated
     */
    const addPermissionIfNeeded = (
      permType: PermissionTypes,
      permissions: Record<string, boolean | undefined>,
    ) => {
      const permTypeExists = existingPermissions?.[permType];
      const isExplicitlyConfigured =
        interfaceConfig && hasExplicitConfig(interfaceConfig, permType);
      const isMemoryDisabled = permType === PermissionTypes.MEMORIES && isMemoryExplicitlyDisabled;
      const isMemoryReenabling =
        permType === PermissionTypes.MEMORIES &&
        shouldEnableMemory &&
        existingPermissions?.[PermissionTypes.MEMORIES]?.[Permissions.USE] === false;

      // Only update if: doesn't exist OR explicitly configured OR memory state change
      if (!permTypeExists || isExplicitlyConfigured || isMemoryDisabled || isMemoryReenabling) {
        const update = permTypeExists
          ? omitUnnamedFlags(interfaceConfig, permType, permissions, permTypeExists)
          : permissions;
        if (Object.keys(update).length === 0) {
          logger.debug(`Role '${roleName}': Preserving existing permissions for '${permType}'`);
          return;
        }
        permissionsToUpdate[permType] = update;
        if (!permTypeExists) {
          logger.debug(`Role '${roleName}': Setting up default permissions for '${permType}'`);
        } else if (isExplicitlyConfigured) {
          logger.debug(`Role '${roleName}': Applying explicit config for '${permType}'`);
        } else if (isMemoryDisabled) {
          logger.debug(`Role '${roleName}': Disabling memories as memory.disabled is true`);
        } else if (isMemoryReenabling) {
          logger.debug(`Role '${roleName}': Re-enabling memories due to memory configuration`);
        }
      } else {
        logger.debug(`Role '${roleName}': Preserving existing permissions for '${permType}'`);
      }
    };

    // Helper to extract value from boolean or object config
    type PermissionConfig =
      | boolean
      | {
          use?: boolean;
          create?: boolean;
          share?: boolean;
          public?: boolean;
          shareChats?: boolean;
        }
      | undefined;
    const getConfigUse = (config: PermissionConfig) =>
      typeof config === 'boolean' ? config : config?.use;
    const getConfigCreate = (config: PermissionConfig) =>
      typeof config === 'boolean' ? undefined : config?.create;
    const getConfigShare = (config: PermissionConfig) =>
      typeof config === 'boolean' ? undefined : config?.share;
    const getConfigPublic = (config: PermissionConfig) =>
      typeof config === 'boolean' ? undefined : config?.public;
    const getConfigShareChats = (config: PermissionConfig) =>
      typeof config === 'boolean' ? undefined : config?.shareChats;

    // Get default values (for backward compat when config is boolean)
    const promptsDefaultUse =
      typeof defaults.prompts === 'boolean' ? defaults.prompts : defaults.prompts?.use;
    const agentsDefaultUse =
      typeof defaults.agents === 'boolean' ? defaults.agents : defaults.agents?.use;
    const skillsDefaultUse =
      typeof defaults.skills === 'boolean' ? defaults.skills : defaults.skills?.use;
    const artifactsDefaultUse =
      typeof defaults.artifacts === 'boolean' ? defaults.artifacts : defaults.artifacts?.use;
    const projectsDefaultUse =
      typeof defaults.projects === 'boolean' ? defaults.projects : defaults.projects?.use;
    const projectsDefaultCreate =
      typeof defaults.projects === 'object' ? defaults.projects?.create : undefined;
    const promptsDefaultCreate =
      typeof defaults.prompts === 'object' ? defaults.prompts?.create : undefined;
    const agentsDefaultCreate =
      typeof defaults.agents === 'object' ? defaults.agents?.create : undefined;
    const skillsDefaultCreate =
      typeof defaults.skills === 'object' ? defaults.skills?.create : undefined;
    const artifactsDefaultCreate =
      typeof defaults.artifacts === 'object' ? defaults.artifacts?.create : undefined;
    const promptsDefaultShare =
      typeof defaults.prompts === 'object' ? defaults.prompts?.share : undefined;
    const agentsDefaultShare =
      typeof defaults.agents === 'object' ? defaults.agents?.share : undefined;
    const skillsDefaultShare =
      typeof defaults.skills === 'object' ? defaults.skills?.share : undefined;
    const artifactsDefaultShare =
      typeof defaults.artifacts === 'object' ? defaults.artifacts?.share : undefined;
    const promptsDefaultPublic =
      typeof defaults.prompts === 'object' ? defaults.prompts?.public : undefined;
    const agentsDefaultPublic =
      typeof defaults.agents === 'object' ? defaults.agents?.public : undefined;
    const skillsDefaultPublic =
      typeof defaults.skills === 'object' ? defaults.skills?.public : undefined;
    const artifactsDefaultPublic =
      typeof defaults.artifacts === 'object' ? defaults.artifacts?.public : undefined;
    // `schedules` is intentionally absent from the interface DEFAULTS (it is
    // experimental/default-off at runtime), so the PERMISSION defaults are stated here.
    // Runtime availability and the role permission are separate concerns: a user may hold
    // the permission while the feature stays off until an admin enables it.
    const schedulesDefaultUse = true;
    const schedulesDefaultCreate = true;
    const sharedLinksDefaultCreate =
      typeof defaults.sharedLinks === 'boolean' ? undefined : defaults.sharedLinks?.create;
    const sharedLinksDefaultShare =
      typeof defaults.sharedLinks === 'object' ? defaults.sharedLinks?.share : undefined;
    const sharedLinksDefaultPublic =
      typeof defaults.sharedLinks === 'object' ? defaults.sharedLinks?.public : undefined;

    const allPermissions: Partial<Record<PermissionTypes, Record<string, boolean | undefined>>> = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: getPermissionValue(
          getConfigUse(loadedInterface.prompts),
          defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.USE],
          promptsDefaultUse,
        ),
        ...((typeof interfaceConfig?.prompts === 'object' && 'create' in interfaceConfig.prompts) ||
        !existingPermissions?.[PermissionTypes.PROMPTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.prompts),
                defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.CREATE],
                promptsDefaultCreate ?? true,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.prompts === 'object' &&
          ('share' in interfaceConfig.prompts || 'public' in interfaceConfig.prompts)) ||
        !existingPermissions?.[PermissionTypes.PROMPTS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                getConfigShare(loadedInterface.prompts),
                defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.SHARE],
                promptsDefaultShare,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                getConfigPublic(loadedInterface.prompts),
                defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.SHARE_PUBLIC],
                promptsDefaultPublic,
              ),
            }
          : {}),
      },
      [PermissionTypes.PROJECTS]: {
        [Permissions.USE]: getPermissionValue(
          getConfigUse(loadedInterface.projects),
          defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.USE],
          projectsDefaultUse,
        ),
        ...((typeof interfaceConfig?.projects === 'object' &&
          'create' in interfaceConfig.projects) ||
        !existingPermissions?.[PermissionTypes.PROJECTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.projects),
                defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.CREATE],
                projectsDefaultCreate ?? true,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.projects === 'object' &&
          ('share' in interfaceConfig.projects || 'public' in interfaceConfig.projects)) ||
        !existingPermissions?.[PermissionTypes.PROJECTS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                getConfigShare(loadedInterface.projects),
                defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.SHARE],
                getConfigShare(defaults.projects),
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                getConfigPublic(loadedInterface.projects),
                defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.SHARE_PUBLIC],
                getConfigPublic(defaults.projects),
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.projects === 'object' &&
          interfaceConfig.projects.shareChats !== undefined) ||
        !existingPermissions?.[PermissionTypes.PROJECTS]
          ? {
              [Permissions.SHARE_CHATS]: getPermissionValue(
                getConfigShareChats(loadedInterface.projects),
                defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.SHARE_CHATS],
                getConfigShareChats(defaults.projects),
              ),
            }
          : {}),
      },
      [PermissionTypes.BOOKMARKS]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.bookmarks,
          defaultPerms[PermissionTypes.BOOKMARKS]?.[Permissions.USE],
          defaults.bookmarks,
        ),
      },
      [PermissionTypes.MEMORIES]: {
        [Permissions.USE]: (() => {
          if (isMemoryExplicitlyDisabled) return false;
          if (shouldEnableMemory) return true;
          return getPermissionValue(
            loadedInterface.memories,
            defaultPerms[PermissionTypes.MEMORIES]?.[Permissions.USE],
            defaults.memories,
          );
        })(),
        ...(defaultPerms[PermissionTypes.MEMORIES]?.[Permissions.CREATE] !== undefined && {
          [Permissions.CREATE]: isMemoryExplicitlyDisabled
            ? false
            : defaultPerms[PermissionTypes.MEMORIES][Permissions.CREATE],
        }),
        ...(defaultPerms[PermissionTypes.MEMORIES]?.[Permissions.READ] !== undefined && {
          [Permissions.READ]: isMemoryExplicitlyDisabled
            ? false
            : defaultPerms[PermissionTypes.MEMORIES][Permissions.READ],
        }),
        ...(defaultPerms[PermissionTypes.MEMORIES]?.[Permissions.UPDATE] !== undefined && {
          [Permissions.UPDATE]: isMemoryExplicitlyDisabled
            ? false
            : defaultPerms[PermissionTypes.MEMORIES][Permissions.UPDATE],
        }),
        [Permissions.OPT_OUT]: isMemoryExplicitlyDisabled
          ? false
          : isPersonalizationEnabled || undefined,
      },
      [PermissionTypes.MULTI_CONVO]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.multiConvo,
          defaultPerms[PermissionTypes.MULTI_CONVO]?.[Permissions.USE],
          defaults.multiConvo,
        ),
      },
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: getPermissionValue(
          getConfigUse(loadedInterface.agents),
          defaultPerms[PermissionTypes.AGENTS]?.[Permissions.USE],
          agentsDefaultUse,
        ),
        ...((typeof interfaceConfig?.agents === 'object' && 'create' in interfaceConfig.agents) ||
        !existingPermissions?.[PermissionTypes.AGENTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.agents),
                defaultPerms[PermissionTypes.AGENTS]?.[Permissions.CREATE],
                agentsDefaultCreate ?? true,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.agents === 'object' &&
          ('share' in interfaceConfig.agents || 'public' in interfaceConfig.agents)) ||
        !existingPermissions?.[PermissionTypes.AGENTS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                getConfigShare(loadedInterface.agents),
                defaultPerms[PermissionTypes.AGENTS]?.[Permissions.SHARE],
                agentsDefaultShare,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                getConfigPublic(loadedInterface.agents),
                defaultPerms[PermissionTypes.AGENTS]?.[Permissions.SHARE_PUBLIC],
                agentsDefaultPublic,
              ),
            }
          : {}),
      },
      [PermissionTypes.TEMPORARY_CHAT]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.temporaryChat,
          defaultPerms[PermissionTypes.TEMPORARY_CHAT]?.[Permissions.USE],
          defaults.temporaryChat,
        ),
      },
      [PermissionTypes.RUN_CODE]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.runCode,
          defaultPerms[PermissionTypes.RUN_CODE]?.[Permissions.USE],
          defaults.runCode,
        ),
      },
      [PermissionTypes.WEB_SEARCH]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.webSearch,
          defaultPerms[PermissionTypes.WEB_SEARCH]?.[Permissions.USE],
          defaults.webSearch,
        ),
      },
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: getPermissionValue(
          loadedInterface.peoplePicker?.users,
          defaultPerms[PermissionTypes.PEOPLE_PICKER]?.[Permissions.VIEW_USERS],
          defaults.peoplePicker?.users,
        ),
        [Permissions.VIEW_GROUPS]: getPermissionValue(
          loadedInterface.peoplePicker?.groups,
          defaultPerms[PermissionTypes.PEOPLE_PICKER]?.[Permissions.VIEW_GROUPS],
          defaults.peoplePicker?.groups,
        ),
        [Permissions.VIEW_ROLES]: getPermissionValue(
          loadedInterface.peoplePicker?.roles,
          defaultPerms[PermissionTypes.PEOPLE_PICKER]?.[Permissions.VIEW_ROLES],
          defaults.peoplePicker?.roles,
        ),
      },
      [PermissionTypes.MARKETPLACE]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.marketplace?.use,
          defaultPerms[PermissionTypes.MARKETPLACE]?.[Permissions.USE],
          defaults.marketplace?.use,
        ),
        ...((typeof interfaceConfig?.marketplace === 'object' &&
          'publish' in interfaceConfig.marketplace) ||
        !existingPermissions?.[PermissionTypes.MARKETPLACE]
          ? {
              [Permissions.PUBLISH]: getPermissionValue(
                loadedInterface.marketplace?.publish,
                defaultPerms[PermissionTypes.MARKETPLACE]?.[Permissions.PUBLISH],
                defaults.marketplace?.publish,
              ),
            }
          : {}),
      },
      [PermissionTypes.FILE_SEARCH]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.fileSearch,
          defaultPerms[PermissionTypes.FILE_SEARCH]?.[Permissions.USE],
          defaults.fileSearch,
        ),
      },
      [PermissionTypes.FILE_CITATIONS]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.fileCitations,
          defaultPerms[PermissionTypes.FILE_CITATIONS]?.[Permissions.USE],
          defaults.fileCitations,
        ),
      },
      [PermissionTypes.MCP_SERVERS]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.mcpServers?.use,
          defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.USE],
          defaults.mcpServers?.use,
        ),
        ...((typeof interfaceConfig?.mcpServers === 'object' &&
          'create' in interfaceConfig.mcpServers) ||
        !existingPermissions?.[PermissionTypes.MCP_SERVERS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                typeof interfaceConfig?.mcpServers === 'object'
                  ? interfaceConfig.mcpServers.create
                  : undefined,
                defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.CREATE],
                defaults.mcpServers?.create,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.mcpServers === 'object' &&
          ('share' in interfaceConfig.mcpServers || 'public' in interfaceConfig.mcpServers)) ||
        !existingPermissions?.[PermissionTypes.MCP_SERVERS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                loadedInterface.mcpServers?.share,
                defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.SHARE],
                defaults.mcpServers?.share,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                loadedInterface.mcpServers?.public,
                defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.SHARE_PUBLIC],
                defaults.mcpServers?.public,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.mcpServers === 'object' &&
          'configureObo' in interfaceConfig.mcpServers) ||
        !existingPermissions?.[PermissionTypes.MCP_SERVERS]
          ? {
              [Permissions.CONFIGURE_OBO]: getPermissionValue(
                loadedInterface.mcpServers?.configureObo,
                defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO],
                undefined,
              ),
            }
          : {}),
      },
      [PermissionTypes.REMOTE_AGENTS]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.remoteAgents?.use,
          defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.USE],
          defaults.remoteAgents?.use,
        ),
        ...((typeof interfaceConfig?.remoteAgents === 'object' &&
          'create' in interfaceConfig.remoteAgents) ||
        !existingPermissions?.[PermissionTypes.REMOTE_AGENTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                typeof interfaceConfig?.remoteAgents === 'object'
                  ? interfaceConfig.remoteAgents.create
                  : undefined,
                defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.CREATE],
                defaults.remoteAgents?.create,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.remoteAgents === 'object' &&
          ('share' in interfaceConfig.remoteAgents || 'public' in interfaceConfig.remoteAgents)) ||
        !existingPermissions?.[PermissionTypes.REMOTE_AGENTS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                loadedInterface.remoteAgents?.share,
                defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.SHARE],
                defaults.remoteAgents?.share,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                loadedInterface.remoteAgents?.public,
                defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.SHARE_PUBLIC],
                defaults.remoteAgents?.public,
              ),
            }
          : {}),
      },
      [PermissionTypes.SKILLS]: {
        [Permissions.USE]: getPermissionValue(
          getConfigUse(loadedInterface.skills),
          defaultPerms[PermissionTypes.SKILLS]?.[Permissions.USE],
          skillsDefaultUse,
        ),
        ...((typeof interfaceConfig?.skills === 'object' && 'create' in interfaceConfig.skills) ||
        !existingPermissions?.[PermissionTypes.SKILLS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.skills),
                defaultPerms[PermissionTypes.SKILLS]?.[Permissions.CREATE],
                skillsDefaultCreate ?? true,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.skills === 'object' &&
          ('share' in interfaceConfig.skills || 'public' in interfaceConfig.skills)) ||
        !existingPermissions?.[PermissionTypes.SKILLS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                getConfigShare(loadedInterface.skills),
                defaultPerms[PermissionTypes.SKILLS]?.[Permissions.SHARE],
                skillsDefaultShare,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                getConfigPublic(loadedInterface.skills),
                defaultPerms[PermissionTypes.SKILLS]?.[Permissions.SHARE_PUBLIC],
                skillsDefaultPublic,
              ),
            }
          : {}),
      },
      [PermissionTypes.ARTIFACTS]: {
        [Permissions.USE]: getPermissionValue(
          getConfigUse(loadedInterface.artifacts),
          defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.USE],
          artifactsDefaultUse,
        ),
        ...((typeof interfaceConfig?.artifacts === 'object' &&
          'create' in interfaceConfig.artifacts) ||
        !existingPermissions?.[PermissionTypes.ARTIFACTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.artifacts),
                defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.CREATE],
                artifactsDefaultCreate ?? true,
              ),
            }
          : {}),
        ...((typeof interfaceConfig?.artifacts === 'object' &&
          ('share' in interfaceConfig.artifacts || 'public' in interfaceConfig.artifacts)) ||
        !existingPermissions?.[PermissionTypes.ARTIFACTS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                getConfigShare(loadedInterface.artifacts),
                defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.SHARE],
                artifactsDefaultShare,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                getConfigPublic(loadedInterface.artifacts),
                defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.SHARE_PUBLIC],
                artifactsDefaultPublic,
              ),
            }
          : {}),
      },
      [PermissionTypes.SHARED_LINKS]: {
        ...(typeof interfaceConfig?.sharedLinks === 'boolean' ||
        (typeof interfaceConfig?.sharedLinks === 'object' &&
          'create' in interfaceConfig.sharedLinks) ||
        !existingPermissions?.[PermissionTypes.SHARED_LINKS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                typeof loadedInterface.sharedLinks === 'boolean'
                  ? loadedInterface.sharedLinks
                  : getConfigCreate(loadedInterface.sharedLinks),
                defaultPerms[PermissionTypes.SHARED_LINKS]?.[Permissions.CREATE],
                sharedLinksDefaultCreate ?? true,
              ),
            }
          : {}),
        ...(typeof interfaceConfig?.sharedLinks === 'boolean' ||
        (typeof interfaceConfig?.sharedLinks === 'object' &&
          ('share' in interfaceConfig.sharedLinks || 'public' in interfaceConfig.sharedLinks)) ||
        !existingPermissions?.[PermissionTypes.SHARED_LINKS]
          ? {
              [Permissions.SHARE]: getPermissionValue(
                typeof loadedInterface.sharedLinks === 'boolean'
                  ? loadedInterface.sharedLinks
                  : getConfigShare(loadedInterface.sharedLinks),
                defaultPerms[PermissionTypes.SHARED_LINKS]?.[Permissions.SHARE],
                sharedLinksDefaultShare,
              ),
              [Permissions.SHARE_PUBLIC]: getPermissionValue(
                typeof loadedInterface.sharedLinks === 'boolean'
                  ? loadedInterface.sharedLinks
                  : getConfigPublic(loadedInterface.sharedLinks),
                defaultPerms[PermissionTypes.SHARED_LINKS]?.[Permissions.SHARE_PUBLIC],
                sharedLinksDefaultPublic,
              ),
            }
          : {}),
      },
      [PermissionTypes.SCHEDULES]: {
        [Permissions.USE]: getPermissionValue(
          // Only an OBJECT `use` drives the permission; the boolean form is the runtime
          // kill switch and must not seed SCHEDULES.USE (see hasExplicitConfig), so a
          // removed kill switch can never leave USE stuck false.
          typeof loadedInterface.schedules === 'object'
            ? loadedInterface.schedules?.use
            : undefined,
          defaultPerms[PermissionTypes.SCHEDULES]?.[Permissions.USE],
          schedulesDefaultUse,
        ),
        ...((typeof interfaceConfig?.schedules === 'object' &&
          'create' in interfaceConfig.schedules) ||
        !existingPermissions?.[PermissionTypes.SCHEDULES]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                getConfigCreate(loadedInterface.schedules),
                defaultPerms[PermissionTypes.SCHEDULES]?.[Permissions.CREATE],
                schedulesDefaultCreate ?? true,
              ),
            }
          : {}),
      },
      [PermissionTypes.AGENT_EVENTS]: {
        [Permissions.USE]: getPermissionValue(
          loadedInterface.agentEvents?.use,
          defaultPerms[PermissionTypes.AGENT_EVENTS]?.[Permissions.USE],
          defaults.agentEvents?.use,
        ),
        ...((typeof interfaceConfig?.agentEvents === 'object' &&
          'create' in interfaceConfig.agentEvents) ||
        !existingPermissions?.[PermissionTypes.AGENT_EVENTS]
          ? {
              [Permissions.CREATE]: getPermissionValue(
                loadedInterface.agentEvents?.create,
                defaultPerms[PermissionTypes.AGENT_EVENTS]?.[Permissions.CREATE],
                defaults.agentEvents?.create,
              ),
            }
          : {}),
      },
    };

    // Check and add each permission type if needed
    for (const [permType, permissions] of Object.entries(allPermissions)) {
      addPermissionIfNeeded(permType as PermissionTypes, permissions);
    }

    /**
     * Backfill SHARE / SHARE_PUBLIC for permission types that already exist in the DB but are
     * missing these fields — caused by the PR #11283 schema change that added SHARE/SHARE_PUBLIC
     * to PROMPTS and AGENTS (replacing the removed SHARED_GLOBAL field) without a DB migration.
     *
     * This is intentionally kept separate from `addPermissionIfNeeded` to avoid overwriting
     * user-customised share settings when the config uses a boolean (e.g. `agents: true`).
     * Only fields that are literally absent from the existing DB document are backfilled here;
     * any field that is already set keeps its current value.
     */
    type ShareBackfillEntry = [PermissionTypes, Record<string, boolean | undefined>];
    const shareBackfill: ShareBackfillEntry[] = [
      [
        PermissionTypes.PROMPTS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.prompts),
            defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.SHARE],
            promptsDefaultShare,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.prompts),
            defaultPerms[PermissionTypes.PROMPTS]?.[Permissions.SHARE_PUBLIC],
            promptsDefaultPublic,
          ),
        },
      ],
      [
        PermissionTypes.AGENTS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.agents),
            defaultPerms[PermissionTypes.AGENTS]?.[Permissions.SHARE],
            agentsDefaultShare,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.agents),
            defaultPerms[PermissionTypes.AGENTS]?.[Permissions.SHARE_PUBLIC],
            agentsDefaultPublic,
          ),
        },
      ],
      [
        PermissionTypes.MCP_SERVERS,
        {
          [Permissions.SHARE]: getPermissionValue(
            loadedInterface.mcpServers?.share,
            defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.SHARE],
            defaults.mcpServers?.share,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            loadedInterface.mcpServers?.public,
            defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.SHARE_PUBLIC],
            defaults.mcpServers?.public,
          ),
        },
      ],
      [
        PermissionTypes.REMOTE_AGENTS,
        {
          [Permissions.SHARE]: getPermissionValue(
            loadedInterface.remoteAgents?.share,
            defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.SHARE],
            defaults.remoteAgents?.share,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            loadedInterface.remoteAgents?.public,
            defaultPerms[PermissionTypes.REMOTE_AGENTS]?.[Permissions.SHARE_PUBLIC],
            defaults.remoteAgents?.public,
          ),
        },
      ],
      [
        PermissionTypes.SKILLS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.skills),
            defaultPerms[PermissionTypes.SKILLS]?.[Permissions.SHARE],
            skillsDefaultShare,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.skills),
            defaultPerms[PermissionTypes.SKILLS]?.[Permissions.SHARE_PUBLIC],
            skillsDefaultPublic,
          ),
        },
      ],
      [
        PermissionTypes.ARTIFACTS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.artifacts),
            defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.SHARE],
            artifactsDefaultShare,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.artifacts),
            defaultPerms[PermissionTypes.ARTIFACTS]?.[Permissions.SHARE_PUBLIC],
            artifactsDefaultPublic,
          ),
        },
      ],
      [
        PermissionTypes.PROJECTS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.projects),
            defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.SHARE],
            getConfigShare(defaults.projects),
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.projects),
            defaultPerms[PermissionTypes.PROJECTS]?.[Permissions.SHARE_PUBLIC],
            getConfigPublic(defaults.projects),
          ),
        },
      ],
      [
        PermissionTypes.MARKETPLACE,
        {
          [Permissions.PUBLISH]: getPermissionValue(
            loadedInterface.marketplace?.publish,
            defaultPerms[PermissionTypes.MARKETPLACE]?.[Permissions.PUBLISH],
            defaults.marketplace?.publish,
          ),
        },
      ],
      [
        PermissionTypes.SHARED_LINKS,
        {
          [Permissions.SHARE]: getPermissionValue(
            getConfigShare(loadedInterface.sharedLinks),
            defaultPerms[PermissionTypes.SHARED_LINKS]?.[Permissions.SHARE],
            sharedLinksDefaultShare,
          ),
          [Permissions.SHARE_PUBLIC]: getPermissionValue(
            getConfigPublic(loadedInterface.sharedLinks),
            defaultPerms[PermissionTypes.SHARED_LINKS]?.[Permissions.SHARE_PUBLIC],
            sharedLinksDefaultPublic,
          ),
        },
      ],
    ];

    for (const [permType, shareDefaults] of shareBackfill) {
      const existingPerms = existingPermissions?.[permType];
      // Skip permission types that don't exist yet — addPermissionIfNeeded already handles those
      if (!existingPerms) {
        continue;
      }

      const missingFields: Record<string, boolean | undefined> = {};
      for (const [field, value] of Object.entries(shareDefaults)) {
        if (
          value !== undefined &&
          existingPerms[field] === undefined &&
          // Don't clobber a value already queued by addPermissionIfNeeded (e.g. explicit config)
          permissionsToUpdate[permType as PermissionTypes]?.[field] === undefined
        ) {
          missingFields[field] = value;
        }
      }

      if (Object.keys(missingFields).length > 0) {
        logger.debug(
          `Role '${roleName}': Backfilling missing share fields for '${permType}': ${Object.keys(missingFields).join(', ')}`,
        );
        // Merge into any update already queued by addPermissionIfNeeded, or create a new entry
        permissionsToUpdate[permType] = { ...permissionsToUpdate[permType], ...missingFields };
      }
    }

    /**
     * One-time migration: correct MCP_SERVERS.CREATE for USER role.
     * Before the explicit roleDefaults fix, Zod schema defaults resolved CREATE to true
     * for all roles. ADMIN should keep CREATE: true, but USER should have CREATE: false
     * unless explicitly configured otherwise in librechat.yaml. It runs on the first start
     * without an explicit `interface.mcpServers.create` and is then recorded on the role
     * (below, after the write), so a later grant through the roles API survives restarts.
     */
    let mcpCreateMigration: Pick<MigrationOptions, 'expected'> | undefined;
    const mcpCreateExplicit =
      typeof interfaceConfig?.mcpServers === 'object' && 'create' in interfaceConfig.mcpServers;
    if (
      migrate &&
      roleName === SystemRoles.USER &&
      existingRole &&
      !existingRole.migrations?.includes(MCP_CREATE_MIGRATION) &&
      !mcpCreateExplicit &&
      defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.CREATE] === false
    ) {
      mcpCreateMigration = {};
      if (existingPermissions?.[PermissionTypes.MCP_SERVERS]?.[Permissions.CREATE] === true) {
        logger.debug(
          `Role '${roleName}': Migrating MCP_SERVERS.CREATE from true to false (Zod default correction)`,
        );
        permissionsToUpdate[PermissionTypes.MCP_SERVERS] = {
          ...permissionsToUpdate[PermissionTypes.MCP_SERVERS],
          [Permissions.CREATE]: false,
        };
        mcpCreateMigration.expected = {
          [PermissionTypes.MCP_SERVERS]: { [Permissions.CREATE]: false },
        };
      }
    }

    /**
     * Backfill MCP_SERVERS.CONFIGURE_OBO for existing roles that pre-date the permission.
     * The MCP_SERVERS permission type already exists on these role docs, so the
     * `addPermissionIfNeeded` block above does not re-seed it. Only fill in the field
     * when it is literally absent — never overwrite an admin-set value.
     */
    {
      const existingMcpPerms = existingPermissions?.[PermissionTypes.MCP_SERVERS];
      const oboExplicit =
        typeof interfaceConfig?.mcpServers === 'object' &&
        'configureObo' in interfaceConfig.mcpServers;
      const alreadyQueued =
        permissionsToUpdate[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO] !== undefined;
      if (
        existingMcpPerms &&
        existingMcpPerms[Permissions.CONFIGURE_OBO] === undefined &&
        !oboExplicit &&
        !alreadyQueued
      ) {
        const backfillValue =
          defaultPerms[PermissionTypes.MCP_SERVERS]?.[Permissions.CONFIGURE_OBO];
        if (backfillValue !== undefined) {
          logger.debug(
            `Role '${roleName}': Backfilling MCP_SERVERS.CONFIGURE_OBO=${backfillValue}`,
          );
          permissionsToUpdate[PermissionTypes.MCP_SERVERS] = {
            ...permissionsToUpdate[PermissionTypes.MCP_SERVERS],
            [Permissions.CONFIGURE_OBO]: backfillValue,
          };
        }
      }
    }

    /**
     * An explicit `shareGroups` (or, without it, `share`) in librechat.yaml sets SHARE_GROUPS.
     * A role stored before SHARE_GROUPS existed inherits its SHARE (`initializeRoles`, and
     * `getShareScopes` for roles it does not seed), so what it could share is unchanged.
     */
    for (const type of SHARE_SCOPE_TYPES) {
      const section =
        type === PermissionTypes.PLUGINS ? undefined : interfaceConfig?.[shareSections[type]];
      const configured =
        typeof section === 'object' && section != null
          ? (section.shareGroups ?? section.share)
          : undefined;
      const queued = permissionsToUpdate[type];
      if (
        configured === undefined ||
        (!queued && existingPermissions?.[type]?.[Permissions.SHARE_GROUPS] === configured)
      ) {
        continue;
      }
      permissionsToUpdate[type] = { ...queued, [Permissions.SHARE_GROUPS]: configured };
    }

    const effectivePermissions: RolePermissions = { ...existingPermissions };
    for (const type of Object.values(PermissionTypes)) {
      if (permissionsToUpdate[type]) {
        effectivePermissions[type] = {
          ...existingPermissions?.[type],
          ...permissionsToUpdate[type],
        };
      }
    }
    const conflicts = getSharingConflicts(effectivePermissions);
    if (conflicts.length > 0) {
      logger.warn(
        `Role '${roleName}': sharing scopes are on without the people picker lookup they need, ` +
          `so they cannot be used until it is on: ${conflicts
            .map(
              ({ permissionType, scope, lookup }) => `${permissionType} ${scope} needs ${lookup}`,
            )
            .join('; ')}`,
      );
    }

    const webSearchUse =
      permissionsToUpdate[PermissionTypes.WEB_SEARCH]?.[Permissions.USE] ??
      existingPermissions?.[PermissionTypes.WEB_SEARCH]?.[Permissions.USE];
    if (webSearchUse === false) {
      webSearchDeniedRoles.push(roleName);
    }

    // Update permissions if any need updating
    if (Object.keys(permissionsToUpdate).length > 0) {
      await updateAccessPermissions(roleName, permissionsToUpdate, existingRole);
      if (recordAuditEntry && getPartitionRole) {
        await recordRoleSync(recordAuditEntry, getPartitionRole, roleName, existingPermissions);
      }
    }

    if (mcpCreateMigration && markRoleMigration) {
      await recordMigration(markRoleMigration, roleName, MCP_CREATE_MIGRATION, {
        id: existingRole?._id != null ? String(existingRole._id) : undefined,
        expected: mcpCreateMigration.expected,
      });
    }
  }

  warnNativeWebSearchDenied(
    appConfig,
    webSearchDeniedRoles,
    hasExplicitConfig(interfaceConfig, PermissionTypes.WEB_SEARCH),
  );
}

/** Sets the given flags of one permission type, each by its own path; rejects when it fails. */
type SetRolePermissions = (
  roleName: string,
  permissionType: string,
  flags: Record<string, boolean>,
  options?: { id?: string },
) => Promise<IRole | null>;

/**
 * `updateInterfacePermissions` over the deployment's base config as currently loaded, in the
 * system context startup seeds in, for a caller that reloads librechat.yaml after startup.
 *
 * Startup writes through `updateAccessPermissions`, which replaces a role's whole permissions map
 * with the one it read and logs a failed write instead of rejecting. A reload runs while admins
 * edit roles, so it writes each flag by its own path instead (`setRolePermissions`): an edit to
 * another flag between the read and the write is kept, and a write that fails or finds no role
 * rejects, once every write settled, so the caller can report the reload as failed. It skips the
 * startup corrections (`migrate: false`), which would rewrite values the file does not name.
 */
export function createInterfacePermissionSync(
  deps: {
    getRoleByName: GetRoleByName;
    getAppConfig: (options: { baseOnly: true }) => Promise<AppConfig>;
    setRolePermissions: SetRolePermissions;
  } & RoleSyncAudit,
): () => Promise<void> {
  const { getAppConfig, setRolePermissions, ...roles } = deps;
  const updateAccessPermissions: InterfacePermissionDeps['updateAccessPermissions'] = async (
    roleName,
    update,
    role,
  ) => {
    const id = role?._id != null ? String(role._id) : undefined;
    const writes = Object.entries(update).map(async ([type, fields]) => {
      const flags: Record<string, boolean> = {};
      for (const [flag, value] of Object.entries(fields ?? {})) {
        if (value !== undefined) {
          flags[flag] = value;
        }
      }
      if (Object.keys(flags).length === 0) {
        return;
      }
      if (!(await setRolePermissions(roleName, type, flags, { id }))) {
        throw new Error(`Role '${roleName}' was not found while applying '${type}'`);
      }
    });
    /** Every write settles before a failure is reported, so none lands after a retry. */
    const results = await Promise.allSettled(writes);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) {
      throw failed.reason;
    }
  };
  return () =>
    runAsSystem(async () => {
      const appConfig = await getAppConfig({ baseOnly: true });
      await updateInterfacePermissions({
        ...roles,
        appConfig,
        migrate: false,
        updateAccessPermissions,
      });
    });
}
