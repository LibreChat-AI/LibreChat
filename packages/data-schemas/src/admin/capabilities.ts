import { ResourceType } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';

// ---------------------------------------------------------------------------
// System Capabilities
// ---------------------------------------------------------------------------

/**
 * The canonical set of base system capabilities.
 *
 * These are used by the admin panel and LibreChat API to gate access to
 * admin features. Config-section-derived capabilities (e.g.
 * `manage:configs:endpoints`) are built on top of these where the
 * configSchema is available.
 */
export const SystemCapabilities = {
  ACCESS_ADMIN: 'access:admin',
  READ_USERS: 'read:users',
  MANAGE_USERS: 'manage:users',
  READ_GROUPS: 'read:groups',
  MANAGE_GROUPS: 'manage:groups',
  READ_ROLES: 'read:roles',
  MANAGE_ROLES: 'manage:roles',
  READ_CONFIGS: 'read:configs',
  MANAGE_CONFIGS: 'manage:configs',
  ASSIGN_CONFIGS: 'assign:configs',
  READ_USAGE: 'read:usage',
  READ_INSIGHTS: 'read:insights',
  READ_AGENTS: 'read:agents',
  MANAGE_AGENTS: 'manage:agents',
  MANAGE_MCP_SERVERS: 'manage:mcpservers',
  /** Enrolls and revokes deployment-owned Code API workers. */
  MANAGE_CODE_ENVIRONMENTS: 'manage:code_environments',
  READ_PROMPTS: 'read:prompts',
  MANAGE_PROMPTS: 'manage:prompts',
  READ_SKILLS: 'read:skills',
  MANAGE_SKILLS: 'manage:skills',
  /**
   * Lists, archives and deletes any artifact of the library and manages who it is shared
   * with. It does not open content: that always needs a grant on the artifact itself.
   */
  MANAGE_ARTIFACTS: 'manage:artifacts',
  /**
   * Reaches a chat project's record and life cycle: who owns it, who it is shared with, handing
   * it over and deleting it. It never opens instructions, files or chats, and never changes who
   * has access, so a holder cannot let themselves in.
   */
  MANAGE_PROJECTS: 'manage:projects',
  /** Reaches every plugin people added: reading, updating, sharing and removing it. */
  MANAGE_PLUGINS: 'manage:plugins',
  READ_SHARED_LINKS: 'read:sharedlinks',
  MANAGE_SHARED_LINKS: 'manage:sharedlinks',
  /** Reserved — not yet enforced by any middleware. */
  /**
   * Required to list, view, and CSV-export the SystemGrant audit log. Append-only
   * by design, so there is no MANAGE counterpart — modifying historical entries
   * would defeat the forensic guarantee.
   */
  READ_AUDIT_LOG: 'read:audit_log',
  /**
   * Setting agent events up: the provider installs connected to a tenant, and the dead letters
   * of the agent trigger queue. Connecting or removing an install decides which accounts can
   * start runs, and a delivery carries its owner's identity, so requeueing one runs an agent
   * as that user: reading and acting are granted separately.
   */
  READ_EVENTS: 'read:events',
  MANAGE_EVENTS: 'manage:events',
  /**
   * Moderating Marketplace v2: approving, rejecting, promoting and taking down listings, and
   * managing any listing's sharing. Granted per tenant in the capability editor.
   */
  MANAGE_MARKETPLACE: 'manage:marketplace',
} as const;

/** Base capabilities derived from the SystemCapabilities constant. */
export type BaseSystemCapability = (typeof SystemCapabilities)[keyof typeof SystemCapabilities];

/** Principal types that can receive config overrides. */
export type ConfigAssignTarget = 'user' | 'group' | 'role';

/** Top-level keys of the configSchema from librechat.yaml. */
export type ConfigSection = string & keyof TCustomConfig;

/** Section-level config capabilities derived from configSchema keys. */
type ConfigSectionCapability = `manage:configs:${ConfigSection}` | `read:configs:${ConfigSection}`;

/** Principal-scoped config assignment capabilities. */
type ConfigAssignCapability = `assign:configs:${ConfigAssignTarget}`;

/**
 * Union of all valid capability strings:
 * - Base capabilities from SystemCapabilities
 * - Section-level config capabilities (manage:configs:<section>, read:configs:<section>)
 * - Config assignment capabilities (assign:configs:<user|group|role>)
 */
export type SystemCapability =
  | BaseSystemCapability
  | ConfigSectionCapability
  | ConfigAssignCapability;

/** UI grouping of capabilities for the admin panel's capability editor. */
export type CapabilityCategory = {
  key: string;
  labelKey: string;
  capabilities: BaseSystemCapability[];
};

/**
 * Capabilities that are implied by holding a broader capability.
 * e.g. `MANAGE_USERS` implies `READ_USERS`.
 */
export const CapabilityImplications: Partial<Record<BaseSystemCapability, BaseSystemCapability[]>> =
  {
    [SystemCapabilities.MANAGE_USERS]: [SystemCapabilities.READ_USERS],
    [SystemCapabilities.MANAGE_GROUPS]: [SystemCapabilities.READ_GROUPS],
    [SystemCapabilities.MANAGE_ROLES]: [SystemCapabilities.READ_ROLES],
    [SystemCapabilities.MANAGE_CONFIGS]: [SystemCapabilities.READ_CONFIGS],
    [SystemCapabilities.MANAGE_AGENTS]: [SystemCapabilities.READ_AGENTS],
    [SystemCapabilities.MANAGE_PROMPTS]: [SystemCapabilities.READ_PROMPTS],
    [SystemCapabilities.MANAGE_SKILLS]: [SystemCapabilities.READ_SKILLS],
    [SystemCapabilities.MANAGE_SHARED_LINKS]: [SystemCapabilities.READ_SHARED_LINKS],
    [SystemCapabilities.MANAGE_EVENTS]: [SystemCapabilities.READ_EVENTS],
  };

// ---------------------------------------------------------------------------
// Capability validation
// ---------------------------------------------------------------------------

const baseCapabilitySet = new Set<string>(Object.values(SystemCapabilities));
const sectionCapPattern = /^(?:manage|read):configs:\w+$/;
const assignCapPattern = /^assign:configs:(?:user|group|role)$/;

/**
 * Runtime validator for the full `SystemCapability` union:
 * base capabilities, section-level config capabilities, and config assignment capabilities.
 */
export function isValidCapability(value: string): value is SystemCapability {
  return (
    baseCapabilitySet.has(value) || sectionCapPattern.test(value) || assignCapPattern.test(value)
  );
}

// ---------------------------------------------------------------------------
// Capability utility functions
// ---------------------------------------------------------------------------

/** Reverse map: for a given read capability, which manage capabilities imply it? */
const impliedByMap: Record<string, string[]> = {};
for (const [manage, reads] of Object.entries(CapabilityImplications)) {
  for (const read of reads as string[]) {
    if (!impliedByMap[read]) {
      impliedByMap[read] = [];
    }
    impliedByMap[read].push(manage);
  }
}

/**
 * Check whether a set of held capabilities satisfies a required capability,
 * accounting for the manage→read implication hierarchy.
 */
export function hasImpliedCapability(held: string[], required: string): boolean {
  if (held.includes(required)) {
    return true;
  }
  const impliers = impliedByMap[required];
  if (impliers) {
    for (const cap of impliers) {
      if (held.includes(cap)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Given a set of directly-held capabilities, compute the full set including
 * all implied capabilities.
 */
export function expandImplications(directCaps: string[]): string[] {
  const expanded = new Set(directCaps);
  for (const cap of directCaps) {
    const implied = CapabilityImplications[cap as BaseSystemCapability];
    if (implied) {
      for (const imp of implied) {
        expanded.add(imp);
      }
    }
  }
  return Array.from(expanded);
}

// ---------------------------------------------------------------------------
// Resource & config capability mappings
// ---------------------------------------------------------------------------

/**
 * Maps each ACL ResourceType to the SystemCapability that grants
 * unrestricted management access. Typed as `Record<ResourceType, …>`
 * so adding a new ResourceType variant causes a compile error until a
 * capability is assigned here.
 */
export const ResourceCapabilityMap: Record<ResourceType, SystemCapability> = {
  [ResourceType.AGENT]: SystemCapabilities.MANAGE_AGENTS,
  [ResourceType.CODE_ENVIRONMENT]: SystemCapabilities.MANAGE_CODE_ENVIRONMENTS,
  [ResourceType.PROMPTGROUP]: SystemCapabilities.MANAGE_PROMPTS,
  [ResourceType.MCPSERVER]: SystemCapabilities.MANAGE_MCP_SERVERS,
  [ResourceType.REMOTE_AGENT]: SystemCapabilities.MANAGE_AGENTS,
  [ResourceType.SKILL]: SystemCapabilities.MANAGE_SKILLS,
  [ResourceType.ARTIFACT]: SystemCapabilities.MANAGE_ARTIFACTS,
  [ResourceType.PROJECT]: SystemCapabilities.MANAGE_PROJECTS,
  [ResourceType.PLUGIN]: SystemCapabilities.MANAGE_PLUGINS,
  [ResourceType.SHARED_LINK]: SystemCapabilities.MANAGE_SHARED_LINKS,
  [ResourceType.SLACK_BOT]: SystemCapabilities.MANAGE_AGENTS,
  [ResourceType.EVENT_CONNECTION]: SystemCapabilities.MANAGE_EVENTS,
  [ResourceType.LISTING]: SystemCapabilities.MANAGE_MARKETPLACE,
};

/**
 * Derives a section-level config management capability from a configSchema key.
 * @example configCapability('endpoints') → 'manage:configs:endpoints'
 *
 * TODO: Section-level config capabilities are scaffolded but not yet active.
 * To activate delegated config management:
 *  1. Expose POST/DELETE /api/admin/grants endpoints (wiring grantCapability/revokeCapability)
 *  2. Seed section-specific grants for delegated admin roles via those endpoints
 *  3. Guard config write handlers with hasConfigCapability(user, section)
 */
export function configCapability(section: ConfigSection): `manage:configs:${ConfigSection}` {
  return `manage:configs:${section}`;
}

/**
 * Derives a section-level config read capability from a configSchema key.
 * @example readConfigCapability('endpoints') → 'read:configs:endpoints'
 */
export function readConfigCapability(section: ConfigSection): `read:configs:${ConfigSection}` {
  return `read:configs:${section}`;
}

// ---------------------------------------------------------------------------
// Reserved principal IDs
// ---------------------------------------------------------------------------

/** Reserved principalId for the DB base config (overrides YAML defaults). */
export const BASE_CONFIG_PRINCIPAL_ID = '__base__';

/** Pre-defined UI categories for grouping capabilities in the admin panel. */
export const CAPABILITY_CATEGORIES: CapabilityCategory[] = [
  {
    key: 'users',
    labelKey: 'com_cap_cat_users',
    capabilities: [SystemCapabilities.MANAGE_USERS, SystemCapabilities.READ_USERS],
  },
  {
    key: 'groups',
    labelKey: 'com_cap_cat_groups',
    capabilities: [SystemCapabilities.MANAGE_GROUPS, SystemCapabilities.READ_GROUPS],
  },
  {
    key: 'roles',
    labelKey: 'com_cap_cat_roles',
    capabilities: [SystemCapabilities.MANAGE_ROLES, SystemCapabilities.READ_ROLES],
  },
  {
    key: 'config',
    labelKey: 'com_cap_cat_config',
    capabilities: [
      SystemCapabilities.MANAGE_CONFIGS,
      SystemCapabilities.READ_CONFIGS,
      SystemCapabilities.ASSIGN_CONFIGS,
    ],
  },
  {
    key: 'content',
    labelKey: 'com_cap_cat_content',
    capabilities: [
      SystemCapabilities.MANAGE_AGENTS,
      SystemCapabilities.READ_AGENTS,
      SystemCapabilities.MANAGE_PROMPTS,
      SystemCapabilities.READ_PROMPTS,
      SystemCapabilities.MANAGE_SKILLS,
      SystemCapabilities.READ_SKILLS,
      SystemCapabilities.MANAGE_ARTIFACTS,
      SystemCapabilities.MANAGE_PROJECTS,
      SystemCapabilities.MANAGE_PLUGINS,
      SystemCapabilities.MANAGE_MCP_SERVERS,
      SystemCapabilities.MANAGE_CODE_ENVIRONMENTS,
      SystemCapabilities.MANAGE_SHARED_LINKS,
      SystemCapabilities.READ_SHARED_LINKS,
      SystemCapabilities.MANAGE_MARKETPLACE,
    ],
  },
  {
    key: 'system',
    labelKey: 'com_cap_cat_system',
    capabilities: [
      SystemCapabilities.ACCESS_ADMIN,
      SystemCapabilities.READ_USAGE,
      SystemCapabilities.READ_INSIGHTS,
      SystemCapabilities.READ_AUDIT_LOG,
      SystemCapabilities.MANAGE_EVENTS,
      SystemCapabilities.READ_EVENTS,
    ],
  },
];
