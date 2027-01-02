import { z } from 'zod';
import type { ZodError } from 'zod';
import type { TEndpointsConfig, TModelsConfig, TConfig } from './types';
import {
  MAX_SUBAGENTS,
  MAX_SUBAGENTS_CEILING,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_CHAT_PROJECT_FILES,
  MAX_CHAT_PROJECT_FILES_CEILING,
  MAX_SHARED_CHAT_PROJECTS,
  MAX_SHARED_CHAT_PROJECTS_CEILING,
  MAX_CHAT_PROJECTS_PER_USER_CEILING,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH_CEILING,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH_CEILING,
  DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
} from './limits';
import {
  EModelEndpoint,
  eModelEndpointSchema,
  isRetiredEndpoint,
  omitRetiredEndpointKeys,
  isAgentsEndpoint,
  eReasoningEffortSchema,
  eReasoningParameterFormatSchema,
  eReasoningResponseKeySchema,
  localizedStringSchema,
  tConversationSchema,
} from './schemas';
import {
  filtersConfigSchema,
  outputProtectionSchema,
  MAX_PII_CUSTOM_REGEX_CHARACTERS,
  MAX_PII_CUSTOM_REGEX_INSTRUCTIONS,
  MAX_PII_PATTERN_ID_LENGTH,
  MAX_PII_PATTERN_LABEL_LENGTH,
  MAX_PII_PATTERNS_PER_SOURCE,
  MAX_PII_PATTERN_LENGTH,
} from './filters';
import {
  REFILL_INTERVAL_UNITS,
  BALANCE_DISPLAY_MODES,
  BALANCE_REFILL_MODES,
  MIN_BALANCE_RESERVATION_TTL_MS,
  DEFAULT_BALANCE_RESERVATION_TTL_MS,
  parseRefillAnchor,
} from './balance';
import {
  skillLearningModes,
  SKILL_BODY_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from './types/skills';
import { INTEGRATION_SCOPES_MAX, INTEGRATION_SCOPE_MAX_LENGTH } from './types/integrations';
import { runGrantResourceBindingSchema } from './types/runGrant';
import { connectionKinds } from './types/connections';
import { partialWithoutDefaults } from './zod';

export const tenantIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[-a-zA-Z0-9_.]+$/, 'must be a valid tenant id without whitespace')
  .refine((tenantId) => tenantId !== '__SYSTEM__', 'system tenant is not allowed');

export const AGENT_BACKGROUND_COMPLETION_RESULT_MAX_CHARS_DEFAULT = 24 * 1024;
export const AGENT_BACKGROUND_COMPLETION_RESULT_MAX_CHARS_HARD_MAX = 64 * 1024;
/** Coalesces a conversation's ready background results into one wake-up turn. */
export const AGENT_BACKGROUND_COMPLETION_RECEIPT_BATCHING_DEFAULT: boolean = true;
export const AGENT_COMPLETION_SETTLE_MS_DEFAULT = 10_000;
export const AGENT_COMPLETION_SETTLE_MS_MAX = 30_000;
export const AGENT_BACKGROUND_SHUTDOWN_INTERRUPT_GRACE_MS_DEFAULT = 5_000;
/** Longest `check_background_task` `wait_s` hold; the model-facing schema advertises the same bound. */
export const AGENT_BACKGROUND_MAX_WAIT_MS_DEFAULT = 300_000;
/** Longest an agents API run waits for its background tasks once its model has answered. */
export const AGENT_BACKGROUND_RUN_END_WAIT_MS_DEFAULT = 600_000;
export const AGENT_BACKGROUND_RUN_END_WAIT_MS_MAX = 1_800_000;
export const DEFAULT_SKILL_DELETION_BATCH_SIZE = 100;
import {
  DEFAULT_MCP_APP_CSP_LIMITS,
  resolveMCPAppCspLimits,
  type MCPAppCspLimits,
} from './mcp/csp';
import {
  CODE_ENVIRONMENT_DECISION_VERSION,
  CODE_ENVIRONMENT_MOVE_VERSION,
  CODE_ENVIRONMENT_TRANSITION_VERSION,
  CODE_WORKSPACE_RECOVERY_VERSION,
  CODE_WORKSPACE_INHERITANCE_VERSION,
  MAX_AGENT_CODE_ENVIRONMENT_CHOICES,
  REPOSITORY_INSTRUCTION_FILES,
  REPOSITORY_INSTRUCTION_MAX_BYTES,
} from './code/workspace';
import { ComponentTypes, SettingTypes, OptionTypes } from './generate';
import { STATEFUL_CODE_ENVIRONMENTS } from './stateful-code';
import { specsConfigSchema, TSpecsConfig } from './models';
import { fileConfigSchema, supportedMimeTypesSchema } from './file-config';
import { clientLimitsSchema } from './clientLimits';
import type { TClientLimits } from './clientLimits';
import {
  PULL_REQUEST_PROVIDERS,
  PULL_REQUEST_BATCH_VERSION,
  PULL_REQUEST_BATCH_TIMEOUT_MAX_SECONDS,
} from './types/pullRequest';
import type { PullRequestProvider } from './types/pullRequest';
import { isActionTool } from './types/tools';
import { apiBaseUrl } from './api-endpoints';
import { FileSources } from './types/files';
import { MCPServersSchema } from './mcp';
import { marketplaceConfigSchema } from './marketplace';
export {
  MAX_SUBAGENTS,
  MAX_SUBAGENTS_CEILING,
  getMaxSubagents,
  setMaxSubagents,
  MAX_GRAPH_SUBAGENT_MEMBERS,
  MAX_CHAT_PROJECT_NAME_LENGTH,
  MAX_SHARED_CHAT_PROJECTS,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  DEFAULT_RETAINED_ANSWER_TOKENS,
  DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_CHAT_PROJECT_FILES,
  MAX_CHAT_PROJECT_FILES_CEILING,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH_CEILING,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH_CEILING,
} from './limits';

/** Legacy mark-unread writers remove this catch-up watermark too. */
export const UNSEEN_REPLY_WATERMARK = '1970-01-01T00:00:00.000Z' as const;

export const defaultSocialLogins = [
  'google',
  'facebook',
  'openid',
  'github',
  'discord',
  'saml',
  'apple',
];

export const TWO_FACTOR_ENROLLMENT_REQUIRED_CODE = 'TWO_FACTOR_ENROLLMENT_REQUIRED' as const;
/** A password reset changed the password but could not retire every earlier credential. */
export const CREDENTIAL_RETIREMENT_INCOMPLETE_CODE = 'CREDENTIAL_RETIREMENT_INCOMPLETE' as const;
/** A password reset refused the link itself (invalid or expired), as opposed to failing on its way. */
export const INVALID_RESET_TOKEN_CODE = 'INVALID_RESET_TOKEN' as const;

/** The first account was refused because the server is still preparing its database; retryable. */
export const REGISTRATION_NOT_READY_CODE = 'REGISTRATION_NOT_READY' as const;

/** A write was refused because the deployment requires terms acceptance the user has not given. */
export const TERMS_NOT_ACCEPTED_CODE = 'terms_not_accepted' as const;

/** A federated record was refused a password login, so the only way in is its identity provider. */
export const TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE =
  'TWO_FACTOR_FEDERATED_LOGIN_BLOCKED' as const;

/** A sign-in that waited for its two-factor code is over: too late, used, or begun elsewhere. */
export const TWO_FACTOR_SIGN_IN_EXPIRED_CODE = 'TWO_FACTOR_SIGN_IN_EXPIRED' as const;

/** A password login was refused because email login is disabled (`ALLOW_EMAIL_LOGIN=false`). */
export const EMAIL_LOGIN_DISABLED_CODE = 'EMAIL_LOGIN_DISABLED' as const;

export const AUTH_SESSION_CHECK_UNAVAILABLE = 'AUTH_SESSION_CHECK_UNAVAILABLE' as const;

const TWO_FACTOR_POLICY_PROVIDERS = new Set(['local', 'ldap']);

export function isTwoFactorPolicyProvider(provider: string | null | undefined): boolean {
  return provider == null || TWO_FACTOR_POLICY_PROVIDERS.has(provider);
}

/** How long a started social login may take to return to its callback before its `state` expires. */
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** How long the receipt of a confirmed session handoff, with its link to the copied chat, is kept. */
export const DEFAULT_HANDOFF_RECEIPT_DAYS = 7;

/** Sections only librechat.yaml sets: no config document, Base included, can change or remove
 * them. `turnstile` stays here until the server verifies Turnstile tokens: until then a stored
 * site key adds no protection, and a wrong one locks users out of sign-in and registration. */
export const BASE_ONLY_CONFIG_SECTIONS = [
  'envDestinations',
  'filters',
  'mcpAppSandbox',
  'outputProtection',
  'sessionHandoff',
  'sessionHandoffReceiptDays',
  'turnstile',
] as const;
/** Sections that may be stored in the tenant's base config document but must
 * not be overridden or tombstoned by role, group, or user config documents. */
export const BASE_PRINCIPAL_CONFIG_SECTIONS = ['langfuse', 'marketplace'] as const;
/** Fields inside overridable sections that only the operator's YAML sets: a role, group, user
 * or tenant config document can neither change nor remove them. The pull request provider and
 * host decide where the deployment's token is sent, the OAuth app which credentials users grant
 * and which environment secret is sent with them, and the shared cache's slot count where every
 * replica looks for a shared answer. Vertex AI always authenticates with the deployment's service
 * account: its key file (a path, inline JSON or a URL the server fetches) and its region, which
 * is part of the API host, stay librechat.yaml's. Google's `baseURL` decides where `GOOGLE_KEY`,
 * user-provided Google keys, and operator headers are sent, so it stays librechat.yaml's too.
 * The admin catalog's model-list lifetime is one value for the whole deployment, which
 * `GET /api/admin/config/meta` reports. */
export const BASE_ONLY_CONFIG_PATHS = [
  'endpoints.agents.sdkRuntimes',
  // Opens an address of the deployment to other systems, with one set of limits for all of it.
  'endpoints.agents.remoteApi.a2a',
  'endpoints.agents.pullRequests.provider',
  'endpoints.agents.pullRequests.host',
  'endpoints.agents.pullRequests.oauth',
  'endpoints.agents.pullRequests.sharedCacheSlots',
  'endpoints.anthropic.vertex.serviceKeyFile',
  'endpoints.anthropic.vertex.region',
  'endpoints.google.baseURL',
  'endpoints.catalogModelsTtlMs',
  'marketplace.enabled',
  // Only the deployment operator can exempt private destinations from outbound checks.
  'actions.allowedAddresses',
  'mcpSettings.allowedAddresses',
  'webSearch.allowedAddresses',
  'speech.tts.allowedAddresses',
  'speech.stt.allowedAddresses',
  'endpoints.allowedAddresses',
  'ocr.allowedAddresses',
] as const;
/** Fields the server derives from another librechat.yaml field, which no config document writes:
 * the merge leaves a document's value or tombstone there out and derives them itself, and writes
 * skip them (`derived_path`). `vertexConfig` is what `endpoints.anthropic.vertex` resolves to,
 * its service key file included, which the Anthropic client loads (a path, inline JSON or a URL
 * it fetches). Each is both an override path and an AppConfig path: its section keeps its name. */
export const DERIVED_CONFIG_PATHS = ['endpoints.anthropic.vertexConfig'] as const;

/** How often one MCP tool call may ask the person something before it fails. */
export const DEFAULT_MCP_QUESTION_ROUNDS = 5;
export const DEFAULT_MCP_OPEN_CALLS = 5;
export const DEFAULT_MCP_QUESTION_RESULT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MCP_QUESTION_WAIT_MS = 10 * 60_000;

/** How long the admin config catalog reuses a scope's model lists unless
 * `endpoints.catalogModelsTtlMs` sets it: the two minutes a provider's model list is cached for. */
export const DEFAULT_CATALOG_MODELS_TTL_MS = 120_000;

/**
 * Why a deployment-only path is set in librechat.yaml only:
 * - `startup`: read once when the server starts, so a stored value would never apply.
 * - `operator`: an operator boundary (signed access, rate limits, permission leases, code
 *   modules, which tools load, the limits and telemetry every browser is sent, list filter
 *   bounds, cleanup concurrency), read from librechat.yaml itself.
 * - `unused`: nothing reads it any more.
 */
export type DeploymentOnlyConfigReason = 'startup' | 'operator' | 'unused';

/**
 * Paths of overridable sections that only librechat.yaml sets, as YAML key paths. No config
 * document, Base included, stores them: admin writes skip them, and the merge keeps
 * librechat.yaml's value. Unlike `BASE_ONLY_CONFIG_PATHS`, their readers never took a value from
 * the merged config (apart from the tool filters, which only gated `ask_user_question` there), so
 * a stored override had no effect rather than a dangerous one.
 */
export const DEPLOYMENT_ONLY_CONFIG_PATHS: Readonly<Record<string, DeploymentOnlyConfigReason>> = {
  persistence: 'operator',
  roleCache: 'startup',
  agentPlugins: 'startup',
  configCache: 'operator',
  authorOrderCache: 'operator',
  'telemetry.stackTraceLimit': 'operator',
  'telemetry.rum': 'operator',
  'telemetry.productTracking': 'operator',
  clientLimits: 'operator',
  'fileConfig.pdfPageCount': 'operator',
  'endpoints.agents.responsesToolSchemaLimits': 'operator',
  'fileConfig.remoteDocumentOrigins': 'operator',
  rateLimits: 'operator',
  twoFactor: 'operator',
  cloudfront: 'operator',
  permissions: 'operator',
  audit: 'operator',
  openapi: 'operator',
  conversationList: 'operator',
  conversationImports: 'operator',
  skillDeletion: 'startup',
  'exhibits.sweep': 'startup',
  'exhibits.origin': 'startup',
  'exhibits.uploadConcurrency': 'operator',
  'exhibits.tools.checkStartMs': 'operator',
  passwordHashing: 'startup',
  includedTools: 'operator',
  filteredTools: 'operator',
  'interface.colorModeFromUrl': 'startup',
  'fileConfig.skills.deletionCleanupConcurrency': 'operator',
  'fileConfig.pptxMetafile': 'operator',
  'fileConfig.extractionService': 'operator',
  'fileConfig.imageGeneration.contentCredentials.timestampUrl': 'startup',
  'langfuse.protectedTraces': 'operator',
  'registration.openidDiscovery': 'startup',
  'registration.entraGroupIds': 'startup',
  'registration.bootstrap': 'operator',
  'registration.oauthStateTtlMs': 'startup',
  'server.readiness.checks.redis': 'startup',
  'server.readiness.checks.oidc': 'startup',
  'server.readiness.checks.database': 'startup',
  'server.readiness.silentMs': 'startup',
  'server.streams': 'startup',
  'registration.samlPendingRequests': 'startup',
  'endpoints.agents.avatarRefresh': 'operator',
  'endpoints.agents.sessionReadBudgets': 'operator',
  'endpoints.agents.sessionRunBudget': 'operator',
  'endpoints.agents.signInRenewal': 'operator',
  'endpoints.agents.subagentActivity': 'startup',
  'endpoints.agents.liveAnswer': 'operator',
  'endpoints.agents.eventDriven': 'startup',
  'endpoints.agents.host': 'startup',
  'endpoints.agents.events': 'operator',
  integrations: 'operator',
  'endpoints.agents.channels.slackApp': 'operator',
  'endpoints.agents.channels.discord': 'operator',
  'endpoints.agents.backgroundTasks.shutdownInterruptGraceMs': 'startup',
  'endpoints.agents.backgroundTasks.completionSettleMs': 'startup',
  'endpoints.agents.backgroundTasks.completionResultBatchSize': 'startup',
  'endpoints.agents.backgroundTasks.completionReceiptBatching': 'startup',
  'endpoints.agents.toolApproval.hooks': 'operator',
  'endpoints.agents.managementApi': 'operator',
  'mcpSettings.programs': 'startup',
  'mcpSettings.oauthFailureRetentionMs': 'startup',
  'mcpSettings.catalogRecovery.maxStateEntries': 'startup',
  'mcpSettings.catalogRecovery.maxDetachedDiscoveries': 'startup',
  'mcpSettings.catalogRecovery.authorizationFenceRetryIntervalMs': 'startup',
  'mcpSettings.catalogRecovery.authorizationFenceRetryBatchSize': 'startup',
  cache: 'unused',
};

export const excludedKeys = new Set([
  'conversationId',
  'agentEventBinding',
  'agentEventActor',
  'agentEventActorCleanup',
  'agentEventActorSuspension',
  'agentEventActorReconciliations',
  'agentEventActorEpoch',
  'agentEventActorLegacyTurn',
  'subagentThread',
  'title',
  'titleSetByUser',
  'titleRevision',
  'iconURL',
  'greeting',
  'endpoint',
  'endpointType',
  'createdAt',
  'updatedAt',
  'expiredAt',
  'isTemporary',
  'messages',
  'isArchived',
  'pinned',
  'archivedAt',
  'tags',
  'user',
  '__v',
  '_id',
  'tools',
  'model',
  'files',
  'spec',
  'disableParams',
  'chatProjectId',
  'lastResponseAt',
  'lastResponseMessageId',
  'lastResponseIsManual',
  'isMarkedUnread',
  'lastSeenAt',
]);

export enum SettingsViews {
  default = 'default',
  advanced = 'advanced',
}

/**
 * `allowedAddresses` is an SSRF exemption list scoped to private IP space.
 * Validate at config-load time:
 *  - Reject URLs, paths, CIDR ranges, bare host/IP forms, and whitespace.
 *  - Require `host:port` or `[ipv6]:port` entries so an exemption is scoped
 *    to one service port instead of every port on a private host.
 *  - Reject IPv4 literals that fall outside the private/loopback/link-local
 *    ranges. Public IPs are never SSRF targets, so listing one has no
 *    defensive purpose and must not silently grant trust.
 *  - Hostnames pass through; their resolved IP is checked at runtime by
 *    `resolveHostnameSSRF` and only a private resolved IP is meaningful.
 *
 * Mirrors a minimal subset of `isPrivateIP` from `@librechat/api` to avoid a
 * circular package dependency. The runtime helper is the authoritative check;
 * this refinement is a UX guardrail.
 */
function isPrivateIPv4Literal(value: string): boolean {
  const match = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) {
    return false;
  }
  const [a, b, c, d] = match.slice(1).map(Number) as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // RFC 5736 IETF protocol assignments
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure platform services
  if (a >= 224) return true; // multicast/reserved
  return false;
}

/**
 * Mirrors `hasPrivateEmbeddedIPv4` in `@librechat/api`'s ip helpers: 6to4, NAT64, and Teredo
 * carry an IPv4 address inside the IPv6 one, and the runtime guard blocks those when the
 * embedded address is private. Kept in sync so an operator can exempt what the runtime blocks.
 */
function hasPrivateEmbeddedIPv4Literal(value: string): boolean {
  const is6to4 = value.startsWith('2002:');
  const isNat64 = value.startsWith('64:ff9b::');
  const isTeredo = value.startsWith('2001::');
  if (!is6to4 && !isNat64 && !isTeredo) {
    return false;
  }

  const segments = value.split(':').filter((segment) => segment !== '');
  const pair = is6to4 ? segments.slice(1, 3) : segments.slice(-2);
  if (pair.length !== 2) {
    return false;
  }

  const hi = parseInt(pair[0], 16);
  const lo = parseInt(pair[1], 16);
  if (isNaN(hi) || isNaN(lo)) {
    return false;
  }

  /** RFC 4380: Teredo stores the external IPv4 as a bitwise complement. */
  const high = isTeredo ? ~hi : hi;
  const low = isTeredo ? ~lo : lo;
  const octets = [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
  return isPrivateIPv4Literal(octets.join('.'));
}

function isPrivateIPv6Literal(value: string): boolean {
  if (!value.includes(':')) return false;
  // Keep canonicalization aligned with the runtime IP classifier.
  try {
    const zoneIndex = value.indexOf('%');
    const address = zoneIndex === -1 ? value : value.slice(0, zoneIndex);
    value = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  if (value === '::1' || value === '::') return true;
  if (value.startsWith('fc') || value.startsWith('fd')) return true; // fc00::/7
  // fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  const firstHextet = value.split(':', 1)[0];
  if (/^[0-9a-f]{1,4}$/.test(firstHextet ?? '')) {
    const hextet = parseInt(firstHextet, 16);
    const scope = hextet & 0xffc0;
    if (scope === 0xfe80 || scope === 0xfec0 || (hextet & 0xff00) === 0xff00) return true;
  }
  // IPv4-compatible, mapped, and RFC 2765 translated forms.
  const mappedMatch = value.match(/^(?:::ffff:(?:0:)?|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedMatch) {
    const hi = parseInt(mappedMatch[1], 16);
    const lo = parseInt(mappedMatch[2], 16);
    return isPrivateIPv4Literal(
      [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.'),
    );
  }
  return hasPrivateEmbeddedIPv4Literal(value);
}

/**
 * Mirrors the allowedAddresses parser in `@librechat/api`'s auth helpers.
 * Kept as a local copy because the data-provider package cannot import from
 * `@librechat/api` without creating a circular dependency. Keep the two
 * implementations in sync.
 */
function normalizePort(port: unknown): string {
  if (typeof port !== 'string' && typeof port !== 'number') return '';
  const portString = String(port).trim();
  if (!/^\d+$/.test(portString)) return '';
  const parsed = Number(portString);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return '';
  return String(parsed);
}

function parseAllowedAddressEntry(entry: string): { address: string; port: string } | null {
  const trimmed = entry.toLowerCase().trim();
  const bracketedIPv6 = trimmed.match(/^\[([^\]]+)\]:(\d+)$/);
  const hostPort = bracketedIPv6 ? null : trimmed.match(/^([^:]+):(\d+)$/);
  const address = (bracketedIPv6?.[1] ?? hostPort?.[1] ?? '').replace(/^\[|\]$/g, '');
  const port = normalizePort(bracketedIPv6?.[2] ?? hostPort?.[2] ?? '');
  if (!address || !port) return null;
  return { address, port };
}

/**
 * Why an `allowedAddresses` entry is refused, as the `reason` param of its validation issue:
 * - `empty`: the entry is empty or only whitespace.
 * - `format`: a URL, path, CIDR range or whitespace instead of a `host:port` pair.
 * - `missing_port`: no valid port (`localhost`, `10.0.0.5`).
 * - `public_ip`: an IP literal outside private, loopback and link-local space.
 */
export type AllowedAddressIssue = 'empty' | 'format' | 'missing_port' | 'public_ip';

const ALLOWED_ADDRESS_ISSUE_MESSAGES: Readonly<Record<AllowedAddressIssue, string>> = {
  empty: 'allowedAddresses entries must be non-empty',
  format:
    'allowedAddresses entries must be host:port pairs — no URLs, paths, CIDR ranges, or whitespace',
  missing_port:
    'allowedAddresses entries must include a port, for example localhost:11434 or [::1]:11434',
  public_ip:
    'allowedAddresses is scoped to private IP space — public IP literals are not permitted (use hostname:port if it resolves to a private IP)',
};

/**
 * The first rule an `allowedAddresses` entry fails, checked in the order above, or `null` for an
 * entry the schema accepts. A hostname passes: its resolved IP is checked at runtime.
 */
export function getAllowedAddressEntryIssue(entry: string): AllowedAddressIssue | null {
  if (entry.trim().length === 0) {
    return 'empty';
  }
  if (entry.includes('://') || entry.includes('/') || /\s/.test(entry)) {
    return 'format';
  }
  const parsed = parseAllowedAddressEntry(entry);
  if (!parsed) {
    return 'missing_port';
  }
  const { address } = parsed;
  const isIPv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(address);
  if (!isIPv4 && !address.includes(':')) {
    return null;
  }
  const isPrivate = isIPv4 ? isPrivateIPv4Literal(address) : isPrivateIPv6Literal(address);
  return isPrivate ? null : 'public_ip';
}

/** One issue per refused entry, with its message and `params.reason`. */
const allowedAddressEntrySchema = z.string().superRefine((entry, ctx) => {
  const reason = getAllowedAddressEntryIssue(entry);
  if (reason) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: ALLOWED_ADDRESS_ISSUE_MESSAGES[reason],
      params: { reason },
    });
  }
});

export const allowedAddressesSchema = z.array(allowedAddressEntrySchema).optional();

/** Storage backend strategies only — use for config fields that set where files are stored. */
const FILE_STORAGE_BACKENDS = [
  FileSources.local,
  FileSources.firebase,
  FileSources.s3,
  FileSources.azure_blob,
  FileSources.cloudfront,
] as const satisfies ReadonlyArray<FileSources>;

export const fileStorageSchema = z.enum(FILE_STORAGE_BACKENDS);

export type FileStorage = z.infer<typeof fileStorageSchema>;

export const fileStrategiesSchema = z
  .object({
    default: fileStorageSchema.optional(),
    avatar: fileStorageSchema.optional(),
    image: fileStorageSchema.optional(),
    document: fileStorageSchema.optional(),
    skills: fileStorageSchema.optional(),
  })
  .optional();

const cloudfrontSigningSchema = z.enum(['none', 'cookies', 'url']);

export const cloudfrontConfigSchema = z
  .object({
    domain: z.string().url(),
    distributionId: z.string().optional(),
    invalidateOnDelete: z.boolean().default(false),
    imageSigning: cloudfrontSigningSchema.default('none'),
    urlExpiry: z.number().positive().default(3600),
    cookieExpiry: z.number().positive().max(604800).default(1800),
    cookieDomain: z
      .string()
      .min(1)
      .refine((d) => d.startsWith('.'), {
        message: 'cookieDomain must start with a dot (e.g., ".example.com") to apply to subdomains',
      })
      .optional(),
    storageRegion: z.string().min(1).optional(),
    includeRegionInPath: z.boolean().default(false),
    requireSignedAccess: z.boolean().default(false),
  })
  .refine((data) => !data.invalidateOnDelete || !!data.distributionId, {
    message: 'distributionId is required when invalidateOnDelete is true',
    path: ['distributionId'],
  })
  .refine((data) => data.imageSigning !== 'cookies' || !!data.cookieDomain, {
    message:
      'cookieDomain is required when imageSigning is "cookies" (e.g., ".example.com" for API at api.example.com and CDN at cdn.example.com)',
    path: ['cookieDomain'],
  })
  .refine((data) => !data.requireSignedAccess || data.imageSigning === 'cookies', {
    message:
      'cloudfront.requireSignedAccess=true requires cloudfront.imageSigning="cookies" (signed URL mode is not yet implemented)',
    path: ['requireSignedAccess'],
  })
  .optional();

export type CloudFrontConfig = z.infer<typeof cloudfrontConfigSchema>;

const skillSyncIdentifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, {
    message:
      'must start with a letter or digit and contain only letters, digits, underscores, or hyphens',
  });

export const SKILL_SYNC_MIN_INTERVAL_MINUTES = 5;
export const SKILL_SYNC_MAX_INTERVAL_MINUTES = Math.floor(2147483647 / 60_000);
export const SKILL_SYNC_DEFAULT_DISCOVERY_DEPTH = 2;
export const SKILL_SYNC_MAX_DISCOVERY_DEPTH = 10;
export const DEFAULT_GITHUB_SKILL_SYNC_API_URL = 'https://api.github.com';

const SKILL_SYNC_API_URL_MAX_LENGTH = 2048;

function hasInvalidUrlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code === 127 || char === '\\') {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes a GitHub skill sync API base URL. Enforces `https://`
 * with no embedded credentials, query string, or fragment, and strips trailing
 * slashes so endpoint paths can be appended cleanly.
 */
export function normalizeSkillSyncGitHubApiUrl(value: string): string | null {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > SKILL_SYNC_API_URL_MAX_LENGTH ||
    !/^https:\/\//i.test(trimmed) ||
    hasInvalidUrlCharacter(trimmed) ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return null;
  }
  const authority = trimmed.slice('https://'.length).split('/', 1)[0];
  if (!authority || authority.includes('@')) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.origin === 'null' ||
      url.username ||
      url.password ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      return null;
    }
    const normalizedPath = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

const skillSyncGitHubApiUrlSchema = z
  .string()
  .trim()
  .max(SKILL_SYNC_API_URL_MAX_LENGTH)
  .refine((value) => normalizeSkillSyncGitHubApiUrl(value) !== null, {
    message: 'must be an https:// base URL without credentials, query parameters, or fragments',
  })
  .transform((value) => normalizeSkillSyncGitHubApiUrl(value) as string);

const skillSyncGitHubOwnerSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/, {
    message: 'must be a valid GitHub owner name',
  });

const skillSyncGitHubRepoSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9._-]+$/, {
    message: 'must be a valid GitHub repository name',
  });

const invalidGitRefChars = new Set(['~', '^', ':', '?', '*', '[']);

function hasInvalidGitRefCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code === 127 || invalidGitRefChars.has(char)) {
      return true;
    }
  }
  return false;
}

const skillSyncGitHubRefSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.startsWith('/') && !value.endsWith('/'), {
    message: 'must not start or end with a slash',
  })
  .refine((value) => !value.includes('..') && !value.includes('//') && !value.includes('\\'), {
    message: 'must not contain traversal segments, empty path segments, or backslashes',
  })
  .refine((value) => !value.includes('@{') && value !== '@', {
    message: 'must not contain invalid Git ref syntax',
  })
  .refine((value) => !value.endsWith('.'), {
    message: 'must not end with a dot',
  })
  .refine((value) => !hasInvalidGitRefCharacter(value), {
    message: 'must not contain invalid Git ref characters',
  })
  .refine(
    (value) =>
      value
        .split('/')
        .every((segment) => segment && !segment.startsWith('.') && !segment.endsWith('.lock')),
    {
      message: 'must contain valid Git ref path segments',
    },
  );

const skillSyncPathSchema = z
  .string()
  .max(500)
  .refine((value) => value.trim().length > 0, { message: 'must not be empty' })
  .transform((value) => {
    const trimmed = value.trim().replace(/^\/+|\/+$/g, '');
    return trimmed === '.' ? '' : trimmed;
  })
  .refine((value) => !value.includes('\\') && !value.includes('..'), {
    message: 'must not contain traversal segments or backslashes',
  })
  .refine((value) => value === '' || /^[a-zA-Z0-9._\-/]+$/.test(value), {
    message: 'must contain only letters, digits, dots, underscores, hyphens, and slashes',
  })
  .refine(
    (value) =>
      value === '' || value.split('/').every((segment) => segment.length > 0 && segment !== '.'),
    {
      message: 'must not contain empty or dot path segments',
    },
  );

const skillSyncTokenReferenceSchema = z
  .string()
  .trim()
  .regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/, {
    message: 'must be an environment variable reference like ${GITHUB_SKILLS_TOKEN}',
  });

/**
 * Tenant that owns the skills mirrored from a source. When set, the sync runner
 * executes that source's database writes inside the tenant's async context so
 * synced skills are created, listed, and shared within the tenant under strict
 * tenant isolation. Mirrors the request tenant-id contract: no reserved system id.
 */
const skillSyncTenantIdSchema = z
  .string()
  .max(128)
  .refine((value) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value), {
    message: 'must be a valid tenant id',
  })
  .refine((value) => value !== '__SYSTEM__', {
    message: 'must not be the reserved system tenant id',
  });

/** `owner/name`, or `owner/*` for every repository of one owner; never a bare `*`. */
const pullRequestRepositorySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,18}\/(?:[A-Za-z0-9_.-]+|\*)$/, {
    message: 'must be owner/name or owner/*, or a nested group path such as group/sub/name',
  })
  .refine((value) => value.split('/').every((segment) => segment !== '.' && segment !== '..'), {
    message: 'must not contain dot segments',
  });

/** A GitHub host name, optionally with a port: `github.com`, an Enterprise Server host such as
 *  `github.example.com`, or a data residency tenant such as `acme.ghe.com`. Never a URL. */
const pullRequestHostSchema = z
  .string()
  .trim()
  .max(253)
  .regex(/^(?=[a-z0-9])[a-z0-9.-]*[a-z0-9](?::[0-9]{1,5})?$/i, {
    message: 'must be a host name like github.example.com, without a scheme or path',
  })
  .refine(
    (value) => {
      const port = value.split(':')[1];
      return port == null || (Number(port) >= 1 && Number(port) <= 65535);
    },
    { message: 'must use a port from 1 to 65535' },
  );

const pullRequestTokenReferenceSchema = z
  .string()
  .trim()
  .regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/, {
    message: 'must be an environment variable reference like ${GITHUB_PULL_REQUEST_TOKEN}',
  });

/** `${NAME}`: the environment variable holding a GitHub App credential, never the value itself. */
const agentEventReferenceSchema = z
  .string()
  .trim()
  .regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/, {
    message: 'must be an environment variable reference like ${GITHUB_APP_WEBHOOK_SECRET}',
  });

export const skillSyncGitHubSourceSchema = z
  .object({
    id: skillSyncIdentifierSchema,
    apiUrl: skillSyncGitHubApiUrlSchema.optional(),
    owner: skillSyncGitHubOwnerSchema,
    repo: skillSyncGitHubRepoSchema,
    ref: skillSyncGitHubRefSchema.default('main'),
    paths: z.array(skillSyncPathSchema).min(1),
    skillDiscoveryDepth: z.number().int().min(0).max(SKILL_SYNC_MAX_DISCOVERY_DEPTH).optional(),
    credentialKey: skillSyncIdentifierSchema.optional(),
    token: skillSyncTokenReferenceSchema.optional(),
    tenantId: skillSyncTenantIdSchema.optional(),
    /** Omit or set true to ensure public viewer access; false leaves sharing to admins. */
    sharePublicly: z.boolean().optional(),
    /** Folder audiences; unmatched skills retain administrator-managed sharing. */
    sharingRules: z
      .array(
        z
          .object({
            paths: z
              .array(
                skillSyncPathSchema.refine((root) => root.length > 0, {
                  message: 'Sharing paths must name a folder',
                }),
              )
              .min(1),
            groups: z
              .array(z.string().trim().min(1))
              .refine((groups) => new Set(groups).size === groups.length, {
                message: 'Group names must be unique within a sharing rule',
              }),
          })
          .strict(),
      )
      .optional(),
  })
  .superRefine((source, ctx) => {
    if (source.sharingRules !== undefined) {
      if (source.sharePublicly !== false) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sharingRules'],
          message: 'Sharing rules require sharePublicly: false',
        });
      }
      const roots = source.sharingRules.flatMap((rule) => rule.paths);
      for (let i = 0; i < roots.length; i++) {
        if (
          roots
            .slice(i + 1)
            .some(
              (other) =>
                other === roots[i] ||
                other.startsWith(`${roots[i]}/`) ||
                roots[i].startsWith(`${other}/`),
            )
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['sharingRules'],
            message: 'Sharing rule paths must not overlap',
          });
          break;
        }
      }
    }
    if (!source.credentialKey && !source.token) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['credentialKey'],
        message: 'Either credentialKey or token is required',
      });
    }
    if (source.credentialKey && source.token) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['token'],
        message: 'Use either credentialKey or token, not both',
      });
    }
  });

export const skillSyncConfigSchema = z
  .object({
    github: z
      .object({
        enabled: z.boolean().default(false),
        intervalMinutes: z
          .number()
          .int()
          .min(SKILL_SYNC_MIN_INTERVAL_MINUTES)
          .max(SKILL_SYNC_MAX_INTERVAL_MINUTES)
          .default(60),
        runOnStartup: z.boolean().default(false),
        sources: z.array(skillSyncGitHubSourceSchema).default([]),
      })
      .superRefine((github, ctx) => {
        if (github.enabled && github.sources.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['sources'],
            message: 'At least one GitHub source is required when skill sync is enabled',
          });
        }
        const seen = new Set<string>();
        for (const source of github.sources) {
          if (seen.has(source.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['sources'],
              message: `Duplicate GitHub skill sync source id "${source.id}"`,
            });
          }
          seen.add(source.id);
        }
      })
      .optional(),
  })
  .optional();

export type SkillSyncConfig = z.infer<typeof skillSyncConfigSchema>;
export type SkillSyncGitHubSourceConfig = z.infer<typeof skillSyncGitHubSourceSchema>;

// Helper type to extract the shape of the Zod object schema
type SchemaShape<T> = T extends z.ZodObject<infer U> ? U : never;

// Helper type to determine the default value or undefined based on whether the field has a default
type DefaultValue<T> =
  T extends z.ZodDefault<infer Inner>
    ? z.output<Inner>
    : T extends z.ZodPrefault<infer Inner>
      ? z.input<Inner>
      : undefined;

// Extract default values or undefined from the schema shape
type ExtractDefaults<T> = {
  [P in keyof T]: DefaultValue<T[P]>;
};

export type SchemaDefaults<T> = ExtractDefaults<SchemaShape<T>>;

export type TConfigDefaults = SchemaDefaults<typeof configSchema>;

export function getSchemaDefaults<Schema extends z.ZodObject>(
  schema: Schema,
): ExtractDefaults<SchemaShape<Schema>> {
  const shape = schema.shape;
  const entries = Object.entries(shape).map(([key, value]) => {
    if (value instanceof z.ZodDefault || value instanceof z.ZodPrefault) {
      return [key, value.def.defaultValue];
    }
    return [key, undefined];
  });

  // Create the object with the right types
  return Object.fromEntries(entries) as ExtractDefaults<SchemaShape<Schema>>;
}

/**
 * Declares whether an agent's model reads images. `false` makes an agent on that model get a
 * short text note in place of each image (other agents in a chain or handoff still get the
 * image); `true` overrides a less specific `false`. Precedence, first declaration wins: the
 * agent builder's "Text-only model" switch, the agent's model spec, the model's entry in its
 * endpoint's models list, then the endpoint. Nothing declared sends images as before.
 */
const visionSchema = z.boolean().optional();

export const modelConfigSchema = z
  .object({
    /** Only explicitly declared Standard PAYG deployments support GPT-5.6 cache markers. */
    deploymentType: z.enum(['standard', 'provisioned']).optional(),
    deploymentName: z.string().optional(),
    version: z.string().optional(),
    /**
     * The `reasoning_effort` values this deployment accepts. A deployment name does not identify
     * its model, so the composer offers an effort control only for a deployment declaring these.
     */
    reasoningEfforts: z.array(eReasoningEffortSchema).min(1).optional(),
    vision: visionSchema,
  })
  .or(z.boolean());

export type TAzureModelConfig = z.infer<typeof modelConfigSchema>;

const paramValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(paramValueSchema),
    z.record(z.string(), paramValueSchema),
  ]),
);

/** Validates addParams while keeping web_search aligned with current runtime boolean handling. */
const addParamsSchema: z.ZodType<Record<string, unknown>> = z
  .record(z.string(), paramValueSchema)
  .superRefine((params, ctx) => {
    if (params.web_search === undefined || typeof params.web_search === 'boolean') {
      return;
    }

    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['web_search'],
      message: '`web_search` must be a boolean in addParams',
    });
  });

export const azureBaseSchema = z.object({
  apiKey: z.string(),
  serverless: z.boolean().optional(),
  instanceName: z.string().optional(),
  deploymentName: z.string().optional(),
  addParams: addParamsSchema.optional(),
  dropParams: z.array(z.string()).optional(),
  version: z.string().optional(),
  baseURL: z.string().optional(),
  additionalHeaders: z.record(z.string(), z.string()).optional(),
});

export type TAzureBaseSchema = z.infer<typeof azureBaseSchema>;

export const azureGroupSchema = z
  .object({
    group: z.string(),
    models: z.record(z.string(), modelConfigSchema),
  })
  .required()
  .extend({
    /**
     * Masked preview of the group's `apiKey`, set by the admin config API when it stores the key
     * encrypted. Read-only: writes to it are rejected.
     */
    apiKeyPreview: z.string().optional(),
  })
  .and(azureBaseSchema);

export const azureGroupConfigsSchema = z.array(azureGroupSchema).min(1);
export type TAzureGroup = z.infer<typeof azureGroupSchema>;
export type TAzureGroups = z.infer<typeof azureGroupConfigsSchema>;
export type TAzureModelMapSchema = {
  // deploymentName?: string;
  // version?: string;
  group: string;
};

export type TAzureModelGroupMap = Record<string, TAzureModelMapSchema | undefined>;
export type TAzureGroupMap = Record<
  string,
  (TAzureBaseSchema & { models: Record<string, TAzureModelConfig | undefined> }) | undefined
>;

export type TValidatedAzureConfig = {
  modelNames: string[];
  groupMap: TAzureGroupMap;
  modelGroupMap: TAzureModelGroupMap;
};

export type TAzureConfigValidationResult = TValidatedAzureConfig & {
  isValid: boolean;
  errors: (ZodError | string)[];
};

export enum AgentCapabilities {
  hide_sequential_outputs = 'hide_sequential_outputs',
  programmatic_tools = 'programmatic_tools',
  end_after_tools = 'end_after_tools',
  deferred_tools = 'deferred_tools',
  execute_code = 'execute_code',
  stateful_code_sessions = 'stateful_code_sessions',
  file_search = 'file_search',
  web_search = 'web_search',
  artifacts = 'artifacts',
  subagents = 'subagents',
  subagent_graphs = 'subagent_graphs',
  actions = 'actions',
  context = 'context',
  skills = 'skills',
  memory = 'memory',
  ask_user_question = 'ask_user_question',
  tools = 'tools',
  /** @deprecated Retained for legacy configuration. Chain authoring is retired. */
  chain = 'chain',
  ocr = 'ocr',
  run_in_background = 'run_in_background',
  tool_intents = 'tool_intents',
  /** Agent Builder tools; off unless listed in `endpoints.agents.capabilities`. Read-only
   * unless `endpoints.agents.builder` lists write operations. */
  agent_builder = 'agent_builder',
  /** Tools for the artifact library; off unless listed in `endpoints.agents.capabilities`. Also
   * needs `exhibits.enabled` and `exhibits.origin.url`. */
  artifact_tools = 'artifact_tools',
  /** Tools that create, list and cancel schedules from a chat; off unless listed in
   * `endpoints.agents.capabilities`. Limits: `endpoints.agents.schedule`. */
  schedule = 'schedule',
  /** Tools that have a chat follow things outside it, such as a pull request; off unless listed
   * in `endpoints.agents.capabilities`. Also needs `endpoints.agents.events`. Limits:
   * `endpoints.agents.subscribe`. */
  subscribe = 'subscribe',
  /** Lets an agent's editors save secrets that its commands use without reading them. Without it,
   * none is saved or used. Limits: `endpoints.agents.secrets`. */
  secrets = 'secrets',
  /** Tells agents how to draw small visuals inside an answer, such as a chart or a flow. Without it
   * none is told; a visual that is already in a chat is still drawn. */
  visuals = 'visuals',
  /** Lets agents draw a visual of their own as a small page with scripts, where no kind of
   * `visuals` fits; off unless listed in `endpoints.agents.capabilities`. It runs on the address of
   * artifacts, so it also needs `exhibits.origin.url`. Without either, a visual like this that is
   * already in a chat is shown in words. Limits: `visuals.custom`. */
  custom_visuals = 'custom_visuals',
}

/**
 * Model settings an admin can give the small calls beside a reply: titles, activity labels, phase
 * summaries and reasoning labels. A fixed list: which model runs, where, and with which
 * credentials is never set here, and an unknown or misspelled name is refused.
 */
export const sideCallModelParametersSchema = tConversationSchema
  .pick({
    temperature: true,
    top_p: true,
    topP: true,
    topK: true,
    frequency_penalty: true,
    presence_penalty: true,
    stop: true,
    max_tokens: true,
    maxTokens: true,
    maxOutputTokens: true,
    reasoning_effort: true,
    verbosity: true,
    useResponsesApi: true,
    effort: true,
    thinking: true,
    thinkingBudget: true,
    thinkingLevel: true,
  })
  .strict();

export type TSideCallModelParameters = z.infer<typeof sideCallModelParametersSchema>;

export const baseEndpointSchema = z.object({
  /**
   * Milliseconds between visible streamed chunks. Agents SDK-backed
   * providers (openAI, custom, anthropic, google, bedrock, agents) smooth
   * adaptively at 25ms by default; set to override the cadence, 0 to
   * disable smoothing. The Ollama path instead sleeps
   * this long per provider chunk (default 1ms), with no adaptive smoothing.
   */
  streamRate: z.number().min(0).optional(),
  baseURL: z.string().optional(),
  /**
   * Custom request headers forwarded to the provider on every request. Values
   * support the same placeholder resolution as custom endpoints — env vars
   * (`${VAR}`), user fields (`{{LIBRECHAT_USER_*}}`), and request-body fields
   * (`{{LIBRECHAT_BODY_CONVERSATIONID}}`). Primarily for routing built-in
   * providers through an AI gateway / reverse proxy that consumes metadata
   * headers (provider-native request shaping is preserved).
   */
  headers: z.record(z.string(), z.string()).optional(),
  titlePrompt: z.string().optional(),
  titleModel: z.string().optional(),
  /**
   * Model settings for title calls. Ignored when a higher config level names the title model or
   * endpoint, since they were written for a different model.
   */
  titleModelParameters: sideCallModelParametersSchema.optional(),
  titleConvo: z.boolean().optional(),
  titleMethod: z
    .union([z.literal('completion'), z.literal('functions'), z.literal('structured')])
    .optional(),
  titleEndpoint: z.string().optional(),
  titlePromptTemplate: z.string().optional(),
  /**
   * When conversation titles are generated. `immediate` (default) generates the
   * title as soon as the request is made, in parallel with the response, from the
   * user's first message. `final` defers generation until the full response
   * completes (legacy behavior).
   */
  titleTiming: z.union([z.literal('immediate'), z.literal('final')]).optional(),
  /**
   * Agent activity groups: collapse each contiguous block of reasoning and
   * tool calls under a generated one-line header. Mirrors the title options
   * above — `activityLabel` enables it (like `titleConvo`), the rest tune
   * the fast model that writes the label.
   *
   * NOTE: fields added here reach `endpoints.all` automatically (that schema
   * is `baseEndpointSchema.omit({ baseURL })`), but NOT Azure — see the
   * enumerated `.pick()` in `azureEndpointSchema` below.
   */
  activityLabel: z.boolean().optional(),
  /** Model used to write activity labels. Defaults to `titleModel`, then the agent's model. */
  activityModel: z.string().optional(),
  /**
   * Model settings for activity labels. Labels that run on `titleModel` default to its settings.
   * As with `titleModelParameters`, the settings of every label are ignored when a higher config
   * level names the model or endpoint that the label runs on.
   */
  activityModelParameters: sideCallModelParametersSchema.optional(),
  /** Endpoint whose credentials the label model runs on. Defaults to the agent's endpoint. */
  activityEndpoint: z.string().optional(),
  /** Overrides the system prompt used to write activity labels. */
  activityPrompt: z.string().optional(),
  /** Cost cap: maximum labels generated per run. Default 20. */
  activityMaxPerRun: z.number().int().positive().optional(),
  /** Per-entry truncation of tool input/output in the label prompt. Default 600. */
  activityCharLimit: z.number().int().positive().optional(),
  /** Generates one parent summary for each run phase containing 2+ activities. */
  activityPhaseLabel: z.boolean().optional(),
  /** Model used for phase summaries. Defaults to activityModel, titleModel, then the run model. */
  activityPhaseModel: z.string().optional(),
  /**
   * Model settings for phase summaries. Defaults to `activityModelParameters` unless phase
   * summaries name their own model or endpoint.
   */
  activityPhaseModelParameters: sideCallModelParametersSchema.optional(),
  /** Endpoint whose credentials the phase summary model uses. Defaults to activityEndpoint. */
  activityPhaseEndpoint: z.string().optional(),
  /** Overrides the dedicated phase-summary system prompt. */
  activityPhasePrompt: z.string().optional(),
  /** Cost cap: maximum phase summaries generated per run. Default 5. */
  activityPhaseMaxPerRun: z.number().int().positive().optional(),
  /** Generates a live orientation label for sufficiently long top-level response reasoning. */
  reasoningLabel: z.boolean().optional(),
  /** Model used for reasoning labels. Defaults to activityModel, titleModel, then run model. */
  reasoningLabelModel: z.string().optional(),
  /**
   * Model settings for reasoning labels. Defaults to `activityModelParameters` unless reasoning
   * labels name their own model or endpoint.
   */
  reasoningLabelModelParameters: sideCallModelParametersSchema.optional(),
  /** Endpoint receiving the bounded visible-reasoning snapshot. Defaults to activityEndpoint. */
  reasoningLabelEndpoint: z.string().optional(),
  /** Overrides the dedicated reasoning-label system prompt. */
  reasoningLabelPrompt: z.string().optional(),
  /** Characters required before the first reasoning label. Default 500. */
  reasoningLabelMinChars: z.number().int().positive().optional(),
  /** New characters required between streaming revisions. Default 400. */
  reasoningLabelUpdateChars: z.number().int().positive().optional(),
  /** Minimum milliseconds between streaming revisions. Default 3000. */
  reasoningLabelUpdateIntervalMs: z.number().int().nonnegative().optional(),
  /** Cost cap: maximum reasoning-label provider calls attempted per run. Default 8. */
  reasoningLabelMaxPerRun: z.number().int().positive().optional(),
  /** Maximum characters allowed in a single tool result before truncation. */
  maxToolResultChars: z.number().positive().optional(),
  /**
   * Longest tool name the provider accepts. A longer name, such as an MCP tool's with its server
   * suffix, is shortened in the request only; LibreChat keeps using the full name. Default 64.
   */
  toolNameMaxLength: z.number().int().min(16).optional(),
  /**
   * Send a deterministic `prompt_cache_key` derived from the agent's stable prefix (instructions,
   * tools, delegation and handoff tools, output format, API mode) on first-party OpenAI and Azure
   * OpenAI, and on xAI's own host (`api.x.ai`, Chat Completions) for a custom endpoint. Ignored
   * elsewhere: a gateway, OpenRouter or other custom endpoint shares the request shape but not the
   * caching contract. Disabled unless set to `true`.
   */
  promptCacheKey: z.boolean().optional(),
  /**
   * What the key partitions by. `user` (default) keeps one cache accounting per user, like the
   * `user` field; `shared` drops the user so everyone running the same agent reuses one prefix, at
   * the cost of shared accounting. Keys never span tenants.
   */
  promptCacheScope: z.union([z.literal('user'), z.literal('shared')]).optional(),
  /**
   * `prompt_cache_retention`. Omit to use the provider's default.
   * `24h` requests up to 24 hours of retention on supported models
   * without an additional cache-write charge.
   */
  promptCacheRetention: z.union([z.literal('in-memory'), z.literal('24h')]).optional(),
});

export type TBaseEndpoint = z.infer<typeof baseEndpointSchema>;

const modelItemSchema = z.union([
  z.string(),
  z.object({
    name: z.string(),
    description: z.string().optional(),
    vision: visionSchema,
  }),
]);

export const bedrockGuardrailConfigSchema = z.object({
  guardrailIdentifier: z.string(),
  guardrailVersion: z.string(),
  trace: z.enum(['enabled', 'disabled', 'enabled_full']).optional(),
  streamProcessingMode: z.enum(['sync', 'async']).optional(),
});

export const bedrockEndpointSchema = baseEndpointSchema.merge(
  z.object({
    availableRegions: z.array(z.string()).optional(),
    models: z.array(modelItemSchema).optional(),
    vision: visionSchema,
    guardrailConfig: bedrockGuardrailConfigSchema.optional(),
    inferenceProfiles: z.record(z.string(), z.string()).optional(),
  }),
);

export const defaultAgentCapabilities = [
  // Commented as requires latest Code Interpreter API
  // AgentCapabilities.programmatic_tools,
  AgentCapabilities.deferred_tools,
  AgentCapabilities.execute_code,
  AgentCapabilities.file_search,
  AgentCapabilities.web_search,
  AgentCapabilities.artifacts,
  AgentCapabilities.subagents,
  AgentCapabilities.actions,
  AgentCapabilities.context,
  AgentCapabilities.skills,
  AgentCapabilities.memory,
  AgentCapabilities.ask_user_question,
  AgentCapabilities.tools,
  AgentCapabilities.ocr,
  AgentCapabilities.secrets,
  AgentCapabilities.visuals,
];

const LOCAL_REMOTE_OIDC_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isRemoteOidcUrlAllowed(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;

    const hostname = url.hostname.toLowerCase();
    return LOCAL_REMOTE_OIDC_HOSTS.has(hostname) || hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

const remoteApiOidcUrlSchema = z
  .string()
  .url()
  .refine(isRemoteOidcUrlAllowed, { message: 'must use https:// unless targeting localhost' });

const remoteApiOidcScopeSchema = z.string().refine((scope) => !scope.includes(','), {
  message: 'scopes must be space-separated',
});

const oidcAccessTokenSchema = z.object({
  enabled: z.boolean().default(false),
  issuer: remoteApiOidcUrlSchema.optional(),
  audience: z.string().min(1).optional(),
  jwksUri: remoteApiOidcUrlSchema.optional(),
});

function validateEnabledOidc(
  oidc: z.infer<typeof oidcAccessTokenSchema>,
  ctx: z.RefinementCtx,
): void {
  if (oidc.enabled === true && !oidc.issuer) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['issuer'],
      message: 'issuer is required when OIDC auth is enabled',
    });
  }
  if (oidc.enabled === true && !oidc.audience) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['audience'],
      message: 'audience is required when OIDC auth is enabled',
    });
  }
}

const remoteApiOidcSchema = oidcAccessTokenSchema
  .extend({
    scope: remoteApiOidcScopeSchema.optional(),
    /**
     * Which kind of token is accepted. Unset: access tokens; a token recognized as an ID token is
     * refused. `access`: only tokens whose `token_use` claim is `access`. `any`: no such check.
     */
    tokenUse: z.enum(['access', 'any']).optional(),
  })
  .superRefine(validateEnabledOidc);

const remoteApiAuthSchema = z.object({
  apiKey: z
    .object({
      enabled: z.boolean().default(true),
    })
    .optional(),
  oidc: remoteApiOidcSchema.optional(),
});

/**
 * Which of the key owner's MCP servers a run started with an API key may use.
 * `owner`: every server the owner can use. `delegated`: only the servers and tools the owner
 * approved for that key and agent. Declaring resources selects delegated mode unless overridden.
 */
const remoteApiIntegrationsSchema = z.object({
  mode: z.enum(['owner', 'delegated']).optional(),
  /** Longest a grant made for a key may last. */
  maxLifetimeHours: z.number().int().min(1).max(8760).optional(),
  /** The servers a key may be granted, each with the recipient the operator vouches for. */
  resources: z.record(z.string(), runGrantResourceBindingSchema).optional(),
});

/** The provider's reasoning a Responses turn keeps, encrypted, for the turns that continue it. */
export const responseReasoningLimitsSchema = z.object({
  /** Days after its turn that reasoning can still be continued from. */
  retentionDays: z.number().int().min(1).max(3650).default(28),
  /** Reasoning items one request may bring back. From a stored conversation, the newest count. */
  maxReplayItems: z.number().int().min(1).max(10_000).default(256),
  /** Total size of those items, encrypted. */
  maxReplayBytes: z.number().int().min(1).max(33_554_432).default(2_048_000),
});
export type ResponseReasoningLimits = z.infer<typeof responseReasoningLimitsSchema>;

/**
 * Offers the agents an API key may use to clients of the A2A protocol. Needs
 * `background.enabled` too, because every task is a background response. Read from
 * librechat.yaml only.
 */
export const a2aServingSchema = z.object({
  enabled: z.boolean().default(false),
  /** Who offers the agents, as their cards say it. */
  provider: z
    .object({ organization: z.string().min(1).max(200), url: z.string().url() })
    .optional(),
  /** Longest text of one message. */
  maxMessageBytes: z.number().int().min(1).max(3_145_728).default(1_048_576),
  /** How long a call that waits for the answer is held before it gets the task as it is. */
  maxWaitMs: z.number().int().min(1_000).max(600_000).default(60_000),
  /** How long one stream stays open. The task goes on, and the client can subscribe again. */
  maxStreamMs: z.number().int().min(1_000).max(86_400_000).default(900_000),
  /** How often the answer so far is written by the run and read by a stream. */
  streamIntervalMs: z.number().int().min(100).max(60_000).default(1_000),
  /** How long a stream may be silent before it sends a keep-alive. */
  keepAliveMs: z.number().int().min(1_000).max(300_000).default(15_000),
  /** Open streams and waiting calls, per server process. */
  maxStreams: z.number().int().min(1).max(100_000).default(200),
  /** The same for one API key. */
  maxStreamsPerKey: z.number().int().min(1).max(100_000).default(20),
});
export type A2AServingConfig = z.infer<typeof a2aServingSchema>;

const remoteApiSchema = z.object({
  auth: remoteApiAuthSchema.optional(),
  integrations: remoteApiIntegrationsSchema.optional(),
  /**
   * Refuse a run when an MCP server its agent selected does not load, as a schedule with
   * `mcpStrict` does. Unset or false, the run goes on without the server and reports it in
   * the response's `mcp` field. An API key's own setting overrides this. Default false.
   */
  mcpStrict: z.boolean().optional(),
  background: z
    .object({
      enabled: z.boolean().default(false),
      acknowledgementTimeoutMs: z.number().int().min(100).max(60_000).default(10_000),
      /** Longest a Stop waits for the output so far to be saved. After it, the run ends without it. */
      stoppedOutputTimeoutMs: z.number().int().min(100).max(30_000).default(2_000),
    })
    .optional(),
  /** The record kept of each run an API key starts: who, when, how it ended, tokens used. */
  runRecords: z
    .object({
      /** Days a run's record is kept after it was last written. */
      retentionDays: z.number().int().min(1).max(3650).default(90),
    })
    .optional(),
  /** See {@link responseReasoningLimitsSchema}. */
  reasoning: responseReasoningLimitsSchema.optional(),
  /** See {@link a2aServingSchema}. */
  a2a: a2aServingSchema.optional(),
});

const managementClientBindingSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    subject: z.string().trim().min(1).max(512).optional(),
    userId: z
      .string()
      .trim()
      .regex(/^[a-f\d]{24}$/i, 'must be a MongoDB ObjectId')
      .transform((userId) => userId.toLowerCase()),
    tenantId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, 'must be a valid tenant id')
      .refine((tenantId) => tenantId !== '__SYSTEM__', 'system tenant is not allowed'),
    enabled: z.boolean().default(true),
    conversationRead: z.boolean().optional(),
  })
  .strict();

const managementApiOidcSchema = oidcAccessTokenSchema
  .extend({
    tokenUse: z.literal('access').optional(),
    requiredScopes: z
      .array(z.string().trim().min(1).max(256).regex(/^\S+$/, 'must be a single scope token'))
      .min(1)
      .max(20)
      .optional(),
  })
  .strict()
  .superRefine((oidc, ctx) => {
    if (oidc.enabled === true && !oidc.issuer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['issuer'],
        message: 'issuer is required when OIDC auth is enabled',
      });
    }
    if (
      oidc.enabled === true &&
      !oidc.audience &&
      (oidc.tokenUse !== 'access' || !oidc.requiredScopes?.length)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['requiredScopes'],
        message:
          'audience or access-token validation with required scopes is required when OIDC auth is enabled',
      });
    }
  });

const managementApiAuthSchema = z
  .object({
    oidc: managementApiOidcSchema,
    clients: z.array(managementClientBindingSchema).max(100).default([]),
  })
  .strict()
  .superRefine((auth, ctx) => {
    if (auth.oidc.enabled === true && auth.clients.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clients'],
        message: 'at least one client binding is required when management auth is enabled',
      });
    }

    const clientIds = new Set<string>();
    for (let index = 0; index < auth.clients.length; index++) {
      const client = auth.clients[index];
      if (clientIds.has(client.clientId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clients', index, 'clientId'],
          message: 'client IDs must be unique',
        });
      }
      clientIds.add(client.clientId);
    }
  });

export const CHANNEL_DELIVERY_PARTS_HARD_MAX = 100;
export const CHANNEL_ARTIFACT_FILES_HARD_MAX = 20;
export const CHANNEL_ARTIFACT_READ_TIMEOUT_HARD_MAX_MS = 60_000;

/**
 * Runs that act for a user who is not there. `automations` covers schedules and event triggers.
 */
export const BACKGROUND_SIGN_IN_RUNS = ['channels', 'automations', 'apiKeys'] as const;
export type BackgroundSignInRun = (typeof BACKGROUND_SIGN_IN_RUNS)[number];

/**
 * Lets a user who signs in with OpenID store a separate sign-in, so runs that act for them can
 * send their own access token. Read from librechat.yaml only.
 */
export const backgroundSignInSchema = z.object({
  enabled: z.boolean().default(false),
  /** Counted from the sign-in; a refresh does not extend it. */
  maxAgeDays: z.number().int().min(1).max(365).default(30),
  /** Counted from the last run that used it, so it must be longer than the gap between two runs:
   *  a weekly schedule fits the default, a monthly one does not. */
  idleDays: z.number().int().min(1).max(365).default(14),
  /** Runs that carry it. `apiKeys` is left out by default, because with `always` it stops every API
   *  key of a user who has not signed in. */
  runs: z.array(z.enum(BACKGROUND_SIGN_IN_RUNS)).default(['channels', 'automations']),
  /** `always` refuses each of these runs without it. `whenNeeded` refuses one only when something
   *  in it asks for the user's token. */
  require: z.enum(['always', 'whenNeeded']).default('always'),
  /** A channel link carries the sign-in only while the chat platform's confirmed email for the
   *  person equals the email of the account they linked. Off, any link carries it. */
  requireEmailMatch: z.boolean().default(false),
});
export type TBackgroundSignInConfig = z.infer<typeof backgroundSignInSchema>;

/** One policy controls installation, ingress and optional Slack effects across gateway replicas. */
const SOCKET_RECONNECT_DELAY_DEFAULT_MS = 5000;
const WORKER_CONCURRENCY_DEFAULT = 16;
export const channelGatewayPolicySchema = z.object({
  transport: z.enum(['socket_mode', 'webhook']),
  nativeSessions: z.boolean(),
  lifecycleReactions: z.boolean(),
  signatureToleranceSeconds: z.number().int().min(1).max(300),
  socketReconnectDelayMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(SOCKET_RECONNECT_DELAY_DEFAULT_MS),
  /**
   * Runs that a gateway bound to one connection works on at once; 1 works on them one by one.
   * Shared workspaces have their own `slackApp.gateway.workerConcurrency`.
   */
  workerConcurrency: z.number().int().min(1).max(64).default(WORKER_CONCURRENCY_DEFAULT),
});
export type ChannelGatewayPolicy = z.infer<typeof channelGatewayPolicySchema>;
export const DEFAULT_CHANNEL_GATEWAY_POLICY: ChannelGatewayPolicy = {
  transport: 'socket_mode',
  nativeSessions: true,
  lifecycleReactions: false,
  signatureToleranceSeconds: 300,
  socketReconnectDelayMs: SOCKET_RECONNECT_DELAY_DEFAULT_MS,
  workerConcurrency: WORKER_CONCURRENCY_DEFAULT,
};
export const CHANNEL_GATEWAY_POLICY_VERSION = 1;
/** `workerConcurrency` keeps its default here: an older server does not send it. */
export const channelGatewayWirePolicySchema = channelGatewayPolicySchema.extend({
  version: z.literal(CHANNEL_GATEWAY_POLICY_VERSION),
  socketReconnectDelayMs: channelGatewayPolicySchema.shape.socketReconnectDelayMs.removeDefault(),
});
export type ChannelGatewayWirePolicy = z.infer<typeof channelGatewayWirePolicySchema>;

/** Storage work per claim transaction; shared by configuration and injected storage defaults. */
export const channelStorageConfigSchema = z.object({
  erasureBatchSize: z.number().int().min(1).max(1000).default(250),
  claimBatchSize: z.number().int().min(1).max(100).default(25),
  maxDeliveryParts: z
    .number()
    .int()
    .min(1)
    .max(CHANNEL_DELIVERY_PARTS_HARD_MAX)
    .default(CHANNEL_DELIVERY_PARTS_HARD_MAX),
  maxMetadataPageSize: z.number().int().min(1).max(100).default(100),
  maxBotManagers: z.number().int().min(1).max(1000).default(50),
  projectionYieldMs: z.number().int().min(100).max(60_000).default(1000),
  maxPriorSummaryRows: z.number().int().min(1).max(10_000).default(1000),
});

export type ChannelStorageConfig = z.infer<typeof channelStorageConfigSchema>;

/** One bounded shared ingress and worker pool, independent of installation count. */
export const sharedSlackGatewayPolicySchema = z.object({
  ingressConcurrency: z.number().int().min(1).max(128).default(32),
  workerConcurrency: z.number().int().min(1).max(32).default(4),
  discoveryBatchSize: z.number().int().min(1).max(100).default(32),
  pollIntervalMs: z.number().int().min(100).max(60_000).default(1000),
});
export type SharedSlackGatewayPolicy = z.infer<typeof sharedSlackGatewayPolicySchema>;
export const sharedSlackGatewayWirePolicySchema = sharedSlackGatewayPolicySchema.extend({
  ingressConcurrency: sharedSlackGatewayPolicySchema.shape.ingressConcurrency.removeDefault(),
  workerConcurrency: sharedSlackGatewayPolicySchema.shape.workerConcurrency.removeDefault(),
  discoveryBatchSize: sharedSlackGatewayPolicySchema.shape.discoveryBatchSize.removeDefault(),
  pollIntervalMs: sharedSlackGatewayPolicySchema.shape.pollIntervalMs.removeDefault(),
});

/** Operator opt-ins for signed interactions, native event ingestion and private approval buttons. */
export const discordChannelConfigSchema = z
  .object({
    ingress: z
      .object({
        workerPollMs: z.number().int().min(100).max(60_000).default(1000),
        maxBodyBytes: z.number().int().min(1024).max(262144).default(65536),
        signatureToleranceSeconds: z.number().int().min(1).max(300).default(300),
        interactionTimeoutMs: z.number().int().min(100).max(2900).default(2200),
        ingressConcurrency: z.number().int().min(1).max(128).default(32),
      })
      .strict()
      .prefault({}),
    edge: z
      .strictObject({
        manifestLifetimeMs: z.number().int().min(1000).max(60_000).default(30_000),
        maxApplications: z.number().int().min(1).max(4096).default(1024),
        /** How long the API answers an unknown application id from memory; 0 turns it off. */
        unknownCacheMs: z.number().int().min(0).max(60_000).default(2000),
        /** Unknown ids remembered at once; reaching it forgets them all. */
        unknownCacheSize: z.number().int().min(1).max(65_536).default(1024),
        /** Least time between the gateway's re-reads of the manifest for an unknown id. */
        rereadIntervalMs: z.number().int().min(100).max(60_000).default(1000),
        /** How long a delivery waits for that re-read; the gateway caps it at half the deadline. */
        rereadWaitMs: z.number().int().min(0).max(2900).default(500),
      })
      .prefault({}),
    pacer: z
      .strictObject({
        invalidThreshold: z.number().int().min(1).max(3).default(3),
        readConcurrency: z.number().int().min(1).max(3).default(3),
        probeDelayMs: z.number().int().min(1000).max(600_000).default(60_000),
        maxProbeDelayMs: z.number().int().min(1000).max(86_400_000).default(3_600_000),
        timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
      })
      .refine((value) => value.probeDelayMs <= value.maxProbeDelayMs)
      .prefault({}),
    worker: z
      .strictObject({
        placement: z.enum(['api', 'external', 'legacy']).default('api'),
        minPollMs: z.number().int().min(20).max(2000).default(100),
        maxPollMs: z.number().int().min(100).max(60_000).default(2000),
        reclaimMs: z.number().int().min(1000).max(300_000).default(30_000),
        streamLength: z.number().int().min(32).max(100_000).default(4096),
        maxPendingSignals: z.number().int().min(1).max(1024).default(64),
        /** Jobs one process works on at once; leases keep each job with a single owner. */
        concurrency: z.number().int().min(1).max(32).default(4),
        /** Failed processing attempts before the member is told the command failed. */
        maxAttempts: z.number().int().min(1).max(50).default(5),
      })
      .refine((value) => value.minPollMs <= value.maxPollMs)
      .prefault({}),
    inbox: z
      .object({
        leaseMs: z.number().int().min(5000).max(120_000).default(30_000),
        receiptFallbackMs: z.number().int().min(100).max(3000).default(1500),
        scanLimit: z.number().int().min(1).max(100).default(20),
        recoveryCooldownMs: z.number().int().min(0).max(60_000).default(1000),
        recoveryScanLimit: z.number().int().min(1).max(1000).default(8),
        clockRefreshMs: z.number().int().min(0).max(30_000).default(30_000),
        /** Drain all old writers before enabling. Changing modes requires a drained interaction lifetime after the last admission attempt. */
        admissionsPerMinute: z
          .strictObject({
            application: z.number().int().min(1).max(100_000),
            actor: z.number().int().min(1).max(100_000),
            channel: z.number().int().min(1).max(100_000),
          })
          .optional(),
        maxPendingPerApplication: z.number().int().min(1).max(100_000).default(1000),
        maxPendingPerActor: z.number().int().min(1).max(1000).default(5),
        maxPendingPerChannel: z.number().int().min(1).max(100_000).default(100),
        retentionMs: z.number().int().min(900_000).max(604_800_000).default(86_400_000),
      })
      .strict()
      .prefault({}),
    enabled: z.boolean().default(false),
    requestTimeoutMs: z.number().int().min(1000).max(30_000).default(10_000),
    maxResponseBytes: z.number().int().min(1024).max(16_777_216).default(4_194_304),
    managementPageSize: z.number().int().min(1).max(100).default(50),
    personalLookupConcurrency: z.number().int().min(1).max(16).default(2),
    flowLifetimeMs: z.number().int().min(60_000).max(3_600_000).default(600_000),
    botPermissions: z
      .string()
      .regex(/^(0|[1-9]\d{0,19})$/)
      .refine((value) => value.length < 20 || value <= '18446744073709551615')
      .default('0'),
    applicationClaimTtlMs: z.number().int().min(1000).max(3_600_000).default(60_000),
    commandRecreationTtlMs: z.number().int().min(1000).max(300_000).default(60_000),
    /**
     * Per-manager read and write ceilings, the provider metadata cache and the process refusal
     * memory; 0 disables each. The ceilings and the refusal memory are on by default, the cache is
     * off until a lifetime is set.
     */
    management: z
      .object({
        /** Per manager; 0 turns the limit off. */
        readsPerMinute: z.number().int().min(0).max(600).default(300),
        writesPerMinute: z.number().int().min(0).max(600).default(30),
        metadataCacheMs: z.number().int().min(0).max(60_000).default(0),
        /** How long one process remembers a refused lookup when no cache lifetime is set. */
        refusalMemoryMs: z.number().int().min(0).max(60_000).default(10_000),
        /** Refused lookups one process remembers before it starts over. */
        refusalMemorySize: z.number().int().min(1).max(65_536).default(4096),
        /** How long a stored server icon stays fresh before the dialog re-reads it; 0 disables. */
        iconRefreshMs: z.number().int().min(0).max(604_800_000).default(86_400_000),
        /** Apps whose server icons one dialog load reads at once; each app reads one at a time. */
        iconConcurrency: z.number().int().min(1).max(16).default(2),
      })
      .strict()
      .prefault({}),
    /** How `/link` proves that the Discord member and the browser user are the same person. */
    linking: z
      .object({
        mode: z.enum(['oauth', 'modal_pin']).default('oauth'),
        proofLifetimeMs: z.number().int().min(60_000).max(3_600_000).default(300_000),
        pinAttempts: z.number().int().min(1).max(10).default(5),
      })
      .strict()
      .prefault({}),
    gateway: z
      .object({ enabled: z.boolean().default(false) })
      .strict()
      .prefault({}),
    nativeReviews: z.boolean().default(false),
  })
  .strict();
export type DiscordChannelConfig = z.infer<typeof discordChannelConfigSchema>;

/**
 * Showing an answer while the agent writes it. `auto` streams it where Slack allows streaming and
 * otherwise waits for the whole answer, as `off` always does.
 */
export const channelPreviewConfigSchema = z
  .object({
    mode: z.enum(['auto', 'off']).default('auto'),
    /** How live tool calls appear in Slack native streams: inline timeline cards, grouped plan, or off. */
    taskDisplayMode: z.enum(['timeline', 'plan', 'off']).default('timeline'),
    /** Least time between two writes of the text so far for one run. */
    intervalMs: z.number().int().min(250).max(10_000).default(1000),
    /** Streamed writes and status updates one gateway process may make in a minute, per workspace. */
    appendsPerMinute: z.number().int().min(1).max(600).default(60),
    /** Streamed messages one gateway process may start in a minute, per Slack workspace. */
    startsPerMinute: z.number().int().min(1).max(60).default(10),
    /** Least time between two updates of what the status message says the agent is doing. */
    statusIntervalMs: z.number().int().min(3000).max(60_000).default(10_000),
  })
  .strict();
export type ChannelPreviewConfig = z.infer<typeof channelPreviewConfigSchema>;

/** Channel runtime and operator policy; execution remains disabled by default. */
export const channelConfigSchema = channelStorageConfigSchema.extend({
  preview: channelPreviewConfigSchema.prefault({}),
  discord: discordChannelConfigSchema.optional(),
  /** Account link listing shared by every provider; scans bound the database-only summary. */
  links: z
    .object({
      pageSize: z.number().int().min(1).max(50).default(20),
      summaryScanLimit: z.number().int().min(1).max(1000).default(200),
      /** Most active links one bulk revocation or attention check covers for a user. */
      snapshotLimit: z.number().int().min(1).max(100_000).default(10_000),
    })
    .strict()
    .prefault({}),
  enabled: z.boolean().default(false),
  /** Require a matching verified Slack email before a new account link can be activated. */
  requireSlackLinkEmailMatch: z.boolean().default(false),
  /** Assert one non-overlapping API process, including during restarts. Ignored with Redis streams. */
  singleProcess: z.boolean().default(false),
  transport: channelGatewayPolicySchema.shape.transport.default(
    DEFAULT_CHANNEL_GATEWAY_POLICY.transport,
  ),
  nativeSessions: channelGatewayPolicySchema.shape.nativeSessions.default(
    DEFAULT_CHANNEL_GATEWAY_POLICY.nativeSessions,
  ),
  lifecycleReactions: channelGatewayPolicySchema.shape.lifecycleReactions.default(
    DEFAULT_CHANNEL_GATEWAY_POLICY.lifecycleReactions,
  ),
  /** Show per-run and thread cost, duration and run ID in a Slack reply context footer. */
  telemetryFooter: z.boolean().default(false),
  signatureToleranceSeconds: channelGatewayPolicySchema.shape.signatureToleranceSeconds.default(
    DEFAULT_CHANNEL_GATEWAY_POLICY.signatureToleranceSeconds,
  ),
  socketReconnectDelayMs: channelGatewayPolicySchema.shape.socketReconnectDelayMs,
  workerConcurrency: channelGatewayPolicySchema.shape.workerConcurrency,
  gatewayUrl: z.string().url().optional(),
  /** Operator enablement and OAuth limits; app credentials are managed by organization admins. */
  slackApp: z
    .object({
      enabled: z.boolean().default(false),
      gateway: sharedSlackGatewayPolicySchema.prefault({}),
      /** Use the Channels adapter for shared Slack message webhooks only. */
      messageAdapter: z.boolean().default(false),
      flowLifetimeMs: z
        .number()
        .int()
        .min(60_000)
        .max(60 * 60_000)
        .default(10 * 60_000),
      requestTimeoutMs: z.number().int().min(1000).max(30_000).default(10_000),
      /** Budget for the channel name and thread link a conversation's Slack mark looks up. */
      provenanceTimeoutMs: z.number().int().min(500).max(10_000).default(2_000),
      maxResponseBytes: z
        .number()
        .int()
        .min(1024)
        .max(256 * 1024)
        .default(64 * 1024),
    })
    .strict()
    .optional(),
  ticketLifetimeMs: z
    .number()
    .int()
    .min(60_000)
    .max(60 * 60_000)
    .default(10 * 60_000),
  linkLifetimeMs: z
    .number()
    .int()
    .min(60_000)
    .max(90 * 24 * 60 * 60_000)
    .default(30 * 24 * 60 * 60_000),
  leaseMs: z.number().int().min(10_000).max(300_000).default(60_000),
  responseCredentialLifetimeMs: z
    .number()
    .int()
    .min(60_000)
    .max(7 * 24 * 60 * 60_000)
    .default(24 * 60 * 60_000),
  artifactMaxBytes: z
    .number()
    .int()
    .min(1)
    .max(50 * 1024 * 1024)
    .default(10 * 1024 * 1024),
  artifactMaxFiles: z.number().int().min(1).max(CHANNEL_ARTIFACT_FILES_HARD_MAX).default(5),
  /** Whole artifact operation budget, including catalog and authorization reads. */
  artifactReadTimeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(CHANNEL_ARTIFACT_READ_TIMEOUT_HARD_MAX_MS)
    .default(30_000),
  /** An answer the channel could not show in full is attached as a file when it has more than this
   *  many UTF-8 bytes or a code fence. */
  artifactAnswerFileThresholdBytes: z
    .number()
    .int()
    .min(0)
    .max(50 * 1024 * 1024)
    .default(6000),
  cleanup: z
    .object({
      batchSize: z.number().int().min(1).max(100).default(25),
      intervalMs: z.number().int().min(1000).max(60_000).default(1000),
      maxIdleIntervalMs: z.number().int().min(1000).max(300_000).default(30_000),
    })
    .prefault({}),
  feedback: z
    .object({
      maxConflictRetries: z.number().int().min(1).max(20).default(5),
      exportTimeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
      exportLeaseMs: z.number().int().min(60_000).max(300_000).default(60_000),
      exportRetryMs: z.number().int().min(1000).max(300_000).default(5000),
      batchSize: z.number().int().min(1).max(100).default(25),
      intervalMs: z.number().int().min(1000).max(60_000).default(1000),
      maxIdleIntervalMs: z.number().int().min(1000).max(300_000).default(30_000),
    })
    .prefault({}),
});
export type ChannelConfig = z.infer<typeof channelConfigSchema>;

const managementApiSchema = z.object({ auth: managementApiAuthSchema.optional() }).strict();

/**
 * Permission mode applied to a tool call. Mirrors `@librechat/agents`'s
 * `ToolPolicyMode` 1:1.
 *
 * - `default`: ask the user about anything not explicitly allowed (default-on).
 * - `dontAsk`: deny anything not explicitly allowed (headless / API-key flows).
 * - `bypass`: auto-approve everything that isn't explicitly denied
 *   (the user-facing "stop asking me" toggle).
 *
 * Subagents inherit the parent's mode; this is enforced by the SDK and not
 * overridable per-subagent.
 */
export const toolApprovalModeSchema = z.enum(['default', 'dontAsk', 'bypass']);

/**
 * Per-endpoint tool-approval policy.
 *
 * Shape mirrors `@librechat/agents`'s `ToolPolicyConfig` so the host can map it
 * directly into `createToolPolicyHook(config)`. The SDK does the evaluation
 * (`deny → ask → allow → bypass → dontAsk → fallthrough(ask)`); this config
 * just describes the surface.
 *
 * Conventions:
 * - All list entries are matched as globs (`*`). Use `mcp:server:*` to scope
 *   a rule to every tool from a single MCP server.
 * - `deny` always wins, including under `bypass`.
 * - `enabled: false` is a LibreChat-only kill switch that disables the entire
 *   HITL machinery for this endpoint (no checkpointer, no hooks, no prompts).
 *   This is admin-level; users toggle prompting via `mode: 'bypass'` instead.
 */
/** Bounds on a tool-approval hook's `timeoutMs`, for hooks from config and from code alike. */
export const TOOL_APPROVAL_HOOK_TIMEOUT_MS = { min: 100, max: 300_000 } as const;

/**
 * A programmatic tool-approval hook loaded from a module at startup.
 *
 * The referenced module's default export must be a builder
 * `(options?) => ToolApprovalHookFactory` (see `@librechat/api`'s `registerToolApprovalHook`).
 * Hooks compose with the static `allow`/`deny`/`ask` policy above and can only TIGHTEN it
 * (the SDK folds decisions `deny → ask → allow`). This is admin-level config — the module is
 * dynamically imported and executed in-process, so only reference trusted code.
 */
export const toolApprovalHookConfigSchema = z.object({
  /**
   * Module specifier to import: a bare package name (e.g. `@acme/approval-hooks`) or a path —
   * absolute, or relative to the app root. Its default export is the hook builder.
   */
  module: z.string().min(1),
  /** Optional regex matched against the tool name; omit to run for every tool. */
  matcher: z.string().optional(),
  /** Static options forwarded to the module's builder; the hook's own per-call config. */
  options: z.record(z.string(), z.unknown()).optional(),
  /**
   * What a hook that fails to load (bad regex, unimportable module, bad export, builder throw)
   * does to the tools it guards. `fail_closed` (default) registers a guard that asks for approval
   * (headless runs deny); `crash` aborts startup; `skip` logs and leaves the tools unguarded.
   */
  onLoadError: z.enum(['fail_closed', 'crash', 'skip']).optional(),
  /** Per-call ceiling for the hook in ms; a throw or timeout resolves to `ask`. Defaults to 30000. */
  timeoutMs: z
    .number()
    .int()
    .min(TOOL_APPROVAL_HOOK_TIMEOUT_MS.min)
    .max(TOOL_APPROVAL_HOOK_TIMEOUT_MS.max)
    .optional(),
});

export type TToolApprovalHookConfig = z.infer<typeof toolApprovalHookConfigSchema>;

export const toolApprovalPolicySchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: toolApprovalModeSchema.optional(),
    /** Enable after all replicas support agent-scoped approval modes and grants. */
    agentModes: z.boolean().optional(),
    /** Bounded grant lookups fail back to manual review, never automatic approval. */
    grantLookupTimeoutMs: z.number().int().min(100).max(5000).optional(),
    allow: z.array(z.string()).optional(),
    deny: z.array(z.string()).optional(),
    ask: z.array(z.string()).optional(),
    /** Optional reason template surfaced in the prompt; `{tool}` is interpolated. */
    reason: z.string().optional(),
    /**
     * Offer "Always allow" on the approval card. Choosing it auto-approves that exact tool
     * (MCP names include their server) for the rest of the conversation. The server stores
     * and enforces the choice; `deny` and `ask` rules and programmatic hooks still win, and
     * stored choices are ignored under `mode: 'dontAsk'` or once this is turned off.
     * Defaults to `false`: every paused call keeps prompting. Enable it only once every
     * replica runs a version that supports it: older replicas ignore the choice and keep
     * prompting, so during a rolling upgrade it may not stick.
     */
    allowAlways: z.boolean().optional(),
    /**
     * Most tools one conversation may remember with "Always allow". Once reached, the card
     * stops offering the choice for new tools. Defaults to 64.
     */
    allowAlwaysMaxTools: z.number().int().min(1).max(1024).optional(),
    /** Longest tool name that may be remembered. Defaults to 256. */
    allowAlwaysMaxToolNameLength: z.number().int().min(1).max(1024).optional(),
    /**
     * Programmatic policy hooks loaded from modules at startup. They layer on top of the
     * static lists above for dynamic, context-aware decisions the lists can't express
     * (per-args, per-agent, per-user). See {@link toolApprovalHookConfigSchema}.
     *
     * BASE-CONFIG ONLY: hooks are imported + registered once, process-wide, at server
     * startup — they are NOT reloaded from per-role/user/tenant admin overrides. Encode
     * per-user/tenant behavior INSIDE the hook (via its runtime context), not by varying the
     * module list per override. Loaded even when `enabled` is off here, since an admin override
     * can turn it on; they act only in runs where it is on.
     */
    hooks: z.array(toolApprovalHookConfigSchema).optional(),
  })
  .optional();

export type TToolApprovalPolicy = z.infer<typeof toolApprovalPolicySchema>;

export const askUserQuestionRetainedAnswersSchema = z.object({
  /** `false` stops carrying answers forward; they then live only in the messages. */
  enabled: z.boolean().optional(),
  /** Token ceiling for the carried block. Older answers drop first once it is
   *  exceeded; the newest set is always kept. Defaults to
   *  `DEFAULT_RETAINED_ANSWER_TOKENS` (4096). */
  maxTokens: z.number().int().positive().optional(),
});

/**
 * Behavior of the `ask_user_question` tool beyond the admin kill switch
 * (`filteredTools` / `includedTools`).
 *
 * `retainedAnswers`: every answer the user gave to an agent's question is
 * quoted verbatim in the run's user context, so it survives after the
 * messages that carried it were summarized, pruned or dropped from the context
 * window. On by default.
 */
export const askUserQuestionConfigSchema = z
  .object({
    retainedAnswers: askUserQuestionRetainedAnswersSchema.optional(),
  })
  .optional();

export type TAskUserQuestionConfig = z.infer<typeof askUserQuestionConfigSchema>;

/**
 * Durable checkpointer backing human-in-the-loop resume.
 *
 * When `toolApproval.enabled` is true, a run that pauses for review suspends its
 * LangGraph state to a checkpoint; resuming rebuilds that state on a *fresh* `Run`
 * — possibly on a different replica, or the same worker after a restart. That only
 * works if the checkpoint outlives the original request, so HITL needs a durable
 * saver, not the SDK's process-local `MemorySaver` fallback.
 *
 * Defaults are zero-config: with `toolApproval.enabled` on and no `checkpointer`
 * block, LibreChat persists checkpoints to its primary MongoDB, so resume works
 * across replicas out of the box.
 *
 * - `type: 'mongo'` (default) — persist to the app database; survives restarts and
 *   resolves on any replica. A TTL index reclaims runs that are never resolved.
 * - `type: 'memory'` — process-local only. Paused runs do NOT survive a restart and
 *   can only be resolved on the originating worker. Single-process / dev only.
 */
export const checkpointerTypeSchema = z.enum(['mongo', 'memory']);
export type TCheckpointerType = z.infer<typeof checkpointerTypeSchema>;

export const checkpointerSchema = z
  .object({
    type: checkpointerTypeSchema.optional(),
    /**
     * Approval window, in seconds: how long a paused run waits for a decision
     * before it is reclaimed. Drives both the Mongo TTL index on checkpoints and
     * the pending-action expiry, keeping the two layers in lockstep. Defaults to
     * 86400 (24h). Raise it for longer review windows.
     */
    ttl: z.number().int().positive().optional(),
    /** Advanced: override the Mongo collection names used for checkpoints. */
    checkpointCollectionName: z.string().optional(),
    checkpointWritesCollectionName: z.string().optional(),
  })
  .optional();

export type TCheckpointerConfig = z.infer<typeof checkpointerSchema>;

export const skillLearningModeSchema = z.enum(skillLearningModes);

/**
 * `endpoints.agents.skills.learning`: lets an agent improve the skills it uses, within these
 * limits. Off unless `enabled` is set, so a deployment without this block behaves as before.
 * Read it through `resolveSkillLearningConfig`, which owns every default.
 */
export const skillLearningConfigSchema = z.object({
  /** Master switch. While off, no learning work runs and skills are edited as they are today. */
  enabled: z.boolean().optional(),
  /**
   * The highest mode an author can choose; a skill set above it behaves as this mode. Defaults
   * to `review`: `automatic` is an explicit opt-in until real-model measurements support it.
   */
  maxMode: skillLearningModeSchema.exclude(['off']).optional(),
  /** Review every edit an agent makes to any skill, whatever mode its author chose. */
  requireReviewForModelEdits: z.boolean().optional(),
  /** Automatic edits a single turn may apply. */
  maxAutomaticEditsPerTurn: z.number().int().min(0).max(10).optional(),
  /** Automatic edits a single skill may take per day. */
  maxAutomaticEditsPerSkillPerDay: z.number().int().min(0).max(100).optional(),
  /** Characters an automatic edit may add to a skill's body. */
  maxGrowthChars: z.number().int().min(0).max(SKILL_BODY_MAX_LENGTH).optional(),
  /** Tool names or patterns whose results do not stop automatic edits. None by default. */
  trustedTools: z.array(z.string().min(1)).max(256).optional(),
  revisions: z
    .object({
      /** Days a revision is kept. */
      retentionDays: z.number().int().min(1).max(3650).optional(),
      /** Revisions kept per skill; the oldest go first. */
      maxPerSkill: z.number().int().min(1).max(100).optional(),
    })
    .optional(),
});

export type TSkillLearningConfig = z.infer<typeof skillLearningConfigSchema>;

/** `TSkillLearningConfig` with every default applied. */
export type ResolvedSkillLearningConfig = Required<Omit<TSkillLearningConfig, 'revisions'>> & {
  revisions: Required<NonNullable<TSkillLearningConfig['revisions']>>;
};

/** The learning config with defaults filled in; absent input means learning is off. */
export function resolveSkillLearningConfig(
  config?: TSkillLearningConfig,
): ResolvedSkillLearningConfig {
  return {
    enabled: config?.enabled ?? false,
    maxMode: config?.maxMode ?? 'review',
    requireReviewForModelEdits: config?.requireReviewForModelEdits ?? false,
    maxAutomaticEditsPerTurn: config?.maxAutomaticEditsPerTurn ?? 2,
    maxAutomaticEditsPerSkillPerDay: config?.maxAutomaticEditsPerSkillPerDay ?? 5,
    maxGrowthChars: config?.maxGrowthChars ?? 2000,
    trustedTools: [...(config?.trustedTools ?? [])],
    revisions: {
      retentionDays: config?.revisions?.retentionDays ?? 90,
      maxPerSkill: config?.revisions?.maxPerSkill ?? 20,
    },
  };
}

const codeEnvironmentBaseURLSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          !value.includes('?') &&
          !value.includes('#') &&
          url.search.length === 0 &&
          url.hash.length === 0
        );
      } catch {
        return false;
      }
    },
    { message: 'Code environment baseURL must be an HTTP(S) base URL without query or fragment' },
  );

export function isSecureCodeEnvironmentControlURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL.trim());
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  } catch {
    return false;
  }
}

export const codeEnvironmentPermissionDecisionSchema = z.enum(['allow', 'ask', 'deny']);
export type CodeEnvironmentPermissionDecision = z.infer<
  typeof codeEnvironmentPermissionDecisionSchema
>;

const codeEnvironmentPermissionFieldSchema = z
  .object({
    allowed: z.array(codeEnvironmentPermissionDecisionSchema).min(1),
    default: codeEnvironmentPermissionDecisionSchema.optional().default('ask'),
  })
  .strict()
  .superRefine((field, context) => {
    if (!field.allowed.includes(field.default)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['default'],
        message: 'Permission default must be included in allowed values',
      });
    }
  });

/** Existing attached commands used a fixed 30-second execution budget. */
export const CODE_ENVIRONMENT_COMMAND_TIMEOUT_DEFAULT_MS = 30_000;
/** Protocol-level ceiling; deployments may only lower this value. */
export const CODE_ENVIRONMENT_COMMAND_TIMEOUT_HARD_MAX_MS = 5 * 60_000;
/** Historical line window for attached workspace reads. */
export const CODE_ENVIRONMENT_READ_FILE_DEFAULT_LINES = 200;
/** Protocol-v1 read ceiling supported by existing workers. */
export const CODE_ENVIRONMENT_READ_FILE_HARD_MAX_LINES = 500;
/** The largest picture that `read_file` fetches from a connected computer, and the default. */
export const CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES: number = 10 * 1024 * 1024;
/** Longest side, in pixels, that every provider takes, also for several pictures in one request. */
export const CODE_ENVIRONMENT_READ_IMAGE_DEFAULT_DIMENSION = 2000;
/** Follows the line of text in what `read_file` returns for a picture. For the model only, so the chat leaves it out. */
export const VIEWED_PICTURE_NOTE =
  'This picture is shown in full first; later a small copy or only this text may stay here in its place. What you said about it came from the full picture. Read the file again only to look once more.';
export const CODE_ENVIRONMENT_READ_IMAGE_HARD_MAX_DIMENSION = 8000;
/**
 * Client retry horizon across Code API admission windows. Also the hard cap:
 * deployments may only lower it. `0` disables client retries, not the server's
 * initial admission wait or an already-admitted operation's execution budget.
 */
export const CODE_ENVIRONMENT_QUEUE_WAIT_DEFAULT_MS = 5 * 60_000;
/** Code API's per-request admission ceiling, independent of the retry horizon. */
export const CODE_ENVIRONMENT_ADMISSION_MAX_MS = 5 * 60_000;
/** Smallest command admission time an omitted minCommandAdmissionMs reserves inside a budget. */
export const CODE_ENVIRONMENT_COMMAND_ADMISSION_DEFAULT_MS = 10_000;
/** Largest command admission time an omitted minCommandAdmissionMs reserves inside a budget. */
export const CODE_ENVIRONMENT_COMMAND_ADMISSION_TARGET_MS = 60_000;
/** Share of a budget an omitted minCommandAdmissionMs reserves for admission. */
const CODE_ENVIRONMENT_COMMAND_ADMISSION_SHARE = 0.25;

/**
 * Admission time a Bash command keeps inside a total budget. An explicit allowance wins; omission
 * reserves a quarter of the budget, between 10 seconds and one minute, so a command ceiling near
 * the budget cannot leave a busy worker only seconds to accept the call.
 */
export function resolveCommandAdmissionMs(budgetMs: number, configuredMs?: number): number {
  if (configuredMs != null) return configuredMs;
  if (!Number.isFinite(budgetMs)) return CODE_ENVIRONMENT_COMMAND_ADMISSION_DEFAULT_MS;
  return Math.max(
    CODE_ENVIRONMENT_COMMAND_ADMISSION_DEFAULT_MS,
    Math.min(
      CODE_ENVIRONMENT_COMMAND_ADMISSION_TARGET_MS,
      Math.floor(budgetMs * CODE_ENVIRONMENT_COMMAND_ADMISSION_SHARE),
    ),
  );
}
/** Five seconds each for command settlement and transport delivery. */
const CODE_ENVIRONMENT_COMMAND_BUDGET_GRACE_MS = 10_000;
/** Maximum opt-in HTTP budget: five minutes of admission and execution plus settlement and delivery. */
export const CODE_ENVIRONMENT_REQUEST_TIMEOUT_HARD_MAX_MS =
  CODE_ENVIRONMENT_ADMISSION_MAX_MS +
  CODE_ENVIRONMENT_COMMAND_TIMEOUT_HARD_MAX_MS +
  CODE_ENVIRONMENT_COMMAND_BUDGET_GRACE_MS;

export const codeEnvironmentAdmissionSchema = z
  .object({
    durableRequests: z.boolean().optional(),
    transportTimeoutMs: z.number().int().min(1000).max(30000).optional(),
    pollIntervalMs: z.number().int().min(100).max(5000).optional(),
    /** Optional per-request queue ceiling, bounded by transport and execution reserves. */
    queueWaitMs: z.number().int().min(1).max(CODE_ENVIRONMENT_ADMISSION_MAX_MS).optional(),
    /**
     * Admission a durable submission leaves unclaimed so a POST lost in transport can be resent
     * under the same identity. Omission reserves two transport timeouts plus one poll interval;
     * `0` reserves nothing, so a queue wait that fills the window is never resent. The
     * reservation never exceeds a tenth of the remaining admission window.
     */
    resubmissionWindowMs: z.number().int().min(0).max(60_000).optional(),
    initialDelayMs: z.number().int().min(100).max(30_000).optional().default(1_000),
    maxDelayMs: z.number().int().min(100).max(300_000).optional().default(30_000),
    multiplier: z.number().min(1).max(10).optional().default(1),
    /** Additive jitter never advances a server's Retry-After hint. */
    jitterRatio: z.number().min(0).max(1).optional().default(0),
  })
  .strict()
  .refine((policy) => policy.maxDelayMs >= policy.initialDelayMs, {
    path: ['maxDelayMs'],
    message: 'Maximum retry delay must cover the initial delay',
  });

/**
 * Typed user-tunable surface for one attached code environment. Omitted fields
 * remain fixed at LibreChat's safe baseline. Isolation, networking, mounts,
 * privileged execution, and secrets are deliberately not representable here.
 */
export const codeEnvironmentUserConfigSchema = z
  .object({
    permissions: z
      .object({
        fileWrite: codeEnvironmentPermissionFieldSchema.optional(),
        commandExecution: codeEnvironmentPermissionFieldSchema.optional(),
      })
      .strict()
      .optional(),
    admission: codeEnvironmentAdmissionSchema.optional(),
    limits: z
      .object({
        /** Foreground Bash timeout when the call omits timeoutMs. Omission keeps 30 seconds;
         * the effective command ceiling may lower this value. */
        defaultCommandTimeoutMs: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_COMMAND_TIMEOUT_HARD_MAX_MS)
          .optional(),
        /** Attached read_file line window when max_lines is omitted. Omission keeps 200 lines;
         * the existing byte budget can truncate the result sooner. */
        defaultReadFileLines: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_READ_FILE_HARD_MAX_LINES)
          .optional(),
        /** Largest picture, in bytes, that `read_file` fetches from a connected computer.
         * Omission keeps 10 MiB, which is also the most a worker sends. */
        maxReadImageBytes: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES)
          .optional(),
        /** Longest side, in pixels, of the copy that the model and the chat get of a picture
         * `read_file` viewed. Larger pictures are scaled down. Omission keeps 2000; some
         * providers refuse larger ones when a request holds several. */
        maxReadImageDimension: z
          .number()
          .int()
          .min(200)
          .max(CODE_ENVIRONMENT_READ_IMAGE_HARD_MAX_DIMENSION)
          .optional(),
        /** Maximum timeout a Bash invocation may request, and the default for a background call.
         * Omission preserves the historical 30-second command budget. Under maxRunTimeoutMs (or
         * a synchronous maxRequestTimeoutMs) the effective ceiling is lowered to leave
         * minCommandAdmissionMs plus 10 seconds of settlement and delivery inside that budget. */
        maxCommandTimeoutMs: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_COMMAND_TIMEOUT_HARD_MAX_MS)
          .optional(),
        /** Client retry horizon for capacity expirations, shared by preview/edit.
         * Omission keeps five minutes; `0` makes each required operation try once.
         * An in-flight request retains Code API's admission/execution budgets and
         * can finish after this horizon. This is not a server admission timeout. */
        maxQueueWaitMs: z
          .number()
          .int()
          .min(0)
          .max(CODE_ENVIRONMENT_QUEUE_WAIT_DEFAULT_MS)
          .optional(),
        /** Transport ceiling after verifying the shortest timeout on the Code API path.
         * Also the overall call budget unless maxRunTimeoutMs is set. Omission keeps
         * the legacy per-attempt admission and execution budgets. */
        maxRequestTimeoutMs: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_REQUEST_TIMEOUT_HARD_MAX_MS)
          .optional(),
        /** Separate overall call deadline across credentials, backoff, and HTTP attempts.
         * Omission preserves maxRequestTimeoutMs as the total budget. A command's queue wait
         * is what this budget leaves after its timeout and reserves, so the command ceiling
         * is lowered to keep at least minCommandAdmissionMs for admission. */
        maxRunTimeoutMs: z
          .number()
          .int()
          .min(1)
          .max(CODE_ENVIRONMENT_REQUEST_TIMEOUT_HARD_MAX_MS)
          .optional(),
        /** Admission allowance before local dispatch overhead for a Bash command inside
         * the transport/run budgets. Omission reserves a quarter of that budget, between
         * 10 and 60 seconds; set 10000 to keep the former fixed ten-second reserve. */
        minCommandAdmissionMs: z
          .number()
          .int()
          .min(1_000)
          .max(CODE_ENVIRONMENT_ADMISSION_MAX_MS)
          .optional(),
      })
      .strict()
      .superRefine((limits, context) => {
        const budgetMs = Math.min(
          limits.maxRequestTimeoutMs ?? Infinity,
          limits.maxRunTimeoutMs ?? Infinity,
        );
        if (
          budgetMs >
          resolveCommandAdmissionMs(budgetMs, limits.minCommandAdmissionMs) +
            CODE_ENVIRONMENT_COMMAND_BUDGET_GRACE_MS
        ) {
          return;
        }
        const field =
          limits.maxRunTimeoutMs === budgetMs ? 'maxRunTimeoutMs' : 'maxRequestTimeoutMs';
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [limits.minCommandAdmissionMs == null ? field : 'minCommandAdmissionMs'],
          message: 'Command admission and settlement reserves must leave time for execution',
        });
      })
      .optional(),
    workspaces: z
      .object({
        /** Run requests aimed at `.worktrees/<name>` in that worktree's own lane when the
         * worker advertises linked-worktree lanes. Omission allows it; `false` keeps every
         * request scoped to its checkout. */
        linkedWorktrees: z.boolean().optional(),
        /** Send a background Bash command as detached when the worker advertises detached
         * commands, so it stops holding its worktree while it runs. Omission allows it;
         * `false` keeps every command holding its worktree until it ends. */
        detachedCommands: z.boolean().optional(),
        /** Send the secrets of an agent with its commands when the worker advertises them. Omission
         * allows it; `false` keeps every secret away from this environment. */
        commandSecrets: z.boolean().optional(),
        /** Permit explicit per-conversation checkout choices after every API replica supports
         * them. Omission preserves automatic worker isolation and hides the selector. */
        allowCheckoutSelection: z.boolean().optional().default(false),
        /** Permit a conversation to attach additional roots on this worker. */
        allowAdditionalWorkspaces: z.boolean().optional(),
      })
      .strict()
      .optional(),
    edits: z
      .object({
        /** Whether a worker that negotiated `tolerant_match` may fall back from exact matching
         * to whitespace-tolerant strategies, as skill and sandbox edits already do. Omission
         * allows it; `false` requires every attached-workspace edit to match exactly. */
        tolerantMatching: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type CodeEnvironmentUserConfigSchema = z.infer<typeof codeEnvironmentUserConfigSchema>;

export const codeEnvironmentUserSettingsSchema = z
  .object({
    permissions: z
      .object({
        fileWrite: codeEnvironmentPermissionDecisionSchema.optional(),
        commandExecution: codeEnvironmentPermissionDecisionSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type CodeEnvironmentUserSettings = z.infer<typeof codeEnvironmentUserSettingsSchema>;

export type CodeWorkerEnrollmentPolicy = NonNullable<
  NonNullable<z.infer<typeof agentsEndpointSchema>['statefulCodeSessions']>['principalWorkers']
>;

/** Agents whose S3 avatar refresh is remembered for one user; see `avatarRefresh`. */
export const DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT = 1000;
/** S3-backed avatars one agent list response signs at most; see `avatarRefresh.maxAgents`. */
export const DEFAULT_AVATAR_REFRESH_MAX_AGENTS = 1000;
/** Avatars signed and persisted at the same time; see `avatarRefresh.batchSize`. */
export const DEFAULT_AVATAR_REFRESH_BATCH_SIZE = 20;
/** Thirty minutes, in milliseconds, that a checked avatar stays covered; see `avatarRefresh.coverageTtlMs`. */
export const DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS = 1_800_000;

export const DEFAULT_MAX_PROVIDER_ERROR_CHARS = 2000;
export const DEFAULT_AGENT_MODEL_RESPONSE_BODY_TIMEOUT_MS = 900_000;
export const DEFAULT_AGENT_MODEL_RESPONSE_HEADERS_TIMEOUT_MS = 300_000;
/** Below the idle cutoff of common proxies (nginx 60 s, Cloudflare 100 s), so a
 * stream that is silent while a tool runs is not closed underneath the client. */
export const DEFAULT_STREAM_KEEPALIVE_INTERVAL_MS = 25_000;
export const DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS: number = 30_000;
export const DEFAULT_REDIS_GENERATION_LEASE: Readonly<{
  ttlMs: number;
  graceMs: number;
  recoverAfterMs: number;
  startWithinMs: number;
}> = {
  ttlMs: 10_000,
  graceMs: 2_000,
  recoverAfterMs: 30_000,
  startWithinMs: 120_000,
};
export const DEFAULT_CACHE_CLEAR_TIMEOUT_MS = 1000;

/** Deployment tuning cannot remove the parser's deadline or process admission ceiling. */
export const registrationBootstrapSchema = z.object({
  waitMs: z.number().int().min(1_000).max(60_000).default(12_000),
  indexBuildWaitMs: z.number().int().min(1_000).max(30_000).default(8_000),
});

export type RegistrationBootstrap = z.input<typeof registrationBootstrapSchema>;

export const spreadsheetParsingSchema = z
  .object({
    timeoutMs: z.number().int().min(100).max(60_000).default(5000),
    maxConcurrent: z.number().int().min(1).max(8).default(2),
    maxQueued: z.number().int().min(0).max(64).default(16),
    queueTimeoutMs: z.number().int().min(0).max(60_000).default(15_000),
  })
  .strict();

export type SpreadsheetParsing = z.infer<typeof spreadsheetParsingSchema>;

export const HOST_FILE_EDIT_HARD_MAX_COUNT = 100;

/** Host-side skill/sandbox edit budgets. Attached workers retain their own limits. */
export const hostFileEditLimitsSchema = z
  .object({
    maxEdits: z
      .number()
      .int()
      .min(1)
      .max(HOST_FILE_EDIT_HARD_MAX_COUNT)
      .default(HOST_FILE_EDIT_HARD_MAX_COUNT),
    maxWorkBytes: z
      .number()
      .int()
      .min(1024)
      .max(256 * 1024 * 1024)
      .default(64 * 1024 * 1024),
    maxOccurrences: z.number().int().min(1).max(1_000_000).default(100_000),
    timeoutMs: z.number().int().min(100).max(10_000).default(2000),
    maxConcurrent: z.number().int().min(1).max(8).default(2),
  })
  .strict();

export type HostFileEditLimits = z.infer<typeof hostFileEditLimitsSchema>;

/** Keep the original content envelope as the ceiling for excerpts and redaction. */
export const SESSION_READ_EXCERPT_MAX = 1600;
export const SESSION_READ_PARTS_MAX = 16;

export const sessionReadBudgetsSchema = z
  .object({
    /** MongoDB execution limit for each direct session-reader query. */
    timeoutMs: z.number().int().min(100).max(10_000).default(2000),
    ledgerRows: z.number().int().min(1).max(500).default(500),
    excerptChars: z
      .number()
      .int()
      .min(1)
      .max(SESSION_READ_EXCERPT_MAX)
      .default(SESSION_READ_EXCERPT_MAX),
    excerptParts: z
      .number()
      .int()
      .min(1)
      .max(SESSION_READ_PARTS_MAX)
      .default(SESSION_READ_PARTS_MAX),
  })
  .strict();

export type TSessionReadBudgets = z.infer<typeof sessionReadBudgetsSchema>;

/** Server-side resource and recovery policy for ephemeral child activity. */
export const subagentActivityConfigSchema = z.object({
  /** Run each background child as a resumable generation job keyed by its thread id, so its
   *  thread streams and resumes the way a chat does. Off leaves only the activity feed. */
  generationJobs: z.boolean().default(true),
  /** Largest content, in serialized bytes, stored on a child's result row beside its text.
   *  Larger content is left off so the row always fits; 0 stores none. */
  generationContentBytes: z.number().int().min(0).max(8_388_608).default(4_194_304),
  contentRecoveryEnabled: z.boolean().default(false),
  /** Batch public content writes independently of the lossy live activity projection. */
  contentPageBytes: z.number().int().min(1024).max(4_194_304).default(262_144),
  contentFlushMs: z.number().int().min(10).max(10_000).default(250),
  contentSettlementTimeoutMs: z.number().int().min(100).max(60_000).default(1000),
  contentRecoveryGraceMs: z.number().int().min(0).max(300_000).default(30_000),
  contentBatchBytes: z.number().int().min(1024).max(4_194_304).default(65_536),
  contentPendingBytes: z.number().int().min(65_536).max(1_073_741_824).default(8_388_608),
  replayTtlMs: z.number().int().min(1_000).max(86_400_000).default(300_000),
  publicationTimeoutMs: z.number().int().min(100).max(60_000).default(1_000),
  retryAttempts: z.number().int().min(1).max(10).default(3),
  retryBaseDelayMs: z.number().int().min(1).max(10_000).default(100),
  recoveryDelayMs: z.number().int().min(100).max(60_000).default(1_000),
  memoryMaxStreams: z.number().int().min(1).max(100_000).default(1_000),
  memoryMaxBytes: z.number().int().min(65_536).max(1_073_741_824).default(16_777_216),
});

export type TSubagentActivityConfig = z.infer<typeof subagentActivityConfigSchema>;

/** The answer of an API run in the open chat it writes into. It is kept in the server's memory
 *  until somebody opens that chat, and dropped past these limits, in characters. */
export const liveAnswerConfigSchema = z.object({
  /** For one run. 0 never shows an answer before it is complete. */
  maxRunChars: z.number().int().min(0).max(67_108_864).default(1_048_576),
  /** For all runs of one server process together. */
  maxTotalChars: z.number().int().min(0).max(1_073_741_824).default(67_108_864),
  /** How long a pause waits for the answer so far to be written, for the pages that go on with it. */
  pauseWriteMs: z.number().int().min(1).max(60_000).default(2_000),
});

export type TLiveAnswerConfig = z.infer<typeof liveAnswerConfigSchema>;

/** The longest `endpoints.agents.eventDriven.idlePolling.maxIntervalMs` may ask a loop to wait: one hour. */
export const MAX_IDLE_POLLING_INTERVAL_MS = 60 * 60_000;

export const DEFAULT_WORKSPACE_RESTORE_RECEIPT_CAPACITY = 32;

/** Default `list_agents` page size. */
export const AGENT_BUILDER_LIST_DEFAULT_LIMIT = 20;
/** Default largest `list_agents` page size the model may request. */
export const AGENT_BUILDER_LIST_MAX_LIMIT = 50;
/** Highest page size `endpoints.agents.builder.list` accepts. */
export const AGENT_BUILDER_LIST_LIMIT_CEILING = 100;

const agentBuilderListLimitSchema = z.number().int().min(1).max(AGENT_BUILDER_LIST_LIMIT_CEILING);

/** The Agent Builder tool that creates an agent; see {@link agentBuilderConfigSchema}. */
export const CREATE_AGENT_TOOL_NAME = 'create_agent';

/** The Agent Builder tool that updates an agent; see {@link agentBuilderConfigSchema}. */
export const UPDATE_AGENT_TOOL_NAME = 'update_agent';

/** Agent fields an Agent Builder write operation can list in `fields`. */
export const AGENT_BUILDER_FIELDS = [
  'name',
  'description',
  'instructions',
  'provider',
  'model',
  'tools',
] as const;

export type AgentBuilderField = (typeof AGENT_BUILDER_FIELDS)[number];

/** Fields a new agent cannot be saved without. */
export const AGENT_BUILDER_CREATE_REQUIRED_FIELDS: readonly AgentBuilderField[] = [
  'provider',
  'model',
];

/** One write operation. `fields` is required, so a release that adds a field widens no install. */
export const agentBuilderOperationSchema = z
  .object({ fields: z.array(z.enum(AGENT_BUILDER_FIELDS)).min(1) })
  .strict();

/**
 * `endpoints.agents.builder`: settings for the tools behind the `agent_builder`
 * capability. With no write operation listed, the builder is read-only; an operation that is
 * not listed is not offered, and its tool schema holds only the listed fields. Each write
 * asks for approval unless `toolApproval.allow` names the tool.
 */
export const agentBuilderConfigSchema = z
  .object({
    /** `create_agent`. `fields` must include `provider` and `model`. */
    create: agentBuilderOperationSchema
      .refine(
        ({ fields }) =>
          AGENT_BUILDER_CREATE_REQUIRED_FIELDS.every((field) => fields.includes(field)),
        {
          message: `create.fields must include ${AGENT_BUILDER_CREATE_REQUIRED_FIELDS.join(' and ')}`,
          path: ['fields'],
        },
      )
      .optional(),
    /** `update_agent`. Listing `tools` offers `add_tools` and `remove_tools`. */
    update: agentBuilderOperationSchema.optional(),
    list: z
      .object({
        /** Omitted: the smaller of the default page size and `maxLimit`. */
        defaultLimit: agentBuilderListLimitSchema.optional(),
        maxLimit: agentBuilderListLimitSchema.default(AGENT_BUILDER_LIST_MAX_LIMIT),
      })
      .strict()
      .refine((list) => list.defaultLimit == null || list.defaultLimit <= list.maxLimit, {
        message: '`defaultLimit` must not be greater than `maxLimit`',
        path: ['defaultLimit'],
      })
      .transform((list) => ({
        defaultLimit:
          list.defaultLimit ?? Math.min(AGENT_BUILDER_LIST_DEFAULT_LIMIT, list.maxLimit),
        maxLimit: list.maxLimit,
      }))
      .optional(),
  })
  .strict();

export type TAgentBuilderConfig = z.infer<typeof agentBuilderConfigSchema>;

/**
 * What limits an agent that makes automations from a chat. An operator sets them for every
 * agent, and an agent's editor for that agent; of two values the stricter one counts. The
 * limits of schedules themselves (`interface.schedules`) and of events
 * (`endpoints.agents.events`) apply on top. Each capability reads the limits that fit it.
 */
export const automationLimitsSchema = z
  .object({
    /** How many unfinished ones a chat may have. */
    maxPerChat: z.number().int().min(1).max(100).optional(),
    /** Schedules: the shortest time between two runs. */
    minIntervalMinutes: z.number().int().min(1).max(525_600).optional(),
    /** How many days ahead a run may be, where a repeating schedule ends by then, or how many
     *  days a subscription lasts at most. */
    maxDays: z.number().int().min(1).max(3650).optional(),
    /** Subscriptions: how many runs an hour the events of one connection may start. */
    maxPerHour: z.number().int().min(1).max(1000).optional(),
  })
  .strict();
export type TAutomationLimits = z.infer<typeof automationLimitsSchema>;

/** Unfinished schedules a chat may have when the operator sets no `maxPerChat`. */
export const SCHEDULES_PER_CHAT = 5;

/**
 * `endpoints.agents.schedule`: settings for the tools behind the `schedule` capability.
 * Creating a schedule asks the person first unless `toolApproval.allow` names the tool.
 */
export const scheduleToolsConfigSchema = automationLimitsSchema
  .pick({ maxPerChat: true, minIntervalMinutes: true, maxDays: true })
  .extend({
    /** Lets a run that nobody asked for, a schedule's or an event's, create and cancel
     *  schedules too. Creating also needs `create_schedule` in `toolApproval.allow`, because
     *  such a run has nobody to ask. Default false. */
    unattended: z.boolean().optional(),
  });
export type TScheduleToolsConfig = z.infer<typeof scheduleToolsConfigSchema>;

/**
 * `endpoints.agents.subscribe`: settings for the tools behind the `subscribe` capability.
 * Subscribing asks the person first unless `toolApproval.allow` names the tool. What is unset
 * is as `endpoints.agents.events` has it: `watch` for how many and how long, `runs` for how
 * often, and neither can be exceeded here.
 */
export const subscribeToolsConfigSchema = automationLimitsSchema
  .pick({ maxPerChat: true, maxPerHour: true })
  .extend({
    /** How many days one lasts at most. */
    maxDays: z.number().int().min(1).max(90).optional(),
    /** Lets a run that nobody asked for, a schedule's or an event's, subscribe and unsubscribe
     *  too. Subscribing also needs `subscribe` in `toolApproval.allow`. Default false. */
    unattended: z.boolean().optional(),
  });
export type TSubscribeToolsConfig = z.infer<typeof subscribeToolsConfigSchema>;

/** Limits for the secrets of an agent when the operator sets none. */
export const AGENT_SECRET_LIMITS = { maxPerAgent: 20, maxNoteLength: 300 } as const;

/** `endpoints.agents.secrets`: limits for the secrets that editors save for an agent. */
export const agentSecretsConfigSchema = z.object({
  /** Secrets of one agent. A connected computer takes at most 20 for one command. */
  maxPerAgent: z.number().int().min(1).max(20).default(AGENT_SECRET_LIMITS.maxPerAgent),
  /** Characters in the note that people see where they enter a value of their own. */
  maxNoteLength: z.number().int().min(0).max(2000).default(AGENT_SECRET_LIMITS.maxNoteLength),
});
export type TAgentSecretsConfig = z.infer<typeof agentSecretsConfigSchema>;

/** Deployment ceilings keep recursive parsing and hashing bounded even when tuned. */
export const responsesToolSchemaLimitsSchema = z.object({
  maxValues: z.number().int().min(1).max(100_000).default(50_000),
  maxDepth: z.number().int().min(1).max(96).default(64),
});
export type ResponsesToolSchemaLimits = z.infer<typeof responsesToolSchemaLimitsSchema>;

const LOCAL_A2A_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether an A2A runtime may call an address: over HTTPS, or to this machine. Plain HTTP to
 * another host needs `allowInsecureHttp`, and then reaches `allowedAddresses` only.
 */
export function isA2AUrlAllowed(
  value: string,
  {
    allowInsecureHttp,
    allowedAddresses,
  }: { allowInsecureHttp?: boolean; allowedAddresses?: string[] },
): boolean {
  try {
    const { protocol, hostname, port } = new URL(value);
    if (protocol === 'https:') return true;
    if (protocol !== 'http:') return false;
    if (LOCAL_A2A_HOSTS.has(hostname)) return true;
    const target = parseAllowedAddressEntry(`${hostname}:${port || 80}`);
    if (!allowInsecureHttp || !allowedAddresses || !target) return false;
    return allowedAddresses.some((entry) => {
      const allowed = parseAllowedAddressEntry(entry);
      return allowed?.address === target.address && allowed.port === target.port;
    });
  } catch {
    return false;
  }
}

/** Without credentials or a query, which would be kept and shown as if they were no secret. */
const a2aUrlSchema = z
  .string()
  .url()
  .regex(/^https?:\/\/[^/?#@]+(\/[^?#]*)?$/, 'must be an HTTP(S) URL without credentials or query');

/** A remote agent reached over A2A (Agent2Agent). It gets no host tools, models or files, and
 * nothing of ours but the user's own message. */
export const a2aRuntimeSchema = z
  .object({
    /** The agent card's full URL. */
    card: a2aUrlSchema,
    auth: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('none') }).strict(),
        z.object({ type: z.literal('bearer'), secret: z.string().min(1) }).strict(),
        z
          .object({
            type: z.literal('apiKey'),
            secret: z.string().min(1),
            header: z
              .string()
              .regex(/^[A-Za-z0-9-]{1,64}$/)
              .default('X-API-Key'),
          })
          .strict(),
      ])
      .default({ type: 'none' }),
    /** `auto` uses the card's JSON-RPC interface, or its HTTP+JSON one when it has no other. */
    binding: z.enum(['auto', 'JSONRPC', 'HTTP+JSON']).default('auto'),
    /** Origins the card's interfaces may use besides the card's own. */
    allowedOrigins: z.array(a2aUrlSchema).default([]),
    /** Private `host:port` targets this runtime may reach. */
    allowedAddresses: allowedAddressesSchema,
    /** Also allows plain HTTP to `allowedAddresses`. Off, only `localhost` is reached without TLS. */
    allowInsecureHttp: z.boolean().default(false),
    /** When set, a card without a valid signature by one of these keys is refused. */
    trustedKeys: z
      .union([
        a2aUrlSchema,
        z.object({ keys: z.array(z.object({ kid: z.string() }).passthrough()).min(1) }).strict(),
      ])
      .optional(),
    sendFiles: z.boolean().default(false),
    /**
     * Downloads files the agent returns by URL, from the origins above or any public address.
     * Off, they are shown as links.
     */
    fetchArtifactUrls: z.boolean().default(false),
    /** Earlier turns sent as text when the remote agent has no context for the conversation. */
    historyTurns: z.number().int().min(0).max(100).default(0),
    cardTtlMs: z.number().int().min(1000).max(86_400_000).default(300_000),
    /** How long the agent builder waits for the card when it checks whether the agent answers. */
    checkTimeoutMs: z.number().int().min(100).max(60_000).default(5_000),
    /** How long a failed check stands before the agent is asked again. Per server process. */
    checkRetryMs: z.number().int().min(1000).max(3_600_000).default(15_000),
    connectTimeoutMs: z.number().int().min(100).max(120_000).default(10_000),
    rpcTimeoutMs: z.number().int().min(100).max(600_000).default(60_000),
    /** The longest silence on a live stream before it counts as cut. */
    idleTimeoutMs: z.number().int().min(1000).max(3_600_000).default(120_000),
    /** How long a cut stream may take to be attached again. Shorter than the silence allowed. */
    maxDisconnectMs: z.number().int().min(100).max(120_000).default(15_000),
    maxRunMs: z.number().int().min(1000).max(86_400_000).default(600_000),
    /** Per server process. */
    maxConcurrentRuns: z.number().int().min(1).max(10_000).default(32),
    maxMessageBytes: z.number().int().min(1024).max(67_108_864).default(1_048_576),
    /** For the text of an answer, and again for its thoughts. */
    maxArtifactBytes: z.number().int().min(1024).max(67_108_864).default(4_194_304),
    maxFileBytes: z.number().int().min(1024).max(1_073_741_824).default(20_971_520),
    /** Shows the tool calls that the remote agent reports, in the chat. */
    showSteps: z.boolean().default(true),
    /** Per answer, also over the questions in it. Later ones are not shown. */
    maxSteps: z.number().int().min(1).max(10_000).default(200),
    /** For the input and for the result of a step. The rest of a longer one is left out. */
    maxStepBytes: z.number().int().min(256).max(1_048_576).default(16_384),
  })
  .strict()
  .refine(({ idleTimeoutMs, maxDisconnectMs }) => maxDisconnectMs < idleTimeoutMs, {
    path: ['maxDisconnectMs'],
    message: 'maxDisconnectMs must be shorter than idleTimeoutMs',
  })
  .superRefine((runtime, ctx) => {
    const { card, allowedOrigins, trustedKeys } = runtime;
    const check = (url: string, ...path: Array<string | number>) => {
      if (isA2AUrlAllowed(url, runtime)) return;
      ctx.addIssue({
        path,
        code: z.ZodIssueCode.custom,
        message:
          'must use https://, unless it is localhost or allowInsecureHttp allows its address',
      });
    };
    check(card, 'card');
    allowedOrigins.forEach((url, index) => check(url, 'allowedOrigins', index));
    if (typeof trustedKeys === 'string') check(trustedKeys, 'trustedKeys');
  });
export type A2ARuntimeOptions = z.infer<typeof a2aRuntimeSchema>;

/** When tool calls that missed for the same reason are worth a hint in Insights. */
export const insightsFixesSchema = z.object({
  /** How sure a rating (`endpoints.agents.toolRating`) must be that a call missed before it counts,
   *  from 0.5 to 1. Applies to calls from now on: earlier ones were counted as they came. */
  minDoubt: z.number().min(0.5).max(1).default(0.7),
  /** Calls that must miss for the same reason. */
  minCalls: z.number().int().min(1).default(5),
  /** Days on which they must happen, so that one run in a loop is no hint. */
  minDays: z.number().int().min(1).max(90).default(2),
  /** The share of checked results that must be in doubt, from 0 to 1. Some doubts are wrong, so a
   *  busy tool collects a few that mean nothing. */
  minDoubtShare: z.number().min(0).max(1).default(0.02),
});
export type TInsightsFixes = z.infer<typeof insightsFixesSchema>;

/** Who rates whether a tool call's result delivers what the call was for. */
export const toolRatingSchema = z.object({
  /** Sends the input and output of tool calls to the service below. */
  enabled: z.boolean().default(false),
  /** Sets the address, the model and the request format, each of which can be changed below. */
  provider: z.enum(['openrouter', 'typesafe', 'cloudflare', 'laya', 'http']).default('openrouter'),
  apiKey: z.string().optional(),
  apiKeyPreview: z.string().optional(),
  /** The full address of the decision endpoint. */
  baseURL: z.string().optional(),
  model: z.string().optional(),
  /** US dollars per million input tokens, for a model whose price is not known. */
  price: z.number().min(0).optional(),
  /** Characters of an output that are sent: its start and its end. */
  charLimit: z.number().int().min(500).max(100_000).default(8_000),
  maxPerRun: z.number().int().min(1).max(1_000).default(100),
  timeoutMs: z.number().int().min(100).max(30_000).default(5_000),
});
export type TToolRating = z.infer<typeof toolRatingSchema>;

/** Approval of a person's own computer in the browser. On wherever personal computers are allowed. */
export const codeBrowserSetupSchema = z.object({
  /** `false` keeps it off, also when only a role or a person has it in their own settings. */
  enabled: z.boolean().optional().default(true),
  /** Canonical public instance URL, including the deployment prefix. Defaults to DOMAIN_CLIENT. */
  instance: z.string().url().optional(),
  maxPending: z.number().int().min(1).max(512).optional().default(128),
  maxPerIp: z.number().int().min(1).max(512).optional().default(5),
  requestsPerMinute: z.number().int().min(1).max(20000).optional().default(1200),
  requestsPerIpMinute: z.number().int().min(1).max(2000).optional().default(120),
  proofWindowMs: z.number().int().min(10000).max(120000).optional().default(60000),
  maxProofsPerAttempt: z.number().int().min(320).max(10000).optional().default(1024),
  reconcileIntervalMs: z.number().int().min(1000).max(60000).optional().default(10000),
  retentionMs: z.number().int().min(600000).max(604800000).optional().default(86400000),
  /** How long Settings waits for Code API to say whether it can finish a setup. */
  readyWaitMs: z.number().int().min(100).max(10000).optional().default(1000),
  /** How long that answer is kept when it is yes. A no is kept for 30 seconds at most. */
  readyCacheMs: z.number().int().min(1000).max(3600000).optional().default(300000),
});

export const agentsEndpointSchema = baseEndpointSchema
  .omit({ baseURL: true })
  .merge(
    z.object({
      /* agents specific */
      /**
       * Executes agent runs in a process of their own (`npm run agent-host`) instead of the one
       * that serves the app. Unset, they execute in the web process. Needs Redis streams. Read
       * from librechat.yaml at startup only, by both processes.
       */
      host: z
        .object({
          /** Where the web process reaches the run process. Never publish this address. */
          url: z.string().url(),
          /** Where the run process reaches the web process, to queue a run's follow-up work. */
          webUrl: z.string().url(),
          /**
           * File with the secret both processes share, 32 characters or more. Its holder can
           * start a run as any user. Every line is accepted and the first is sent, so a new
           * secret is added below, then moved to the top, and the old one removed last.
           */
          tokenFile: z.string().min(1),
          /**
           * How long the run process waits for the web process to queue a run's follow-up work.
           * Work that was not confirmed in time counts as not queued.
           */
          queueTimeoutMs: z.number().int().min(1000).max(300000).default(30000),
          /** How long the run process waits for the web process to answer with a user's token. */
          tokenTimeoutMs: z.number().int().min(1000).max(300000).default(60000),
          /**
           * How long after it has ended a run may still ask for its user's tokens, for background
           * tools that outlive it. Those stop after 30 minutes. A background subagent can take
           * longer than this, and then goes on without new tokens.
           */
          ticketGraceMs: z.number().int().min(0).max(86400000).default(3600000),
          /**
           * MCP servers that are programs (`type: stdio`) run in the run process. How often each
           * side of such a connection says that it is there. Keep it below the time after which a
           * proxy between the two closes a quiet connection.
           */
          programPingMs: z.number().int().min(1000).max(300000).default(15000),
          /** After how long without a sign of the other side the connection and the program end. */
          programIdleMs: z.number().int().min(2000).max(600000).default(45000),
          /**
           * How long the run process goes on trying to record what an answer cost while the web
           * process does not answer, such as during its restart: 60 seconds to stop, and its start.
           */
          chargeAwayMs: z.number().int().min(1000).max(300000).default(180000),
          /**
           * How long it goes on once the web process has answered that it could not record it. The
           * end of the answer waits for this.
           */
          chargeFailedMs: z.number().int().min(1000).max(300000).default(30000),
          /**
           * How long a scheduled run, an event's run, a queued message or a background response
           * waits while no run process takes it, such as during a restart. It is certain then that
           * it has not started. After that it counts as missed. 0 gives up after a few seconds.
           */
          startWithinMinutes: z.number().int().min(0).max(720).default(60),
        })
        .strict()
        .optional(),
      /** Process-wide admission, shared across users, runtimes and resumed turns. */
      sdkHostModels: z
        .object({
          maxConcurrentCalls: z.number().int().min(1).max(10000).default(32),
          maxAdmissionEntries: z.number().int().min(16).max(65536).default(4096),
          maxBufferedRequestBytes: z.number().int().min(1024).max(1073741824).default(67108864),
          timeoutMs: z.number().int().min(100).max(86400000).default(60000),
          maxRequestBytes: z.number().int().min(1024).max(67108864).default(4194304),
          maxResponseBytes: z.number().int().min(1024).max(67108864).default(4194304),
        })
        .strict()
        .optional(),
      /** Native attachment reads; budgets are shared by every run in this server process. */
      sdkHostFiles: z
        .object({
          maxConcurrentOperations: z.number().int().min(1).max(10000).default(32),
          maxBufferedBytes: z.number().int().min(1024).max(1073741824).default(16777216),
          maxSnapshotBytes: z.number().int().min(1024).max(10737418240).default(268435456),
          maxSnapshotFiles: z.number().int().min(1).max(10000).default(128),
          maxFileBytes: z.number().int().min(1).max(1073741824).default(20971520),
          maxChunkBytes: z.number().int().min(1).max(1048576).default(262144),
          timeoutMs: z.number().int().min(100).max(600000).default(60000),
        })
        .strict()
        .optional(),
      /** Trusted server-side SDK modules. Unconfigured runtimes cannot execute. */
      sdkRuntimes: z
        .record(
          z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
          z.union([
            z
              .object({
                module: z.string().min(1),
                roles: z.array(z.string().min(1)).min(1).default(['ADMIN']),
              })
              .strict(),
            z
              .object({
                remote: z
                  .object({
                    url: z
                      .string()
                      .url()
                      .regex(/^wss?:\/\//),
                    secret: z.string().min(1),
                    hostModel: z.boolean().optional(),
                    hostFiles: z.boolean().optional(),
                    recovery: z
                      .object({
                        routes: z
                          .record(
                            z.string().min(1).max(128),
                            z
                              .string()
                              .url()
                              .regex(/^wss?:\/\//),
                          )
                          .optional(),
                        maxDisconnectMs: z.number().int().min(100).max(120000).default(15000),
                        retryDelayMs: z.number().int().min(10).max(10000).default(250),
                        maxJournalBytes: z
                          .number()
                          .int()
                          .min(1024)
                          .max(268435456)
                          .default(67108864),
                      })
                      .strict()
                      .optional(),
                    connectTimeoutMs: z.number().int().min(100).max(120_000).default(10_000),
                    rpcTimeoutMs: z.number().int().min(100).max(600_000).default(60_000),
                    maxFrameBytes: z.number().int().min(1024).max(16_777_216).default(1_048_576),
                    maxBufferedBytes: z.number().int().min(1024).max(67_108_864).default(4_194_304),
                    maxRunMs: z.number().int().min(1000).max(86_400_000).default(600_000),
                  })
                  .strict()
                  .refine(
                    (remote) =>
                      !remote.recovery || remote.recovery.maxDisconnectMs < remote.rpcTimeoutMs,
                    {
                      message: 'SDK recovery window must be shorter than the RPC timeout',
                      path: ['recovery', 'maxDisconnectMs'],
                    },
                  ),
                roles: z.array(z.string().min(1)).min(1).default(['ADMIN']),
              })
              .strict(),
            z
              .object({
                a2a: a2aRuntimeSchema,
                /** What the agent builder calls it. Its id when unset. */
                label: z.string().trim().min(1).max(100).optional(),
                roles: z.array(z.string().min(1)).min(1).default(['ADMIN']),
              })
              .strict(),
          ]),
        )
        .optional(),
      hostFileEdits: hostFileEditLimitsSchema.optional(),
      /** Maximum provider error characters retained in unprotected terminal failures. */
      maxProviderErrorChars: z
        .number()
        .int()
        .min(0)
        .max(1_000_000)
        .default(DEFAULT_MAX_PROVIDER_ERROR_CHARS),
      /** Maximum inactivity between provider response body chunks; 0 disables the idle timeout. */
      modelResponseBodyTimeoutMs: z
        .number()
        .int()
        .min(0)
        .max(86_400_000)
        .default(DEFAULT_AGENT_MODEL_RESPONSE_BODY_TIMEOUT_MS),
      /** Maximum wait for provider response headers; 0 disables the header timeout. */
      modelResponseHeadersTimeoutMs: z
        .number()
        .int()
        .min(0)
        .max(86_400_000)
        .default(DEFAULT_AGENT_MODEL_RESPONSE_HEADERS_TIMEOUT_MS),
      /** Interval between SSE comment frames on a silent chat or agents API stream, so
       * proxies with an idle timeout keep it open; 0 disables the keepalive. */
      streamKeepaliveIntervalMs: z
        .number()
        .int()
        .min(0)
        .max(3_600_000)
        .refine((ms) => ms === 0 || ms >= 1_000, {
          message: 'Use 0 to disable, or at least 1000 ms',
        })
        .default(DEFAULT_STREAM_KEEPALIVE_INTERVAL_MS),
      /** Shared Redis retry window after the first terminalization or drain failure; 0 disables retries. */
      redisFinalizationRecoveryTimeoutMs: z
        .number()
        .int()
        .min(0)
        .max(300_000)
        .default(DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS),
      /** Enabled by default. Only a recorded lease can expire; legacy owners require their normal handoff. A Redis outage does not stop a running owner: only a successor that replaced it does, and the successor's write epoch fences the owner's saves first. Set false to opt out of new leases. */
      redisGenerationLease: z
        .union([
          z.literal(false),
          z.object({
            ttlMs: z
              .number()
              .int()
              .min(1_000)
              .max(120_000)
              .default(DEFAULT_REDIS_GENERATION_LEASE.ttlMs),
            graceMs: z
              .number()
              .int()
              .min(0)
              .max(30_000)
              .default(DEFAULT_REDIS_GENERATION_LEASE.graceMs),
            /** How long a lease must have been expired before another server ends the run as failed. Longer than a Redis failover, or runs that are alive end with it. */
            recoverAfterMs: z
              .number()
              .int()
              .min(5_000)
              .max(600_000)
              .default(DEFAULT_REDIS_GENERATION_LEASE.recoverAfterMs),
            /** How long a run may exist before its first lease. After that its server counts as gone. At least one look for such runs (15 s) and the time a server has to end one (60 s). */
            startWithinMs: z
              .number()
              .int()
              .min(75_000)
              .max(1_200_000)
              .default(DEFAULT_REDIS_GENERATION_LEASE.startWithinMs),
          }),
        ])
        .default(DEFAULT_REDIS_GENERATION_LEASE),
      /** Aggregate parameter schema size and maximum nesting for Responses function tools. */
      responsesToolSchemaLimits: responsesToolSchemaLimitsSchema.optional(),
      toolRating: toolRatingSchema.optional(),
      /** Graph steps an agent run may take; a run with fewer than 1 cannot take a step. */
      recursionLimit: z.number().int().min(1).optional(),
      disableBuilder: z.boolean().optional().default(false),
      /** `stableContext` keeps the prompt prefix stable across turns for provider prompt caching:
       * prompt time is anchored to the conversation start, a later date is announced in history. */
      promptCache: z.object({ stableContext: z.boolean().optional().default(false) }).optional(),
      /** Pictures an agent opened with `read_file` during an answer. */
      viewedPictures: z
        .object({
          /** How many of the newest ones the model keeps seeing in full. Of older ones it keeps a small copy. With 0 it sees each only in the step after the read. */
          keep: z.number().int().min(0).max(10).default(4),
        })
        .optional(),
      /** Prefixes every user message in the prompt with the time it was sent, to the second. */
      promptMessageTimestamps: z.boolean().optional().default(false),
      /** The instructions file (`AGENTS.md`, else `CLAUDE.md`) at each attached workspace root,
       * loaded into the agent's context. Agents without an attached workspace are unaffected. */
      repositoryInstructions: z
        .object({
          /** `false` stops loading for every agent; an agent may also opt out on its own. */
          enabled: z.boolean().optional().default(true),
          /** Read budget, counted from workspace resolution and separate from command execution. */
          timeoutMs: z.number().int().min(100).max(30_000).optional().default(2000),
          /** Bytes of one workspace's file put in context, cut with a notice past it; additional
           * workspaces share one more budget of this size. */
          maxBytes: z
            .number()
            .int()
            .min(1024)
            .max(REPOSITORY_INSTRUCTION_MAX_BYTES)
            .optional()
            .default(REPOSITORY_INSTRUCTION_MAX_BYTES),
          /** Files that may load. A worker offers one per root, `AGENTS.md` before `CLAUDE.md`. */
          files: z
            .array(z.enum(REPOSITORY_INSTRUCTION_FILES))
            .min(1)
            .optional()
            .default([...REPOSITORY_INSTRUCTION_FILES]),
        })
        .optional(),
      /** How long a turn on an attached workspace may spend copying chat attachments into it
       * before the model runs; unfinished copies fall back to a note and retry next turn. */
      workspaceAttachments: z
        .object({
          timeoutMs: z.number().int().min(1_000).max(120_000).optional().default(10_000),
          /** Workspace requests in flight for the turn, across every agent it primes. */
          concurrency: z.number().int().min(1).max(16).optional().default(3),
        })
        .optional(),
      /** Budget and cache configuration for resolving an agent's linked prompt-group
       * instructions. Omitting the block applies the defaults below. */
      linkedInstructions: z
        .object({
          timeoutMs: z.number().int().min(100).max(30_000).optional().default(2000),
          native: z
            .object({
              /** Content cache TTL for a resolved native prompt link; `0` disables the cache. */
              cacheTtlMs: z.number().int().min(0).max(3_600_000).optional().default(300_000),
              /** Max wait for the cache clear a prompt write triggers before the write's
               * response continues without it. */
              cacheClearTimeoutMs: z
                .number()
                .int()
                .min(1)
                .max(30_000)
                .optional()
                .default(DEFAULT_CACHE_CLEAR_TIMEOUT_MS),
            })
            .optional()
            .prefault({}),
          /** Rollout switch for linking an agent's instructions to a Langfuse prompt group. */
          langfuse: z
            .object({
              enabled: z.boolean().optional().default(false),
            })
            .optional()
            .prefault({}),
        })
        .optional(),
      /** Cap on any agent's `recursion_limit` and on `recursionLimit`. */
      maxRecursionLimit: z.number().int().min(1).optional(),
      /** Max cumulative bytes a single streamed tool call's arguments may reach before the run
       * aborts. Defaults to 64 KiB in the agents SDK; `0` disables the guard. */
      maxToolCallArgBytes: z.number().optional(),
      /** Max streamed chunk events per model generation before the run aborts. Off by default. */
      maxDeltaEventsPerTurn: z.number().optional(),
      /** Per-tool overrides of `maxToolCallArgBytes`, keyed by model-facing tool name; `0`
       * disables the guard for that tool only. Merged over LibreChat's shipped default of
       * `{ create_file: 131072 }`. */
      maxToolCallArgBytesByTool: z.record(z.string(), z.number()).optional(),
      /** Characters of retained tool output the save path may tokenize exactly for the
       * context gauge when a turn stops at the tool-call limit (see
       * `retainedToolTokens`). Tokenizing costs ~60 ms/MB and runs once per stopped
       * turn. The ceiling is spent in UTF-8 bytes (ASCII text costs its length), and a
       * long unbroken run of whitespace, letters or punctuation costs the square of
       * its byte length and is charged that way.
       * Past the ceiling the figure is withdrawn rather than estimated, so the
       * gauge under-reports that turn instead of blocking the save. Raise it for
       * deployments whose tools legitimately return more, lower it on slow hardware. */
      maxRetainedToolCountChars: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(DEFAULT_MAX_RETAINED_TOOL_COUNT_CHARS),
      /** Run-local reuse of token counts for unchanged projected text. Zero disables the cache. */
      tokenCountCache: z
        .object({
          maxEntries: z.number().int().min(0).max(4096).optional(),
          maxCodeUnits: z
            .number()
            .int()
            .min(0)
            .max(32 * 1024 * 1024)
            .optional(),
        })
        .optional(),
      maxCitations: z.number().min(1).max(50).optional().default(30),
      maxCitationsPerFile: z.number().min(1).max(10).optional().default(7),
      minRelevanceScore: z.number().min(0.0).max(1.0).optional().default(0.45),
      /** Maximum explicit subagents per agent (`agent_ids` and `graphs`); raised from
       * the shipped default of 10 for orchestration-heavy deployments, bounded by
       * `MAX_SUBAGENTS_CEILING`. */
      maxSubagents: z
        .number()
        .int()
        .min(1)
        .max(MAX_SUBAGENTS_CEILING)
        .optional()
        .default(MAX_SUBAGENTS),
      /** Whether a self-spawned copy of an agent keeps that agent's explicit subagents, so
       * the copy can delegate to them. Off, the copy has the agent's tools only. */
      subagentSelfNesting: z.boolean().optional().default(true),
      /** Let signed-in owners inspect persisted agent sessions from chat. */
      sessionReads: z.boolean().optional().default(false),
      /** Opt in to owner-approved delivery between saved agent chats. */
      sessionSend: z.boolean().optional().default(false),
      sessionStart: z.boolean().optional().default(true),
      /** Hard ceiling in billing credits for supported session recipient runs. Omitted means off. */
      sessionRunBudget: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      /** Operator budgets for enabled reads; omission preserves the built-in limits. */
      sessionReadBudgets: sessionReadBudgetsSchema.optional(),
      /** Live replay retention, publication recovery and process-local cache budgets. */
      subagentActivity: subagentActivityConfigSchema.optional(),
      /** How much of an API run's answer is kept for a chat that somebody opens meanwhile. */
      liveAnswer: liveAnswerConfigSchema.optional(),
      /** Run-scoped file access for explicitly opted-in subagent delegations. */
      fileSharing: z
        .object({
          enabled: z.boolean().optional().default(false),
          allowSiblingSharing: z.boolean().optional().default(false),
          maxFiles: z.number().int().min(1).max(1_000).optional().default(100),
          /** Aggregate disk budget for private output versions retained during a run. */
          maxPrivateBytes: z
            .number()
            .int()
            .min(1)
            .max(10_737_418_240)
            .optional()
            .default(268_435_456),
          ttlMs: z.number().int().min(1).max(86_400_000).optional().default(3_600_000),
        })
        .optional(),
      /** Maximum concurrent Code API uploads per route and authenticated principal. */
      codeApiUploadConcurrency: z.number().int().min(1).max(100).optional().default(3),
      /** Maximum wall-clock time spent waiting on Code API rate limits per operation. */
      codeApiMaxRetryWaitMs: z.number().int().min(0).max(300_000).optional().default(20_000),
      /** Milliseconds a file rejected by the Code API with HTTP 413 stays skipped on that route; 0 disables caching. */
      codeApiTooLargeCacheTtlMs: z
        .number()
        .int()
        .min(0)
        .max(86_400_000)
        .optional()
        .default(900_000),
      /** Maximum entries kept in the in-memory Code API HTTP 413 rejection cache. */
      codeApiTooLargeCacheMaxEntries: z
        .number()
        .int()
        .min(1)
        .max(100_000)
        .optional()
        .default(1_024),
      /** S3 avatar re-signing for agent list responses. */
      avatarRefresh: z
        .object({
          /** Most S3-backed avatars one list response signs and saves; the rest keep their
           *  stored URL until a later response reaches them. Raised when `coverageLimit`
           *  could not remember the rest of the page, so every avatar is still reached. A
           *  page never lists more than 1000 agents, so only a lower value changes anything. */
          maxAgents: z
            .number()
            .int()
            .min(1)
            .max(1_000)
            .optional()
            .default(DEFAULT_AVATAR_REFRESH_MAX_AGENTS),
          /** Avatars signed and saved at the same time. The saves share the database
           *  connection pool, so lower it when refreshes crowd out the rest of the app. */
          batchSize: z
            .number()
            .int()
            .min(1)
            .max(1_000)
            .optional()
            .default(DEFAULT_AVATAR_REFRESH_BATCH_SIZE),
          /** How long an agent counts as refreshed for one user before it is checked again.
           *  A URL that would expire within twice this window is signed again when it is
           *  checked, so keep `S3_URL_EXPIRY_SECONDS` longer than the window. At most seven
           *  days, the longest an S3 signed URL can last. */
          coverageTtlMs: z
            .number()
            .int()
            .min(1)
            .max(604_800_000)
            .optional()
            .default(DEFAULT_AVATAR_REFRESH_COVERAGE_TTL_MS),
          /** Per-agent refresh deadlines remembered for one user across pages. Once this
           *  many are held the oldest are dropped, and a dropped agent is signed and
           *  persisted again when a later page shows it, so deployments whose readers
           *  browse past this many S3-backed avatars should raise it. */
          coverageLimit: z
            .number()
            .int()
            .min(1)
            .max(1_000_000)
            .optional()
            .default(DEFAULT_AVATAR_REFRESH_COVERAGE_LIMIT),
        })
        .optional(),
      allowedProviders: z.array(z.union([z.string(), eModelEndpointSchema])).optional(),
      capabilities: z
        .array(z.nativeEnum(AgentCapabilities))
        .optional()
        .default(defaultAgentCapabilities),
      /** MCP tools added to an agent in the Agent Builder start with Defer Loading on. Only a
       *  starting value, and without effect when the `deferred_tools` capability is off. */
      defaultDeferLoading: z.boolean().optional().default(false),
      builder: agentBuilderConfigSchema.optional(),
      schedule: scheduleToolsConfigSchema.optional(),
      subscribe: subscribeToolsConfigSchema.optional(),
      secrets: agentSecretsConfigSchema.optional(),
      /** Controls which workspace-sharing scopes users may select for stateful code sessions.
       *  Omit this block to preserve the legacy behavior of allowing every scope. */
      statefulCodeSessions: z
        .object({
          allowedEnvironments: z.array(z.enum(STATEFUL_CODE_ENVIRONMENTS)).min(1),
          /** Maximum retained restore receipts per binding; full bindings refuse new restores. */
          restoreReceiptCapacity: z.number().int().min(1).max(256).optional(),
          /** Let new chats pick a machine from their agent's saved allowlist instead of its default.
           * Omission allows it; `false` keeps every agent on its fixed machine. */
          allowEnvironmentSelection: z.boolean().optional(),
          /** Maximum additional machine choices saved on an agent (wire ceiling: 128). */
          maxEnvironmentChoices: z
            .number()
            .int()
            .min(1)
            .max(MAX_AGENT_CODE_ENVIRONMENT_CHOICES)
            .optional(),
          /** Server-only personal worker enrollment policy. Effective principal
           * policy may tighten, but never raise, the deployment ceiling. */
          principalWorkers: z
            .object({
              enabled: z.boolean().optional(),
              /** Defaults to five. Zero disables enrollment; existing machines remain usable. */
              maxPerUser: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
              browserSetup: codeBrowserSetupSchema.optional(),
            })
            .optional(),
          /** Server-only policy letting a conversation's owner move its sealed attached decision
           * onto the environments its agents now use, or recover a missing workspace. Omit to keep
           * sealed decisions immovable. */
          conversationMoves: z
            .object({
              enabled: z.boolean().optional(),
              /** Opt in after every API replica supports attach/detach. Omitted or false keeps
               * the existing move-only policy, including for already-enabled deployments. */
              allowAttachDetach: z.boolean().optional(),
            })
            .optional(),
          /** Operator-managed execution environments. Attached entries route to a
           * Code API deployment backed by an outbound librechat-code worker. */
          environments: z
            .array(
              z.object({
                id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
                name: z.string().min(1).max(100),
                type: z.enum(['managed', 'attached']),
                baseURL: codeEnvironmentBaseURLSchema,
                default: z.boolean().optional(),
                /** Server-only outbound worker route. Removed from public config. */
                workerId: z
                  .string()
                  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
                  .optional(),
                /** Distinguishes operator policy from a principal-authorized
                 * environment merged into request-scoped server config. */
                owner: z.enum(['deployment', 'principal']).optional().default('deployment'),
                /** Administrator-controlled user-tunable settings. Only fields
                 * represented here may be changed by a principal. */
                configSchema: codeEnvironmentUserConfigSchema.optional(),
                /** Request-scoped effective settings for a principal-owned environment.
                 * Deployment config should define defaults through configSchema instead. */
                settings: codeEnvironmentUserSettingsSchema.optional(),
                /** Server-only enrollment metadata. `tokenEnv` names an
                 * environment variable and never contains the token itself. */
                pairing: z
                  .object({
                    workerId: z
                      .string()
                      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
                      .optional(),
                    allowPrincipalWorkers: z.boolean().optional().default(false),
                    tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
                  })
                  .superRefine((pairing, pairingContext) => {
                    if (pairing.workerId != null || pairing.allowPrincipalWorkers === true) {
                      return;
                    }
                    pairingContext.addIssue({
                      code: z.ZodIssueCode.custom,
                      message: 'Pairing requires a workerId or principal workers',
                    });
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .superRefine((value, context) => {
          if (!value?.environments) return;
          const ids = new Set<string>();
          let defaults = 0;
          let executableEnvironments = 0;
          for (const environment of value.environments) {
            const pairingOnly =
              environment.pairing?.allowPrincipalWorkers === true &&
              environment.pairing.workerId == null &&
              environment.workerId == null;
            if (environment.pairing != null && environment.type !== 'attached') {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Only attached code environments may configure pairing',
                path: ['environments', environment.id, 'pairing'],
              });
            }
            if (environment.pairing != null && environment.owner !== 'deployment') {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Only deployment-owned code environments may configure pairing',
                path: ['environments', environment.id, 'pairing'],
              });
            }
            if (
              environment.pairing != null &&
              !isSecureCodeEnvironmentControlURL(environment.baseURL)
            ) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Paired code environments require HTTPS outside loopback development',
                path: ['environments', environment.id, 'baseURL'],
              });
            }
            if (
              environment.workerId != null &&
              environment.pairing?.workerId != null &&
              environment.workerId !== environment.pairing.workerId
            ) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Code environment workerId must match pairing.workerId',
                path: ['environments', environment.id, 'workerId'],
              });
            }
            if (pairingOnly && environment.default === true) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'Pairing-only code control planes cannot be execution defaults',
                path: ['environments', environment.id, 'default'],
              });
            }
            if (ids.has(environment.id)) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Duplicate code environment id: ${environment.id}`,
                path: ['environments'],
              });
            }
            ids.add(environment.id);
            if (!pairingOnly) {
              executableEnvironments += 1;
              if (environment.default === true) defaults += 1;
            }
          }
          if (executableEnvironments > 0 && defaults !== 1) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'Exactly one stateful code environment must be the default',
              path: ['environments'],
            });
          }
        })
        .optional(),
      /** Optional trusted origin for in-process agent event delivery. */
      eventDriven: z
        .object({
          selfUrl: z.string().url().optional(),
          /** Days a dead-lettered trigger delivery stays available for operator review and
           * requeue before it is removed with its event payload. Unset keeps dead letters until
           * an operator acts. */
          deadLetterRetentionDays: z.number().int().min(1).max(3650).optional(),
          /** Minutes after a queued turn's admission started before an admission that was
           * never confirmed is given up. The turn is then shown as not confirmed delivered,
           * stops holding its conversation's queue, is never sent again on its own, and its
           * owner can remove it. It must outlast a generation's running-job lifetime (20
           * minutes), so a late confirmation can no longer arrive. Default 30. */
          queuedTurnUnconfirmedAfterMinutes: z.number().int().min(25).max(10080).optional(),
          /** Every replica keeps polling Mongo as a crash-recovery fallback. Wakes
           * keep local delivery prompt; these caps bound work missed across replicas. */
          idlePolling: z
            .object({
              deliveryMaxIntervalMs: z
                .number()
                .int()
                .min(1_000)
                .max(300_000)
                .optional()
                .default(15_000),
              queuedTurnMaxIntervalMs: z
                .number()
                .int()
                .min(30_000)
                .max(300_000)
                .optional()
                .default(120_000),
              maintenanceMaxIntervalMs: z
                .number()
                .int()
                .min(30_000)
                .max(300_000)
                .optional()
                .default(120_000),
              /** Longest a background or subagent completion re-checks whether its
               * result and parent turn are ready. The events it waits on expedite it,
               * so this bounds missed signals rather than normal delivery latency. */
              completionWaitMaxIntervalMs: z
                .number()
                .int()
                .min(5_000)
                .max(300_000)
                .optional()
                .default(60_000),
              /** One deployment-wide ceiling for the idle back-off of every recovery loop: agent
               * delivery claims, maintenance and queued-turn recovery (while set it replaces
               * `deliveryMaxIntervalMs`, `maintenanceMaxIntervalMs` and `queuedTurnMaxIntervalMs`),
               * the code-environment reconciler, the MCP authorization retry and the scheduled-chat
               * erasure sweep. The background completion wait keeps `completionWaitMaxIntervalMs`.
               * A loop never waits less than its own interval, so a low value keeps it at its base
               * cadence. Unset keeps each loop's default. A quiet single-instance deployment can set
               * 900000 to trade slower pickup of work another process left behind for fewer idle
               * database reads. Read once at startup. */
              maxIntervalMs: z
                .number()
                .int()
                .min(1000)
                .max(MAX_IDLE_POLLING_INTERVAL_MS)
                .optional(),
            })
            .optional(),
        })
        .optional(),
      /** Bounds the renewal of a person's automations that follows their sign-in. */
      signInRenewal: z
        .object({
          /** Automations of one kind renewed at once for one sign-in. Default 4. */
          concurrency: z.number().int().min(1).max(50).optional(),
          /** Longest one sign-in's renewal may take, in seconds; what is left waits for the
           *  next sign-in. Default 30. */
          timeoutSeconds: z.number().int().min(1).max(600).optional(),
        })
        .optional(),
      /** Agent events: deliveries an outside service signs and posts, such as a review on a pull
       *  request, read into the events an agent can be subscribed to. Off unless `enabled` is
       *  true. Read from librechat.yaml only: the credentials named here belong to the whole
       *  deployment, so no config document can change where they are sent. */
      events: z
        .object({
          /** Turn on only once every replica runs a version that knows event subscriptions: an
           *  older replica would run a subscription's delivery without its grant. */
          enabled: z.boolean().optional().default(false),
          /** Allow owner-initiated event runs once every replica supports manual admission. */
          manualRuns: z.boolean().optional(),
          maxPerUser: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
          /** Largest webhook body accepted at `POST /api/agents/events/in/:provider`, in bytes;
           *  a longer one is refused with 413 before it is read further or parsed. Default
           *  1048576 (1 MiB), about four times the largest catalog delivery. GitHub sends
           *  nothing over 25 MB. */
          maxBodyBytes: z.number().int().min(65_536).max(26_214_400).optional(),
          /** Bounds on what one delivery becomes; each default is used when the field is unset. */
          limits: z
            .object({
              /** Longest copy of a review's or a comment's text kept from a delivery, in
               *  characters. The turn links to the full text. Default 2000. */
              excerpt: z.number().int().min(16).max(65_536).optional(),
              /** Linear session context and prompts. Defaults to the configured excerpt limit,
               * or 8192 characters when neither is set. */
              linearSessionPrompt: z.number().int().min(16).max(65_536).optional(),
              /** Most pull requests one finished check suite becomes events for. Default 10. */
              fanout: z.number().int().min(1).max(100).optional(),
            })
            .optional(),
          /** How a subscription's runs are bounded and kept. Each default is used when unset. */
          runs: z
            .object({
              /** Runs one subscription may start in a clock hour when its owner set no cap.
               *  Default 20. */
              perHour: z.number().int().min(1).max(1000).optional(),
              /** The most runs per hour any subscription may start; an owner's higher cap is held
               *  to it. Default 100. */
              maxPerHour: z.number().int().min(1).max(1000).optional(),
              /** Runs in a row that may fail before the subscription is turned off; 0 never turns
               *  it off. Default 5. */
              failures: z.number().int().min(0).max(100).optional(),
              /** Minutes a run may stay active with no live generation before it is ended as
               *  interrupted. Default 30. */
              staleMinutes: z.number().int().min(5).max(1440).optional(),
              /** Runs one pass of the sweep that finishes event runs a key posted, and nobody
               *  reported, reads at most. Default 50. */
              sweepBatch: z.number().int().min(1).max(1000).optional(),
              /** The most of a subscription's runs one request for its history may ask for; a
               *  request for more is refused. Default 20. */
              listed: z.number().int().min(1).max(100).optional(),
              /** The most runs events may have going at once for one person, apart from their
               *  chats; more wait. 0 for no limit. Default 2. */
              concurrentPerUser: z.number().int().min(0).max(1000).optional(),
              /** The same for the whole deployment. Default 20. */
              concurrent: z.number().int().min(0).max(10_000).optional(),
              /** Minutes an event's run may wait for a free place before it is given up as missed.
               *  0 tries it once. Default 60. */
              startWithinMinutes: z.number().int().min(0).max(720).optional(),
              /** The most runs that may wait to start for one subscription or API key; an event
               *  over it is skipped, or refused to an API caller. Default 50. */
              maxWaiting: z.number().int().min(1).max(10_000).optional(),
              /** The same for one person, over all their subscriptions and keys. Default 200. */
              maxWaitingPerUser: z.number().int().min(1).max(100_000).optional(),
            })
            .optional(),
          /** Conditions a subscription may set on the events it acts on. Each default is used
           *  when unset. */
          conditions: z
            .object({
              /** The most conditions one subscription may hold; at most 50. Default 20. */
              maxRules: z.number().int().min(1).max(50).optional(),
            })
            .optional(),
          /** How agents may follow a pull request from a conversation. Each default is used when
           *  unset. */
          /** The record of what each event did for each subscription: matched, skipped and why,
           *  queued, or already handled. Its owner reads it as the subscription's activity. */
          log: z
            .object({
              /** Days an entry is kept before the server removes it. Default 30. */
              retentionDays: z.number().int().min(1).max(365).optional(),
              /** Entries one read of a subscription's activity returns. Default 20. */
              pageSize: z.number().int().min(1).max(100).optional(),
            })
            .optional(),
          watch: z
            .object({
              /** Most pull requests one conversation may follow at once. Default 5. */
              maxPerConversation: z.number().int().min(1).max(50).optional(),
              /** Days a watch lasts before it ends on its own. Default 14. */
              ttlDays: z.number().int().min(1).max(90).optional(),
              /** Seconds the provider's answer that a person may see an item followed with the
               *  `subscribe` tool is reused before it is asked again; 0 asks before every turn.
               *  Someone who lost access can get an event until it lapses. Default 60. */
              accessTtlSeconds: z.number().int().min(0).max(3600).optional(),
            })
            .optional(),
          /** How long events about one pull request are gathered into a single turn. The window
           *  opens with the first event and is not extended by later ones; a turn answers at most
           *  eight events, and a ninth inside the window opens the next turn. Set a window only
           *  once every replica runs a version that knows it: an older replica refuses a gathered
           *  delivery, which then waits as a dead letter. */
          window: z
            .object({
              /** Milliseconds a subscription gathers for when its owner set none. Default 0:
               *  every event starts its own turn at once. */
              defaultMs: z.number().int().min(0).max(3_600_000).optional(),
              /** The longest window any subscription may use; an owner's longer one is held to
               *  it, and 0 turns gathering off for the deployment. Default 300000 (5 minutes). */
              maxMs: z.number().int().min(0).max(3_600_000).optional(),
            })
            .optional(),
          /** The GitHub App the operator registered for events: one app, one webhook secret and
           *  one webhook URL for the deployment. The same app may also be the OAuth client of
           *  `pullRequests`. */
          github: z
            .object({
              /** Environment variable references, never the values. `appId` is the app's ID or
               *  its client ID; `privateKey` is the PEM the app's settings page generated, with
               *  its line breaks kept or written as `\n`. */
              appId: agentEventReferenceSchema,
              privateKey: agentEventReferenceSchema,
              webhookSecret: agentEventReferenceSchema,
              /** The app's OAuth client ID and client secret, as environment variable references.
               *  Binding an installation to a tenant asks GitHub, with the installing admin's
               *  authorization, to verify account ownership or active organization administration.
               *  Organization binding requires Members (read) on the GitHub App. Deliveries
               *  do not need these OAuth credentials. */
              clientId: agentEventReferenceSchema.optional(),
              clientSecret: agentEventReferenceSchema.optional(),
              /** The host the app is registered on: `github.com` by default, a GitHub Enterprise
               *  Server host or a `*.ghe.com` tenant otherwise. */
              host: pullRequestHostSchema.optional(),
              /** Longest one request to GitHub may take, in seconds. Default 10. */
              requestTimeoutSeconds: z.number().int().min(1).max(60).optional(),
              /** How long GitHub's answer that an account may or may not write to a repository
               *  is reused before it is asked again, in seconds; 0 asks for every event. A
               *  collaborator removed meanwhile can still start runs until it lapses. A failed
               *  question is never reused. Default 300. */
              accessTtlSeconds: z.number().int().min(0).max(3600).optional(),
            })
            .optional(),
          /** The Linear OAuth application the operator registered for events: one application
           *  and one webhook signing secret for the deployment. Linear posts to
           *  `/api/agents/events/in/linear`. */
          linear: z
            .object({
              /** Environment variable references, never the values. `webhookSecret` is the
               *  signing secret on the application's page; deliveries are checked with it. */
              webhookSecret: agentEventReferenceSchema,
              /** The application's client ID and client secret, as environment variable
               *  references. Connecting a workspace needs both; deliveries do not. The
               *  application's callback URL is `<DOMAIN_CLIENT>/events/connect/linear`, which
               *  the Event connections dialog shows. */
              clientId: agentEventReferenceSchema.optional(),
              clientSecret: agentEventReferenceSchema.optional(),
              /** How far the time Linear signed into a delivery may be from this server's
               *  clock, either way, in seconds. Linear recommends a minute; a longer tolerance
               *  lets a captured delivery be posted again for longer. Default 60. */
              toleranceSeconds: z.number().int().min(5).max(21_600).optional(),
              /** Longest one request to Linear may take, in seconds. Default 10. */
              requestTimeoutSeconds: z.number().int().min(1).max(60).optional(),
              /** Most workspaces a pause Linear asked for (a rate limit) is remembered for at
               *  once; past it the oldest is forgotten, which costs one refused request if that
               *  workspace is still limited. Default 10,000. */
              pausedWorkspaces: z.number().int().min(100).max(1_000_000).optional(),
              /** How long Linear's answer that someone is or is not a full member of a
               *  workspace is reused before it is asked again, in seconds; 0 asks for every
               *  event. A member made a guest meanwhile can still start runs until it lapses. A
               *  failed question is never reused. Default 300. */
              accessTtlSeconds: z.number().int().min(0).max(3600).optional(),
            })
            .optional(),
          /** Keeps the tokens of installs that act as an app current, such as a Linear
           *  workspace's, whose access token lapses after a day. Runs on one replica at a time.
           *  `intervalMinutes` is how long passes are apart; a token is renewed on one of the
           *  last four passes before it lapses. Default 15. `maxPerPass` is the most installs
           *  of one provider a pass renews, soonest to lapse first; the rest wait for the next
           *  pass. Default 50. */
          renew: z
            .object({
              intervalMinutes: z.number().int().min(5).max(180).optional(),
              maxPerPass: z.number().int().min(1).max(1000).optional(),
            })
            .optional(),
          /** Moves the end of the tool access an owner already gave a subscription each time they
           *  sign in. Nothing new is allowed. Access given for less than 168 hours was made to
           *  end and is left alone. Default true. */
          renewGrantsOnSignIn: z.boolean().optional(),
          /** Asks GitHub to send again the deliveries the webhook failed to take, since GitHub
           *  never retries one on its own. Runs only while events are on and `github` is
           *  configured, on one replica at a time. A redelivery arrives at the webhook signed,
           *  like any other. Each default is used when unset. */
          redeliver: z
            .object({
              /** On unless set to `false`. */
              enabled: z.boolean().optional(),
              /** Minutes between passes; each pass lists the app's recent deliveries once.
               *  Default 15. */
              intervalMinutes: z.number().int().min(5).max(1440).optional(),
              /** How old an event may be and still be asked for again, in hours. GitHub keeps
               *  deliveries three days, seven on Enterprise Server. Default 72. */
              lookbackHours: z.number().int().min(1).max(168).optional(),
              /** Most deliveries asked for again in one pass, oldest event first. Default 100. */
              maxPerPass: z.number().int().min(1).max(1000).optional(),
              /** Most times one event is asked for again; each failed redelivery doubles the
               *  wait before the next. Default 3. */
              maxAttempts: z.number().int().min(1).max(10).optional(),
            })
            .optional(),
          /** Generic sources that sign their deliveries the Standard Webhooks way. A source is a
           *  connection with its own address and secret, so nothing here holds a credential. */
          webhook: z
            .object({
              /** Seconds a delivery's signed time may be behind or ahead of the server's clock;
               *  one outside it is refused, which bounds how long a captured delivery can be
               *  replayed. Default 300. */
              toleranceSeconds: z.number().int().min(1).max(3600).optional(),
              /** Largest body a source's delivery may have, in bytes; `maxBodyBytes` above
               *  still bounds every provider. Default 262144 (256 KiB). */
              maxBodyBytes: z.number().int().min(1024).max(26_214_400).optional(),
              /** Most webhook sources one tenant may have. Default 50. */
              maxSources: z.number().int().min(0).max(1000).optional(),
            })
            .optional(),
          /** How long a subscription's check that an MCP server is ready is reused for the same
           *  owner, server and server settings, in seconds; 0 checks on every delivery. A failed
           *  check is never reused, and a call that finds the owner's sign-in rejected drops it.
           *  Default 300. */
          readyTtlSeconds: z.number().int().min(0).max(3600).optional(),
          /** Allow selecting projects for new event chats. Enable only once every chat
           * consumer supports event projects. Disabling does not clear saved choices. */
          projectSelection: z.boolean().optional(),
          /** Connections as shared credentials. `accessTtlSeconds` is how long an answer that a
           *  subscription's owner may use its connection is reused when an event arrives; 0
           *  checks every time. Only a yes is reused, and a failed check never is, so a
           *  revoked share stops a subscription's runs within this long. Default 60. */
          connections: z
            .object({
              accessTtlSeconds: z.number().int().min(0).max(3600).optional(),
              /** Which kinds of connection may be made: `github_app` and `linear_app` (an
               *  install of the deployment's app), `webhook` (a webhook source) and
               *  `github_token` (a GitHub account's own token, whose repository and organization
               *  webhooks the deployment creates and keeps in line with its subscriptions by
               *  the leader's reconcile job). Default `[github_app, linear_app, webhook]`: token
               *  connections are off until listed. A connection of a kind taken off the list
               *  keeps working; only new ones of that kind are refused. */
              kinds: z.array(z.enum(connectionKinds)).optional(),
              /** How often, in seconds, the leader brings token connections' webhooks in line
               *  with their subscriptions when no change wakes it sooner, and finishes removing
               *  withdrawn ones. Default 60. */
              reconcileSeconds: z.number().int().min(10).max(3600).optional(),
              /** Most token connections one reconcile pass takes; the rest wait for the next.
               *  Default 50. */
              reconcileBatch: z.number().int().min(1).max(1000).optional(),
              /** How long, in minutes, a token connection whose webhooks are in line goes before
               *  it is checked against GitHub again, which repairs a webhook deleted or changed
               *  there. Default 360. */
              refreshMinutes: z.number().int().min(10).max(10_080).optional(),
              /** Most pages of 100 webhooks read from one repository or organization when a
               *  token connection looks for its own; past it the rest are not seen, and that is
               *  logged. Default 10. */
              hookPages: z.number().int().min(1).max(100).optional(),
            })
            .optional(),
        })
        .optional(),
      /** Header pull request chip: finds the pull request for the branch a conversation's code
       *  workspace reports, using a server-held GitHub token. On by default once a token is found
       *  (`token`, else `GITHUB_PULL_REQUEST_TOKEN`, `GITHUB_TOKEN` or `GH_TOKEN`) and a repository
       *  scope is set; `enabled: false` turns it off. */
      pullRequests: z
        .object({
          enabled: z.boolean().optional(),
          /** Where pull requests live: `github` (the default), `gitlab` for merge requests on
           *  gitlab.com or a self-managed GitLab, or `bitbucket` for Bitbucket Cloud. Read from the
           *  YAML only, as `host` is, so an override cannot send the token to another service. */
          provider: z.enum(PULL_REQUEST_PROVIDERS).optional(),
          /** The host the token belongs to: by default `github.com`, `gitlab.com` or `bitbucket.org`
           *  for the provider; a GitHub Enterprise Server or `*.ghe.com` host, or a self-managed
           *  GitLab host. Bitbucket is Cloud only. Read from the YAML only, never an override. */
          host: pullRequestHostSchema.optional(),
          /** Environment variable reference holding a read-only GitHub token, e.g.
           *  `${GITHUB_PULL_REQUEST_TOKEN}`. Never the token itself. Optional: without it the first
           *  of `GITHUB_PULL_REQUEST_TOKEN`, `GITHUB_TOKEN` and `GH_TOKEN` that is set is used. */
          token: pullRequestTokenReferenceSchema.optional(),
          /** Lets each user connect their own account, so lookups use that user's token, rate
           *  limit and repository access instead of the server's. Read from the YAML only, as
           *  `provider` and `host` are. Register `<DOMAIN_SERVER>/api/pull-requests/oauth/callback`
           *  as the callback URL. On GitHub, a GitHub App with read-only permissions is the
           *  recommended client: its user tokens need no scope. A connection belongs to the app
           *  it was made with: changing `clientId`, `provider` or `host` asks users to connect
           *  again. A grant made with another `clientId`, provider or host is never used and
           *  expires with `retentionDays`. A changed `scope` applies to new connections only.
           *  Disconnecting removes every grant of the user. */
          oauth: z
            .object({
              /** Environment variable references, never the values. */
              clientId: pullRequestTokenReferenceSchema,
              clientSecret: pullRequestTokenReferenceSchema,
              /** Space separated scopes to request. Defaults: none on GitHub, `read_api` on
               *  GitLab, and the consumer's own on Bitbucket. */
              scope: z
                .string()
                .trim()
                .max(256)
                .regex(/^[A-Za-z0-9_:.\- ]*$/)
                .optional(),
              /** Minutes a user may take to approve the connection at the provider. Default 10. */
              flowTimeoutMinutes: z.number().int().min(1).max(60).optional(),
              /** Seconds a code exchange or token refresh may take. Default 10. */
              requestTimeoutSeconds: z.number().int().min(1).max(60).optional(),
              /** Days a connection is kept without being used; every use extends it. Default 180. */
              retentionDays: z.number().int().min(1).max(3650).optional(),
            })
            .optional(),
          /** Repositories the token may be used for, as `owner/name` or `owner/*`. A worker reports
           *  its own repository, so without this list a user could point the server's token at any
           *  repository it can read. */
          allowedRepositories: z.array(pullRequestRepositorySchema).max(256).optional(),
          /** Look up every repository a worker reports, limited only by what the token can read.
           *  Off by default: a worker names its own repository, so with this on any user can point
           *  the server's token at any repository it can see. Use a read-only token scoped to the
           *  repositories you are willing to show. */
          allowAllRepositories: z.boolean().optional(),
          /** Seconds a looked-up pull request is reused before GitHub is asked again. */
          cacheTtlSeconds: z.number().int().min(5).max(3600).optional().default(30),
          /** Pull requests cached per credential before the oldest is evicted. Size it to the
           *  distinct repository and branch combinations seen within one cache lifetime, or fresh
           *  results are evicted and GitHub is asked again. */
          cacheMaxEntries: z.number().int().min(10).max(100_000).optional().default(500),
          /** Credentials whose results are cached at once; past it the one idle longest is dropped.
           *  Deployment-wide: when principals configure different values, the largest applies.
           *  Raise it when many tenants each configure their own token. */
          cacheMaxCredentials: z.number().int().min(1).max(10_000).optional().default(256),
          /** Pull request lookups a single sidebar request runs at once. Each lookup is a few
           *  GitHub requests, so this bounds how hard one request leans on the token. */
          maxConcurrentLookups: z.number().int().min(1).max(16).optional().default(4),
          /** Seconds one sidebar request may stay open in total, whatever its lookups are doing. */
          batchTimeoutSeconds: z
            .number()
            .int()
            .min(1)
            .max(PULL_REQUEST_BATCH_TIMEOUT_MAX_SECONDS)
            .optional()
            .default(20),
          /** Longest one GitHub request may take. Raise it behind a slow proxy. */
          requestTimeoutSeconds: z.number().int().min(1).max(60).optional().default(10),
          /** Longest a whole lookup, every request together, may hold the header request. */
          lookupTimeoutSeconds: z.number().int().min(1).max(120).optional().default(30),
          /** Pages of 100 check runs read before the rollup is reported as still running. */
          maxCheckRunPages: z.number().int().min(1).max(50).optional().default(10),
          /** Pull requests listed per state when matching a branch's history to the commit a chat
           *  last ran at. Raise it for branch names that are reused many times. */
          maxCandidatePullRequests: z.number().int().min(1).max(100).optional().default(10),
          /** Pages of those candidates read per state, so a branch name reused more often than one
           *  page holds can still reach an older match. Each page is one request. */
          maxCandidatePages: z.number().int().min(1).max(10).optional().default(1),
          /** Candidates compared with that commit before the search gives up. Each is one request. */
          maxHeadComparisons: z.number().int().min(0).max(20).optional().default(3),
          /** Share looked-up pull requests and GitHub rate limit cooldowns between replicas
           *  through Redis, so each replica does not spend the token on the same answer. Takes
           *  effect only when the deployment runs with Redis (`USE_REDIS`); each replica keeps its
           *  own in-memory cache either way. Only found pull requests and rate limits are shared;
           *  a failed lookup stays with the replica that saw it. */
          sharedCache: z.boolean().optional().default(false),
          /** Longest one shared cache read or write may take, in milliseconds, before a lookup
           *  carries on without it, so a slow Redis cannot hold the header request. A command
           *  still queued at that point, as during a disconnect, is dropped rather than sent later. */
          sharedCacheTimeoutMs: z.number().int().min(10).max(5000).optional().default(250),
          /** Redis keys the shared cache uses at most, for results and again for rate limits:
           *  each goes in a slot picked from its key, replacing what was there. Read from the
           *  YAML only, so every replica and principal addresses the same slot for a lookup. */
          sharedCacheSlots: z.number().int().min(64).max(1_000_000).optional().default(65_536),
        })
        .optional(),
      /** Conversational background-task delivery policy. Automatic completion wakeups are
       * enabled unless an administrator explicitly restores poll-only behavior. */
      backgroundTasks: z
        .object({
          completionWakeups: z.boolean().optional().default(true),
          /** Maximum terminal output copied into the private completion receipt.
           * Generated files remain governed by their separate attachment policy. */
          completionResultMaxChars: z
            .number()
            .int()
            .min(1)
            .max(AGENT_BACKGROUND_COMPLETION_RESULT_MAX_CHARS_HARD_MAX)
            .optional()
            .default(AGENT_BACKGROUND_COMPLETION_RESULT_MAX_CHARS_DEFAULT),
          /** Set `false` while replicas older than receipt batching still serve
           * traffic; those replicas cannot read batched (v3) receipts. */
          completionReceiptBatching: z
            .boolean()
            .optional()
            .default(AGENT_BACKGROUND_COMPLETION_RECEIPT_BATCHING_DEFAULT),
          /** Maximum added wait for compatible tool results once a ready tool completion reaches the
           * resolver for an idle parent, after existing queue ordering. Defaults to 10 s,
           * capped at 30 s. Zero disables the wait. */
          completionSettleMs: z
            .number()
            .int()
            .min(0)
            .max(AGENT_COMPLETION_SETTLE_MS_MAX)
            .optional()
            .default(AGENT_COMPLETION_SETTLE_MS_DEFAULT),
          /** Maximum compatible sibling results in one continuation. */
          /** Maximum completed background turns a stale foreground send may follow. Defaults to 16. */
          completionAppendMaxTurns: z.number().int().min(1).max(32).optional(),
          completionResultBatchSize: z.number().int().min(1).max(16).optional().default(8),
          /** Cooperative cancellation for process-local ordinary tools. Off
           * by default so existing deployments opt into the new control. */
          ordinaryToolCancellation: z.boolean().optional().default(false),
          /** During graceful shutdown, how long an interrupted background tool gets to
           * settle on its own before its result is recorded as interrupted. */
          shutdownInterruptGraceMs: z
            .number()
            .int()
            .min(0)
            .max(60_000)
            .optional()
            .default(AGENT_BACKGROUND_SHUTDOWN_INTERRUPT_GRACE_MS_DEFAULT),
          /** Longest a `check_background_task` call with `wait_s` holds before returning the
           * current status. Zero disables waiting, so every check is an instant poll. */
          maxWaitMs: z
            .number()
            .int()
            .min(0)
            .max(AGENT_BACKGROUND_MAX_WAIT_MS_DEFAULT)
            .optional()
            .default(AGENT_BACKGROUND_MAX_WAIT_MS_DEFAULT),
          /** How long a run of the agents API waits in all for the tools it started in the
           * background once its model has answered. The model then reads their results and
           * finishes the same answer. What still runs at the limit is cancelled. An approval
           * starts the time again. Defaults to 10 minutes, capped at 30. Zero cancels at once. */
          runEndWaitMs: z
            .number()
            .int()
            .min(0)
            .max(AGENT_BACKGROUND_RUN_END_WAIT_MS_MAX)
            .optional()
            .default(AGENT_BACKGROUND_RUN_END_WAIT_MS_DEFAULT),
        })
        .optional(),
      skills: z
        .object({
          maxCatalogSkills: z.number().int().min(1).max(100).optional(),
          maxCatalogDescriptionChars: z
            .number()
            .int()
            .min(1)
            .max(SKILL_DESCRIPTION_MAX_LENGTH)
            .optional(),
          /** Which of a skill's files are uploaded to the code environment. `all` includes those
           * under `references/`, `nonReference` always leaves them to `read_file`. When unset,
           * they are uploaded only for a skill that has files under `scripts/`. */
          codeEnvFiles: z.enum(['nonReference', 'all']).optional(),
          learning: skillLearningConfigSchema.optional(),
        })
        .optional(),
      managementApi: managementApiSchema.optional(),
      remoteApi: remoteApiSchema.optional(),
      channels: channelConfigSchema.strict().optional(),
      /** Human-in-the-loop tool approval policy. Off by default. */
      toolApproval: toolApprovalPolicySchema,
      /** Ask User question behavior; see {@link askUserQuestionConfigSchema}. */
      askUserQuestion: askUserQuestionConfigSchema,
      /** Durable checkpointer backing tool-approval and Ask User resume.
       *  Defaults to the app's MongoDB when either flow needs it. */
      checkpointer: checkpointerSchema,
    }),
  )
  .prefault({
    disableBuilder: false,
    capabilities: defaultAgentCapabilities,
    defaultDeferLoading: false,
    maxCitations: 30,
    maxCitationsPerFile: 7,
    minRelevanceScore: 0.45,
    maxSubagents: MAX_SUBAGENTS,
  });

export type TAgentsEndpoint = z.infer<typeof agentsEndpointSchema>;

export const paramDefinitionSchema = z.object({
  key: z.string(),
  description: z.string().optional(),
  type: z.nativeEnum(SettingTypes).optional(),
  default: z.union([z.number(), z.boolean(), z.string(), z.array(z.string())]).optional(),
  showLabel: z.boolean().optional(),
  showDefault: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  range: z
    .object({
      min: z.number(),
      max: z.number(),
      step: z.number().optional(),
      positiveMin: z.number().optional(),
    })
    /** A floor above the ceiling admits nothing but the sentinel, while the
     *  clamp maps every non-negative input onto a maximum the generated schema
     *  then rejects. */
    .refine((value) => value.positiveMin == null || value.positiveMin <= value.max, {
      message: 'range.positiveMin cannot exceed range.max',
      path: ['positiveMin'],
    })
    .optional(),
  enumMappings: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).optional(),
  component: z.nativeEnum(ComponentTypes).optional(),
  optionType: z.nativeEnum(OptionTypes).optional(),
  columnSpan: z.number().int().nonnegative().optional(),
  columns: z.number().int().min(1).max(4).optional(),
  label: z.string().optional(),
  placeholder: z.string().optional(),
  labelCode: z.boolean().optional(),
  placeholderCode: z.boolean().optional(),
  descriptionCode: z.boolean().optional(),
  minText: z.number().optional(),
  maxText: z.number().optional(),
  minTags: z.number().min(0).optional(),
  maxTags: z.number().min(0).optional(),
  includeInput: z.boolean().optional(),
  descriptionSide: z.enum(['top', 'right', 'bottom', 'left']).optional(),
  searchPlaceholder: z.string().optional(),
  selectPlaceholder: z.string().optional(),
  searchPlaceholderCode: z.boolean().optional(),
  selectPlaceholderCode: z.boolean().optional(),
});

export const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 5_000;
export const MAX_MODEL_FETCH_TIMEOUT_MS = 300_000;

export const endpointSchema = baseEndpointSchema.merge(
  z.object({
    name: z
      .string()
      .refine((value) => !eModelEndpointSchema.safeParse(value).success, {
        message: `Value cannot be one of the default endpoint (EModelEndpoint) values: ${Object.values(
          EModelEndpoint,
        ).join(', ')}`,
      })
      .refine((value) => !isRetiredEndpoint(value), 'Reserved retired endpoint name'),
    /** Limit this YAML custom endpoint to one tenant. Omit for deployment-wide endpoints. */
    tenantId: tenantIdSchema.optional(),
    apiKey: z.string(),
    /** Masked preview of the API key, stored at write time so admin
     * reads can show which key is configured without returning the secret. */
    apiKeyPreview: z.string().optional(),
    baseURL: z.string(),
    models: z.object({
      default: z.array(modelItemSchema).min(1),
      fetch: z.boolean().optional(),
      /**
       * Timeout in milliseconds when fetching models from this endpoint.
       * Defaults to 5000 ms (max 300000 ms).
       */
      fetchTimeoutMs: z.number().int().positive().max(MAX_MODEL_FETCH_TIMEOUT_MS).optional(),
      /**
       * Serves `default ∩ fetched` instead of replacing `default` with the
       * fetched list, so endpoints sharing one gateway can each present their
       * own slice of its catalog. Requires `fetch`.
       */
      filter: z.boolean().optional(),
      userIdQuery: z.boolean().optional(),
    }),
    vision: visionSchema,
    iconURL: z.string().optional(),
    modelDisplayLabel: z.string().optional(),
    /**
     * Display labels keyed by model id (`claude-opus-4-8: 'Opus 4.8'`). Purely
     * presentational: the id stays what is declared, matched and sent upstream,
     * and an unlabelled model renders its id.
     */
    modelLabels: z
      .record(
        z.string(),
        z.string().transform((label) => label.trim()),
      )
      .optional(),
    /**
     * Forces the endpoint to use a provider's native client / request format
     * instead of the default OpenAI-compatible client. Currently supports
     * `anthropic`, for endpoints that speak the Anthropic `/v1/messages` API
     * (Anthropic itself or Anthropic-compatible gateways). Omit for
     * OpenAI-compatible endpoints.
     */
    provider: z.literal(EModelEndpoint.anthropic).optional(),
    /**
     * Sends the endpoint's resolved API key (operator or user-provided) as
     * `Authorization: Bearer <key>` instead of `x-api-key` on native Anthropic
     * (`provider: anthropic`) custom endpoints. Default (omitted or `false`)
     * keeps `x-api-key`. Ignored for OpenAI-compatible custom endpoints.
     */
    bearerAuth: z.boolean().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    addParams: addParamsSchema.optional(),
    dropParams: z.array(z.string()).optional(),
    customParams: z
      .object({
        defaultParamsEndpoint: z.string().default('custom'),
        reasoningFormat: eReasoningParameterFormatSchema.optional(),
        reasoningKey: eReasoningResponseKeySchema.optional(),
        /** Replays `reasoning_content` within a run's tool-call turns (e.g. Xiaomi MiMo, Kimi). */
        includeReasoningContent: z.boolean().optional(),
        /** Also reconstructs `reasoning_content` from persisted history across turns (implies `includeReasoningContent`). */
        includeReasoningHistory: z.boolean().optional(),
        paramDefinitions: z.array(paramDefinitionSchema).optional(),
        /**
         * Milliseconds to wait for each request when reading an OpenRouter endpoint's
         * per-model reasoning efforts. Omission keeps 5000.
         */
        reasoningCatalogTimeoutMs: z.number().int().min(500).max(30000).optional(),
        /**
         * Most pages of an OpenRouter endpoint's model catalog to read before treating it as
         * unavailable. Omission keeps 20.
         */
        reasoningCatalogMaxPages: z.number().int().min(1).max(200).optional(),
        /**
         * Milliseconds a failed or unreadable OpenRouter catalog is remembered before it is
         * requested again; 0 retries on every request. Omission keeps 30000.
         */
        reasoningCatalogFailureTtlMs: z.number().int().min(0).max(600000).optional(),
        /**
         * Milliseconds a successfully read OpenRouter catalog is kept before it is read again.
         * Omission keeps 3600000 (one hour).
         */
        reasoningCatalogTtlMs: z.number().int().min(60000).max(86400000).optional(),
      })
      .strict()
      .optional(),
    directEndpoint: z.boolean().optional(),
    /** Marks all models on this custom endpoint as cost-free (zero prompt, completion, and cache rates). */
    freeOfCharge: z.boolean().optional(),
    titleMessageRole: z.enum(['system', 'user', 'assistant']).optional(),
    /** Static per-model token config: context window and per-million-token rates */
    tokenConfig: z
      .record(
        z.string(),
        z.object({
          prompt: z.number(),
          completion: z.number(),
          context: z.number(),
          cacheRead: z.number().optional(),
          cacheWrite: z.number().optional(),
          /** 1-hour prompt cache writes; defaults to twice `prompt` */
          cacheWrite1h: z.number().optional(),
        }),
      )
      .optional(),
  }),
);

export type TEndpoint = z.infer<typeof endpointSchema>;

export const azureEndpointSchema = z
  .object({
    groups: azureGroupConfigsSchema,
  })
  .and(
    /**
     * Azure carries only the base-endpoint fields enumerated here. This is a
     * `.pick()`, NOT an omit, so a field added to `baseEndpointSchema` is
     * silently unavailable on Azure endpoints until it is listed below —
     * unlike `endpoints.all`, which omits and therefore inherits new fields
     * automatically. Keep this list in sync when adding endpoint options.
     */
    endpointSchema
      .pick({
        streamRate: true,
        titleConvo: true,
        titleMethod: true,
        titleModel: true,
        titleModelParameters: true,
        titlePrompt: true,
        titleTiming: true,
        titlePromptTemplate: true,
        activityLabel: true,
        activityModel: true,
        activityModelParameters: true,
        activityEndpoint: true,
        activityPrompt: true,
        activityMaxPerRun: true,
        activityCharLimit: true,
        activityPhaseLabel: true,
        activityPhaseModel: true,
        activityPhaseModelParameters: true,
        activityPhaseEndpoint: true,
        activityPhasePrompt: true,
        activityPhaseMaxPerRun: true,
        reasoningLabel: true,
        reasoningLabelModel: true,
        reasoningLabelModelParameters: true,
        reasoningLabelEndpoint: true,
        reasoningLabelPrompt: true,
        reasoningLabelMinChars: true,
        reasoningLabelUpdateChars: true,
        reasoningLabelUpdateIntervalMs: true,
        reasoningLabelMaxPerRun: true,
        promptCacheKey: true,
        promptCacheScope: true,
        promptCacheRetention: true,
        toolNameMaxLength: true,
        vision: true,
      })
      .partial(),
  );

export type TAzureConfig = Omit<z.infer<typeof azureEndpointSchema>, 'groups'> &
  TAzureConfigValidationResult;

/**
 * A Vertex AI location as it appears in the API host (`<region>-aiplatform.googleapis.com`):
 * letters, digits and hyphens only, so no value can name another host.
 */
export const VERTEX_REGION_PATTERN = /^[A-Za-z0-9-]+$/;

/**
 * A Vertex AI project ID or deployment (model) name, each one segment of the request path:
 * letters, digits, `.`, `_`, `:` (domain-scoped projects), `@` (model versions) and `-`, and not
 * only dots, so no value can leave its segment.
 */
export const VERTEX_PATH_SEGMENT_PATTERN = /^(?!\.+$)[A-Za-z0-9._:@-]+$/;

/**
 * A whole `${VAR}` reference to one environment variable: a name of letters, digits and
 * underscores, with nothing around it. Text that only starts with `${` and ends with `}`
 * (`${A}/x#${A}`) is not one.
 */
export const ENV_VAR_REFERENCE_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** A Vertex AI setting: a value matching `pattern`, or a whole `${VAR}` reference resolved at load. */
function vertexSettingSchema(pattern: RegExp, label: string) {
  return z
    .string()
    .refine((value) => ENV_VAR_REFERENCE_PATTERN.test(value) || pattern.test(value), {
      message: `Must be a valid Vertex AI ${label} or a \${ENV_VAR} reference`,
    });
}

/**
 * Vertex AI model configuration - similar to Azure model config
 * Allows specifying deployment name for each model
 */
export const vertexModelConfigSchema = z
  .object({
    /** The actual model ID/deployment name used by Vertex AI API */
    deploymentName: vertexSettingSchema(VERTEX_PATH_SEGMENT_PATTERN, 'deployment name').optional(),
  })
  .or(z.boolean());

export type TVertexModelConfig = z.infer<typeof vertexModelConfigSchema>;

/**
 * Vertex AI configuration schema for Anthropic models served via Google Cloud Vertex AI.
 * Similar to Azure configuration, this allows running Anthropic models through Google Cloud.
 */
export const vertexAISchema = z.object({
  /** Enable Vertex AI mode for Anthropic (defaults to true when vertex config is present) */
  enabled: z.boolean().optional(),
  /** Google Cloud Project ID (optional - auto-detected from service key file if not provided) */
  projectId: vertexSettingSchema(VERTEX_PATH_SEGMENT_PATTERN, 'project ID').optional(),
  /** Vertex AI region (e.g., 'us-east5', 'europe-west1') */
  region: vertexSettingSchema(VERTEX_REGION_PATTERN, 'region').default('us-east5'),
  /** Optional: Path to service account key file */
  serviceKeyFile: z.string().optional(),
  /** Optional: Default deployment name for all models (can be overridden per model) */
  deploymentName: vertexSettingSchema(VERTEX_PATH_SEGMENT_PATTERN, 'deployment name').optional(),
  /** Optional: Available models - can be string array or object with deploymentName mapping */
  models: z.union([z.array(z.string()), z.record(z.string(), vertexModelConfigSchema)]).optional(),
});

export type TVertexAISchema = z.infer<typeof vertexAISchema>;

/**
 * The deployment name a Vertex AI request for `modelName` sends, which the client puts in the
 * request path as written: a `models` record entry's own `deploymentName`, else the default
 * `deploymentName` for an entry that is `true` or has none, else (a `models` array, an entry set
 * to `false`, a model not listed) the model name itself.
 */
export function getVertexDeploymentName(
  modelName: string,
  vertexConfig?: Pick<TVertexAISchema, 'models' | 'deploymentName'>,
): string {
  const models = vertexConfig?.models;
  if (models == null || Array.isArray(models)) {
    return modelName;
  }
  const modelConfig = models[modelName];
  if (!modelConfig) {
    return modelName;
  }
  if (typeof modelConfig === 'boolean') {
    return vertexConfig?.deploymentName || modelName;
  }
  return modelConfig.deploymentName || vertexConfig?.deploymentName || modelName;
}

export type TVertexModelMap = Record<string, string>;

/**
 * Validated Vertex AI configuration result
 */
export type TVertexAIConfig = TVertexAISchema & {
  isValid: boolean;
  errors: string[];
  modelNames?: string[];
  modelDeploymentMap?: TVertexModelMap;
};

/**
 * Anthropic endpoint schema with optional Vertex AI configuration.
 * Extends baseEndpointSchema with Vertex AI support.
 */
/**
 * A built-in endpoint whose configured `models` list replaces its `*_MODELS`
 * environment list. Read from the per-request config, so principal overrides
 * can narrow it.
 */
export const modelListEndpointSchema = baseEndpointSchema.merge(
  z.object({
    models: z.array(modelItemSchema).optional(),
    vision: visionSchema,
  }),
);

export const googleEndpointSchema = modelListEndpointSchema.extend({
  /** Append Gemini chat models discovered with a server `GOOGLE_KEY` to the default list. */
  fetch: z.boolean().optional(),
  /** USD per million tokens, including an explicit cached-input rate for the billing tier. */
  tokenConfig: z
    .record(
      z.string(),
      z.object({
        prompt: z.number().nonnegative(),
        completion: z.number().nonnegative(),
        cacheRead: z.number().nonnegative(),
      }),
    )
    .optional(),
});

export type TGoogleEndpoint = z.infer<typeof googleEndpointSchema>;
export type TGoogleTokenConfig = NonNullable<TGoogleEndpoint['tokenConfig']>;

export const anthropicEndpointSchema = baseEndpointSchema.merge(
  z.object({
    /** Vertex AI configuration for running Anthropic models on Google Cloud */
    vertex: vertexAISchema.optional(),
    /** Optional: List of available models */
    models: z.array(modelItemSchema).optional(),
    vision: visionSchema,
  }),
);

export type TAnthropicEndpoint = z.infer<typeof anthropicEndpointSchema>;

/** Masked preview of the API key, stored at write time so admin
 * reads can show which key is configured without returning the secret. */
const apiKeyPreviewSchema = z.string().optional();

const ttsOpenaiSchema = z
  .object({
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    apiKey: z.string().optional(),
    apiKeyPreview: apiKeyPreviewSchema,
    model: z.string(),
    voices: z.array(z.string()),
  })
  // Report on apiKey, so a partial override that sets only model still merges with another layer.
  .refine((schema) => schema.apiKey !== undefined || Boolean(schema.url?.trim()), {
    path: ['apiKey'],
    message:
      'speech.tts.openai.apiKey is required when speech.tts.openai.url is not set (OpenAI requires an API key; set url for a self-hosted server)',
  });

const ttsAzureOpenAISchema = z.object({
  instanceName: z.string(),
  apiKey: z.string(),
  apiKeyPreview: apiKeyPreviewSchema,
  deploymentName: z.string(),
  apiVersion: z.string(),
  model: z.string(),
  voices: z.array(z.string()),
});

const ttsElevenLabsSchema = z.object({
  url: z.string().optional(),
  websocketUrl: z.string().optional(),
  apiKey: z.string(),
  apiKeyPreview: apiKeyPreviewSchema,
  model: z.string(),
  voices: z.array(z.string()),
  voice_settings: z
    .object({
      similarity_boost: z.number().optional(),
      stability: z.number().optional(),
      style: z.number().optional(),
      use_speaker_boost: z.boolean().optional(),
    })
    .optional(),
  pronunciation_dictionary_locators: z.array(z.string()).optional(),
});

const ttsLocalaiSchema = z.object({
  url: z.string(),
  apiKey: z.string().optional(),
  apiKeyPreview: apiKeyPreviewSchema,
  voices: z.array(z.string()),
  backend: z.string(),
});

/** Default number of chunked read-aloud requests kept in flight concurrently (1 keeps synthesis serial). */
export const DEFAULT_TTS_PREFETCH_CHUNKS = 1;
/** Hard upper bound on concurrent chunked read-aloud requests. */
export const MAX_TTS_PREFETCH_CHUNKS = 32;

const ttsSchema = z.object({
  allowedAddresses: allowedAddressesSchema,
  /** Longest text one request may synthesize; each 1,000 characters is a separate paid call. */
  maxInputChars: z.number().int().positive().optional(),
  cacheMaxEntries: z.number().int().nonnegative().safe().optional(),
  /** Concurrent chunk requests kept in flight during chunked read aloud; defaults to 1 (serial). */
  prefetchChunks: z.number().int().min(1).max(MAX_TTS_PREFETCH_CHUNKS).optional(),
  openai: ttsOpenaiSchema.optional(),
  azureOpenAI: ttsAzureOpenAISchema.optional(),
  elevenlabs: ttsElevenLabsSchema.optional(),
  localai: ttsLocalaiSchema.optional(),
});

export const STT_LANGUAGE_LOCALE_REGEX = /^[a-z]{2}(-[a-z]{2})?$/i;

export const STT_OPENAI_RESERVED_EXTRA_PARAMS: ReadonlySet<string> = new Set([
  'file',
  'model',
  'language',
  'languages',
  'languages[]',
  'stream',
  'response_format',
  '__proto__',
  'constructor',
  'prototype',
]);

const sttOpenaiExtraParamsSchema = z
  .record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()]))
  .superRefine((params, ctx) => {
    for (const key of Object.keys(params)) {
      if (STT_OPENAI_RESERVED_EXTRA_PARAMS.has(key.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `Reserved field "${key}" is not allowed in extraParams`,
        });
      }
    }
  });

export const DEFAULT_OPENAI_STT_MODEL = 'gpt-transcribe';

/** Resolve after config overrides so a custom URL never inherits the OpenAI default. */
export function resolveOpenAISTTModel({ model, url }: { model?: string | null; url?: string }) {
  if (url?.trim()) {
    return model;
  }
  return model?.trim() || DEFAULT_OPENAI_STT_MODEL;
}

const sttOpenaiSchema = z
  .object({
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    apiKey: z.string().optional(),
    apiKeyPreview: apiKeyPreviewSchema,
    model: z.string().nullish(),
    language: z.string().regex(STT_LANGUAGE_LOCALE_REGEX).optional(),
    extraParams: sttOpenaiExtraParamsSchema.optional(),
  })
  // Report on the model, so an override that supplies only the URL still merges with a later one.
  .refine((schema) => resolveOpenAISTTModel(schema) != null, {
    path: ['model'],
    message: 'speech.stt.openai.model is required when speech.stt.openai.url is set',
  })
  // Report on apiKey, so a partial override that sets only model still merges with another layer.
  .refine((schema) => schema.apiKey !== undefined || Boolean(schema.url?.trim()), {
    path: ['apiKey'],
    message:
      'speech.stt.openai.apiKey is required when speech.stt.openai.url is not set (OpenAI requires an API key; set url for a self-hosted server)',
  });

/** Note: language and extraParams are only supported for the OpenAI provider. */
const sttAzureOpenAISchema = z.object({
  instanceName: z.string(),
  apiKey: z.string(),
  apiKeyPreview: apiKeyPreviewSchema,
  deploymentName: z.string(),
  apiVersion: z.string(),
});

const sttSchema = z.object({
  allowedAddresses: allowedAddressesSchema,
  openai: sttOpenaiSchema.optional(),
  azureOpenAI: sttAzureOpenAISchema.optional(),
});

/**
 * The speech providers a schema actually configures. `allowedAddresses` is transport
 * policy rather than a provider, and a provider key present but empty configures
 * nothing. The speech services accept a schema only when exactly one survives here, so
 * the upload router reads availability from the same list and never routes audio to a
 * transcription that cannot run.
 */
export function listConfiguredSpeechProviders(
  schema?: Record<string, unknown> | null,
): Array<[string, Record<string, unknown>]> {
  if (schema == null) {
    return [];
  }
  return Object.entries(schema).filter(
    ([key, value]) =>
      key !== 'allowedAddresses' &&
      value != null &&
      typeof value === 'object' &&
      Object.keys(value).length > 0,
  ) as Array<[string, Record<string, unknown>]>;
}

/** Whether a speech schema names exactly one usable provider. */
export function isSpeechProviderConfigured(schema?: Record<string, unknown> | null): boolean {
  return listConfiguredSpeechProviders(schema).length === 1;
}

const speechTab = z
  .object({
    conversationMode: z.boolean().optional(),
    advancedMode: z.boolean().optional(),
    speechToText: z
      .boolean()
      .optional()
      .or(
        z.object({
          /** Provider names remain valid for backward compatibility and are normalized for clients. */
          engineSTT: z.enum(['browser', 'external', 'openai', 'azureOpenAI']).optional(),
          languageSTT: z.string().optional(),
          autoTranscribeAudio: z.boolean().optional(),
          decibelValue: z.number().optional(),
          autoSendText: z.number().optional(),
        }),
      )
      .optional(),
    textToSpeech: z
      .boolean()
      .optional()
      .or(
        z.object({
          /** Provider names remain valid for backward compatibility and are normalized for clients. */
          engineTTS: z
            .enum(['browser', 'external', 'openai', 'azureOpenAI', 'elevenlabs', 'localai'])
            .optional(),
          voice: z.string().optional(),
          languageTTS: z.string().optional(),
          automaticPlayback: z.boolean().optional(),
          playbackRate: z.number().min(0.25).max(4).optional(),
          cacheTTS: z.boolean().optional(),
        }),
      )
      .optional(),
  })
  .optional();

export enum RateLimitPrefix {
  FILE_UPLOAD = 'FILE_UPLOAD',
  IMPORT = 'IMPORT',
  TTS = 'TTS',
  STT = 'STT',
  EMAIL_CHANGE = 'EMAIL_CHANGE',
  EMAIL_CHANGE_CONFIRM = 'EMAIL_CHANGE_CONFIRM',
}

export const mcpAppRateLimitSchema = z
  .object({
    resourcesPerMinute: z.number().int().positive().default(120),
    toolCallsPerMinute: z.number().int().positive().default(60),
  })
  .prefault({});

export type TMCPAppRateLimits = z.infer<typeof mcpAppRateLimitSchema>;

/** Per-integration budgets, in milliseconds, for outbound calls that run inside a request.
 *  Omitted keys use the server defaults (`DEFAULT_OUTBOUND_TIMEOUTS_MS` in `@librechat/api`). */
/** Node clamps a timer delay above 2^31 - 1 ms to 1 ms, so larger budgets would fail at once. */
const outboundTimeoutMs = z.number().int().positive().max(2_147_483_647).optional();

export const outboundTimeoutsSchema = z.object({
  /** Entire directory verification phase for a permission update, including token exchange and pages. */
  directoryMs: outboundTimeoutMs,
  /** RAG API queries for file search and message context. */
  ragMs: outboundTimeoutMs,
  /** Each OCR provider call (upload, signed URL, OCR, delete). */
  ocrMs: outboundTimeoutMs,
  /** Each action (OpenAPI tool) HTTP call. */
  actionsMs: outboundTimeoutMs,
  /** The OpenAI moderation check that runs before a chat turn. */
  moderationMs: outboundTimeoutMs,
  /** Generating an Agent conversation title, which runs on its own after the reply. */
  titleMs: outboundTimeoutMs,
  /** Reading a stored image, by URL or from blob storage, to encode it for a provider. */
  imageFetchMs: outboundTimeoutMs,
  /** Reading a stored document, audio or video file from storage to encode it for a provider. */
  fileFetchMs: outboundTimeoutMs,
  /** Each call a built-in tool makes to its API (weather, Wolfram, web search). */
  toolsMs: outboundTimeoutMs,
  /** Each text-to-speech or speech-to-text provider request. */
  speechMs: outboundTimeoutMs,
  /** Each Stable Diffusion, `image_gen_oai`, or `image_edit_oai` request. */
  imageGenerationMs: outboundTimeoutMs,
});

/** Retention for the write-only GENERAL violation log kept per user. */
export const violationLogSchema = z.object({
  /** Newest entries kept per user; older ones are dropped on the next append. */
  maxEntries: z.number().int().positive().optional(),
});

export type TOutboundTimeouts = z.infer<typeof outboundTimeoutsSchema>;

const lookupConcurrency = z.number().int().min(1).max(32).optional();

/** Upper bounds on independent lookups a request runs at once. Omitted keys use the server
 *  defaults (`DEFAULT_LOOKUP_CONCURRENCY` in `@librechat/api`); `1` restores serial lookups. */
export const lookupConcurrencySchema = z.object({
  /** Principal verification and provisioning during permission updates. */
  permissionPrincipalLookups: lookupConcurrency,
  /** Connected agents initialized together per level while discovering a handoff graph. */
  connectedAgentLoads: lookupConcurrency,
  /** MCP tool catalog reads when assembling an agent's tools. */
  mcpCatalogLookups: lookupConcurrency,
  /** Model spec skill name resolutions. */
  skillNameLookups: lookupConcurrency,
  /** Bundled skill file inspections before a skill is primed. */
  skillFileInspections: lookupConcurrency,
  /** Agent reads while building the resume snapshot of a paused run. */
  resumeAgentLoads: lookupConcurrency,
  /** Generated code output downloads prefetched before a tool result returns to the model. */
  codeOutputDownloads: lookupConcurrency,
});

export type TLookupConcurrency = z.infer<typeof lookupConcurrencySchema>;

const switchedOff = z.literal([false, 0]);
const rangeFactor = z.union([switchedOff, z.number().min(1)]).optional();

export const rateLimitSchema = z.object({
  /** Counts sign-in and account requests per IPv6 range too, next to the limit of one address.
   *  `false` or `0` switches both factors off. */
  ipv6Range: z
    .union([
      switchedOff,
      z
        .object({
          /** Prefix length of a range, /48 to /64; default 56. */
          prefix: z.number().int().min(48).max(64).optional(),
          /** How many times the limit of one address a range gets for failed password sign-ins,
           *  two-factor codes and two-factor setup before sign-in; default 10. */
          signInFactor: rangeFactor,
          /** The same for every registration, password reset, email verification and email change
           *  confirmation; default 0, which is off. */
          accountFactor: rangeFactor,
        })
        .strict(),
    ])
    .optional(),
  twoFactorManagement: z
    .object({
      /** Shared budget; setup needs enable, verify, and confirm within five minutes. */
      requestsPerFiveMinutes: z.number().int().min(3).optional().default(7),
    })
    .optional(),
  agentEvents: z
    .object({
      userMax: z.number().int().positive().optional(),
      userWindowInMinutes: z.number().positive().optional(),
    })
    .optional(),
  /** Runs started through the agents API (`/api/agents/v1/chat/completions` and `/responses`). */
  agentRuns: z
    .object({
      /** Runs one user may start per window, across all of their keys; default 40. */
      userMax: z.number().int().positive().optional(),
      userWindowInMinutes: z.number().positive().optional(),
      /** Runs one API key may start per window; default 40. */
      keyMax: z.number().int().positive().optional(),
      keyWindowInMinutes: z.number().positive().optional(),
      /** Runs one user may have in flight at once, across replicas; default 10. */
      concurrentMax: z.number().int().positive().optional(),
      /** Seconds an in-flight slot survives without renewal, bounding a crashed replica's hold; default 300. */
      concurrentLeaseInSeconds: z.number().int().min(30).optional(),
    })
    .optional(),
  /** Limits GET /prompts/groups/:groupId/resolve; keyed by the authenticated user. */
  promptResolve: z
    .object({
      userMax: z.number().int().positive().optional(),
      userWindowInMinutes: z.number().positive().optional(),
    })
    .optional(),
  fileUploads: z
    .object({
      ipMax: z.number().optional(),
      ipWindowInMinutes: z.number().optional(),
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
  conversationsImport: z
    .object({
      ipMax: z.number().optional(),
      ipWindowInMinutes: z.number().optional(),
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
  tts: z
    .object({
      ipMax: z.number().optional(),
      ipWindowInMinutes: z.number().optional(),
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
  stt: z
    .object({
      ipMax: z.number().optional(),
      ipWindowInMinutes: z.number().optional(),
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
  mcpApps: mcpAppRateLimitSchema.unwrap().optional(),
  /** Requesting a change of the registered email; keyed by the authenticated user. */
  emailChange: z
    .object({
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
  /** Confirming one; the endpoint is unauthenticated, so the source address is bounded too. */
  emailChangeConfirm: z
    .object({
      ipMax: z.number().optional(),
      ipWindowInMinutes: z.number().optional(),
      userMax: z.number().optional(),
      userWindowInMinutes: z.number().optional(),
    })
    .optional(),
});

export function resolveMCPAppRateLimits(
  rateLimits?: z.input<typeof rateLimitSchema>,
): TMCPAppRateLimits {
  return mcpAppRateLimitSchema.parse(rateLimits?.mcpApps);
}

export enum EImageOutputType {
  PNG = 'png',
  WEBP = 'webp',
  JPEG = 'jpeg',
}

/** Schemes a configured link may use: web pages, and the mail and phone links that run no script. */
const LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
/**
 * A link's scheme as a reader finds it. It skips what either reader strips from the front: the
 * WHATWG URL parser strips C0 controls and spaces, and `String.prototype.trim()` (which clients
 * apply first) strips Unicode white space such as U+00A0, U+FEFF, U+2028 and U+3000; skipping
 * both at once covers either reader, and either order. Inside the scheme it allows the tabs and
 * newlines the URL parser removes. Only the front of a link decides its scheme, so the match is
 * anchored there and ends with the scheme: the skipped characters cannot start a scheme, so a
 * failed match gives each one back once, and nothing after the scheme is read at all.
 */
// eslint-disable-next-line no-control-regex
const URL_SCHEME = /^[\u0000-\u0020\s]*([a-z][a-z\d+.\t\n\r-]*):/i;
const URL_TAB_OR_NEWLINE = /[\t\n\r]/g;

/**
 * Whether a configured link, such as a privacy policy or terms of service `externalUrl`, may be
 * rendered as an `href` on the app's pages, the signed-out sign-in page included: an http(s),
 * `mailto:` or `tel:` URL, a URL relative to the app (which keeps the page's http(s) scheme),
 * or a blank value, which publishes no link. The scheme is read the way the URL parser browsers
 * use reads it, after the trimming clients apply, so letter case, white space (Unicode white
 * space included) and control characters cannot disguise one that runs script, such as
 * `javascript:` or `data:`. Only the scheme is judged: a malformed http(s) URL is not opened by
 * a browser at all, so it stays accepted as it always was.
 */
export function isSafeLinkUrl(url: string): boolean {
  const scheme = URL_SCHEME.exec(url)?.[1];
  return scheme == null || LINK_SCHEMES.has(scheme.replace(URL_TAB_OR_NEWLINE, '').toLowerCase());
}

const linkUrlSchema = z
  .string()
  .refine(isSafeLinkUrl, { message: 'must be an http(s), mailto: or tel: URL, or a relative URL' });

/**
 * Whether a configured brand image URL may become an `<img>` or icon `<link>` source: an http(s)
 * URL or a path relative to the app. Other schemes (`data:`, `javascript:`, `blob:`) and
 * protocol-relative `//host` URLs are refused, and the scheme is read the way
 * {@link isSafeLinkUrl} reads it.
 */
export function isSafeImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || /^[/\\]{2}/.test(trimmed)) {
    return false;
  }
  const scheme = URL_SCHEME.exec(trimmed)?.[1];
  return scheme == null || /^https?$/i.test(scheme.replace(URL_TAB_OR_NEWLINE, ''));
}

const imageUrlSchema = z
  .string()
  .refine(isSafeImageUrl, { message: 'must be an http(s) URL or a path relative to the app' });

/** Where the LibreChat logo shows, and what shows instead. Each field is independent. */
export const logoSchema = z.object({
  /** Replaces the logo on sign-in, registration, OAuth and channel-link pages. */
  url: imageUrlSchema.optional(),
  /** Shown instead of `url` in dark mode. */
  darkUrl: imageUrlSchema.optional(),
  /** Replaces the browser tab and home screen icon. Read once at server start. */
  iconUrl: imageUrlSchema.optional(),
});

export type TLogoConfig = z.infer<typeof logoSchema>;

const termsOfServiceSchema = z.object({
  externalUrl: linkUrlSchema.optional(),
  openNewTab: z.boolean().optional(),
  modalAcceptance: z.boolean().optional(),
  modalTitle: z.string().optional(),
  modalContent: z.string().or(z.array(z.string())).optional(),
});

export type TTermsOfService = z.infer<typeof termsOfServiceSchema>;

export const mcpRefreshDefaults = {
  toolsRefreshInterval: 5 * 60 * 1000,
  statusRefreshInterval: 30 * 1000,
};

/** Default confirmation window for a client-side steer escalation arm. */
export const DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS = 10_000;
export const DEFAULT_QUEUED_TURN_RECONCILIATION_TIMEOUT_MS = 60_000;
/** Last-resort expiry of the client's per-pane queued-send lock. */
export const DEFAULT_QUEUED_SEND_LOCK_TIMEOUT_MS = 60_000;
/** How many recently touched files the composer palette offers to reuse. */
export const DEFAULT_COMPOSER_RECENT_FILES = 5;
/** Milliseconds a left conversation's message history stays cached in the browser. */
export const DEFAULT_HISTORY_CACHE_TTL_MS = 60_000;
/** Most recently left conversations whose message history keeps that grace. */
export const DEFAULT_HISTORY_CACHE_RECENT = 1;
/** Estimated payload bytes retained across inactive conversation histories. */
export const DEFAULT_HISTORY_CACHE_MAX_BYTES = 8 * 1024 * 1024;

const mcpServersSchema = z
  .object({
    /** Foreground polling intervals in milliseconds; 0 disables polling. */
    toolsRefreshInterval: z.number().int().nonnegative().max(2_147_483_647).optional(),
    statusRefreshInterval: z.number().int().nonnegative().max(2_147_483_647).optional(),
    placeholder: z.string().optional(),
    /** Shows each server's support contact, or its owner's name as a fallback, on MCP cards
     *  and detail views, and the contact fields in the server editor. Off when unset. */
    contacts: z.boolean().optional(),
    use: z.boolean().optional(),
    create: z.boolean().optional(),
    share: z.boolean().optional(),
    shareGroups: z.boolean().optional(),
    public: z.boolean().optional(),
    configureObo: z.boolean().optional(),
    trustCheckbox: z
      .object({
        label: localizedStringSchema.optional(),
        subLabel: localizedStringSchema.optional(),
      })
      .optional(),
  })
  .optional();

/** Values the trace viewer uses for any `interface.traceViewer` field left unset. */
export const traceViewerDefaults = {
  enabled: false,
  showInputOutput: false,
  showToolNames: false,
  maxRecords: 1000,
  maxContentLength: 50_000,
  requestsPerMinute: 30,
  requestTimeoutMs: 10_000,
} as const;

type TraceViewerLimitField =
  | 'maxRecords'
  | 'maxContentLength'
  | 'requestsPerMinute'
  | 'requestTimeoutMs';

/** Inclusive bounds for the numeric `interface.traceViewer` fields. */
export const traceViewerLimits: Readonly<
  Record<TraceViewerLimitField, { readonly min: number; readonly max: number }>
> = {
  maxRecords: { min: 1, max: 10_000 },
  maxContentLength: { min: 1, max: 1_000_000 },
  requestsPerMinute: { min: 1, max: 1000 },
  requestTimeoutMs: { min: 1000, max: 300_000 },
};

const boundedIntegerSchema = (field: TraceViewerLimitField) =>
  z.number().int().min(traceViewerLimits[field].min).max(traceViewerLimits[field].max).optional();

const traceViewerSchema = z.object({
  /** Shows the conversation trace control for traces this deployment exported. */
  enabled: z.boolean().optional(),
  /** Returns observation input, output and metadata in the record inspector. */
  showInputOutput: z.boolean().optional(),
  /**
   * Names the tools of each tool round from the tracing backend's own record of the round, at the
   * cost of further backend reads per listed page, which carry each round's input and output.
   * Off, a round is named only when the chat's messages can be matched to the trace.
   */
  showToolNames: z.boolean().optional(),
  /** Observations read from the tracing backend per request. */
  maxRecords: boundedIntegerSchema('maxRecords'),
  /** Characters kept from each input, output and metadata value before truncation. */
  maxContentLength: boundedIntegerSchema('maxContentLength'),
  /** Trace reads one user may start per minute. */
  requestsPerMinute: boundedIntegerSchema('requestsPerMinute'),
  /** Budget for each round trip to the tracing backend, in milliseconds. */
  requestTimeoutMs: boundedIntegerSchema('requestTimeoutMs'),
});

export type TTraceViewerConfig = z.infer<typeof traceViewerSchema>;
export type TResolvedTraceViewerConfig = {
  enabled: boolean;
  showInputOutput: boolean;
  showToolNames: boolean;
} & Record<TraceViewerLimitField, number>;

function boundedInteger(value: unknown, field: TraceViewerLimitField): number {
  const { min, max } = traceViewerLimits[field];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
    ? Math.min(value, max)
    : traceViewerDefaults[field];
}

/**
 * Fills unset or invalid `interface.traceViewer` fields from
 * {@link traceViewerDefaults}. Admin config overrides reach runtime without
 * schema validation, so every consumer reads the section through this.
 */
export function resolveTraceViewerConfig(
  config?: Partial<Record<keyof TTraceViewerConfig, unknown>> | null,
): TResolvedTraceViewerConfig {
  return {
    enabled: config?.enabled === true,
    showInputOutput: config?.showInputOutput === true,
    showToolNames: config?.showToolNames === true,
    maxRecords: boundedInteger(config?.maxRecords, 'maxRecords'),
    maxContentLength: boundedInteger(config?.maxContentLength, 'maxContentLength'),
    requestsPerMinute: boundedInteger(config?.requestsPerMinute, 'requestsPerMinute'),
    requestTimeoutMs: boundedInteger(config?.requestTimeoutMs, 'requestTimeoutMs'),
  };
}

export enum RetentionMode {
  ALL = 'all',
  TEMPORARY = 'temporary',
  EPHEMERAL = 'ephemeral',
}

const themeModeSchema = z
  .object({
    colors: z.record(
      z.string().regex(/^[a-z][a-z0-9-]*$/),
      z.string().regex(/^\d{1,3} \d{1,3} \d{1,3}$/),
    ),
    appearance: z.record(z.string(), z.string()),
    brands: z.record(z.string(), z.string()),
  })
  .partial()
  .strict();

/**
 * Shape of an inline deployment theme. Token names and value ranges are checked
 * by `collectThemeIssues` in `theme.ts`, which owns the token list.
 */
export const themeDefinitionSchema = z
  .object({
    version: z.literal(1),
    name: z.string().trim().min(1),
    modes: z.object({ light: themeModeSchema, dark: themeModeSchema }).partial().strict(),
    brands: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type TThemeDefinitionConfig = z.infer<typeof themeDefinitionSchema>;

/** A bundled theme name or an inline theme definition applied to every user. */
export const deploymentThemeSchema = z.union([z.string().trim().min(1), themeDefinitionSchema]);
/** Single source for the quiet period between syntax highlights while a code block streams, and
 *  its bounds; the schema default and the client's normalizer both read them. */
export const DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS = 300;
export const MAX_CODE_HIGHLIGHT_THROTTLE_MS = 60_000;

/** A configured highlight cadence the schema would accept, or the default. */
export function normalizeCodeHighlightThrottleMs(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_CODE_HIGHLIGHT_THROTTLE_MS
    ? value
    : DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS;
}

/** One resolved theme mode as plain data: what the shell's boot script replays on the root. */
export type ThemeBootStyle = {
  properties: Array<[string, string]>;
  attributes: Record<string, string>;
};

export type ThemeBootModes = { light: ThemeBootStyle; dark: ThemeBootStyle };

/** Each bundled theme resolved at build time, in `THEME_BOOT_FILE` beside the shell. */
export type BundledThemeBoot = Record<string, ThemeBootModes>;

/** The build output the server reads to hand a bundled theme to the shell's boot script. */
export const THEME_BOOT_FILE = 'theme-boot.json';

/**
 * The id of the JSON block the server embeds in the HTML shell with the deployment's base
 * `interface.theme`, so a first-ever visit paints it before `/api/config` answers. `modes`
 * is present only for a bundled name; an inline definition is resolved by the bundle.
 */
export const DEPLOYMENT_THEME_BOOT_ID = 'deployment-theme-boot';

export type DeploymentThemeBoot = {
  source: z.infer<typeof deploymentThemeSchema>;
  modes?: ThemeBootModes;
};

/** Single source for the agents panel selector's unsearched list cap; the
 * schema default and the client fallback both read it. */
export const DEFAULT_AGENT_SELECTOR_LIMIT = 10;
export const AGENT_SELECTOR_LIMIT_MIN = 1;
export const AGENT_SELECTOR_LIMIT_MAX = 100;

/** Runtime guard for values that bypass `interfaceSchema`: raw librechat.yaml
 * reads and principal-scoped admin overrides reach the client unparsed, so an
 * out-of-bounds value falls back to the default instead of emptying the list. */
export function normalizeAgentSelectorLimit(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= AGENT_SELECTOR_LIMIT_MIN &&
    value <= AGENT_SELECTOR_LIMIT_MAX
    ? value
    : DEFAULT_AGENT_SELECTOR_LIMIT;
}

/** Retention modes that apply expiration deadlines to all data, not just user-marked temporary chats. */
export const isAllDataRetention = (mode?: RetentionMode | null): boolean =>
  mode === RetentionMode.ALL || mode === RetentionMode.EPHEMERAL;

/** Whether the retention mode forces every conversation to be temporary, overriding the per-chat toggle. */
export const isForcedTemporaryRetention = (mode?: RetentionMode | null): boolean =>
  mode === RetentionMode.EPHEMERAL;

/** Longest agent category value; the card category of a marketplace listing has the same limit. */
export const AGENT_CATEGORY_MAX_LENGTH = 64;

/** Values an agent category cannot take, whatever their case: the marketplace's own tabs and
 * routes, and path segments a browser resolves away. */
const RESERVED_AGENT_CATEGORIES = new Set(['all', 'promoted', 'review', 'v2', '.', '..']);

export const isReservedAgentCategory = (value: string): boolean =>
  RESERVED_AGENT_CATEGORIES.has(value.trim().toLowerCase());

/** Agent categories set in the config, resolved on each request and never written to the database. */
export const agentCategoriesSchema = z.object({
  /** `false` hides the built-in categories, except `general` and those still in use. Default: true. */
  enableDefaultCategories: z.boolean().optional(),
  list: z
    .array(
      z.object({
        value: z
          .string()
          .trim()
          .min(1)
          .max(AGENT_CATEGORY_MAX_LENGTH)
          .refine((value) => !isReservedAgentCategory(value), {
            message: 'This category value is reserved',
          }),
        /** Literal text, or a `com_` translation key. Default: the value as typed. */
        label: z.string().trim().max(64).optional(),
        description: z.string().trim().max(256).optional(),
      }),
    )
    .max(100)
    .optional(),
});

export type TAgentCategoriesConfig = z.infer<typeof agentCategoriesSchema>;

export const interfaceSchema = z
  .object({
    theme: deploymentThemeSchema.optional(),
    logo: logoSchema.optional(),
    /** Enforces desktop navigation labels when set. Omit to let users choose in their browser. */
    sidebarLabels: z.boolean().optional(),
    /** Opens navigation sections in the main canvas instead of beside a conversation. */
    sidebarPresentation: z.enum(['panel', 'workspace']).optional(),
    playground: z.boolean().default(true),
    privacyPolicy: z
      .object({
        externalUrl: linkUrlSchema.optional(),
        openNewTab: z.boolean().optional(),
      })
      .optional(),
    termsOfService: termsOfServiceSchema.optional(),
    customWelcome: localizedStringSchema.optional(),
    /** What heads the welcome screen when an agent or branded spec is
     *  selected: its name (`entity`), or the time-of-day greeting with the user's
     *  name (`greeting`) for deployments whose header selector already names it.
     *  Greeting mode also drops the agent or endpoint icon beside the heading. */
    landingHeading: z.enum(['entity', 'greeting']).optional(),
    /** Shows the generic disclaimer and policy links on the welcome screen: at the bottom of the
     *  page (`true`), directly under the composer (`composer`), or not at all (`false`). A
     *  configured `customFooter` still renders when this is false. */
    landingFooter: z.union([z.boolean(), z.literal('composer')]).optional(),
    /** Who a response names above its content: every author (`always`), or only an author other
     *  than the agent, model spec or model the header's model selector already shows
     *  (`whenDifferent`), which drops the avatar and name row from that author's responses. */
    messageAuthor: z.enum(['always', 'whenDifferent']).optional(),
    /** Shows the endpoint or agent icon on each row of the sidebar chat history. Set to
     *  false for a deployment where every chat uses the same one and the icon only adds noise. A
     *  running or unread status still shows on the row. */
    conversationIcons: z.boolean().optional(),
    mcpServers: mcpServersSchema.optional(),
    modelSelect: z.boolean().optional(),
    /** Set to false during a rolling upgrade, until every API replica supports title ownership and old title jobs drain. */
    runningChatRename: z.boolean().default(true),
    /** Milliseconds between syntax highlights while a code block streams. */
    codeHighlightThrottleMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_CODE_HIGHLIGHT_THROTTLE_MS)
      .default(DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS),
    /** Most agents the agents panel selector lists before a search term is
     * typed; typing lifts the cap so search reaches every agent. */
    agentSelectorLimit: z
      .number()
      .int()
      .min(AGENT_SELECTOR_LIMIT_MIN)
      .max(AGENT_SELECTOR_LIMIT_MAX)
      .default(DEFAULT_AGENT_SELECTOR_LIMIT),
    parameters: z.boolean().optional(),
    multiConvo: z.boolean().optional(),
    bookmarks: z.boolean().optional(),
    memories: z.boolean().optional(),
    presets: z.boolean().optional(),
    prompts: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          shareGroups: z.boolean().optional(),
          public: z.boolean().optional(),
        }),
      ])
      .optional(),
    /** Seeds the PROJECTS role permissions at startup. `false` (or `use: false`) turns Chat
     *  Projects off for the seeded roles: no project UI, `/api/projects` answers 403, and chats
     *  filed under a project run without its instructions and files. `create: false` keeps
     *  existing projects usable but refuses new ones. `share`, `shareGroups` and `public` say
     *  who an owner may share a project with: people, groups and roles, and everyone who can
     *  sign in. `shareChats` says whether members may show chats of their own to everybody who
     *  can open the project. All four are off for USER unless set. */
    projects: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          shareGroups: z.boolean().optional(),
          public: z.boolean().optional(),
          shareChats: z.boolean().optional(),
        }),
      ])
      .optional(),
    agents: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          shareGroups: z.boolean().optional(),
          public: z.boolean().optional(),
        }),
      ])
      .optional(),
    temporaryChat: z.boolean().optional(),
    temporaryChatRetention: z.number().min(1).max(8760).optional(),
    generalChatRetention: z.number().min(1).max(8760).optional(),
    autoSubmitFromUrl: z.boolean().optional(),
    /** Accept `?theme=dark|light|system` on an entry link as the user's colour mode, so another app can hand its mode over. */
    colorModeFromUrl: z.boolean().optional(),
    retentionMode: z.nativeEnum(RetentionMode).default(RetentionMode.TEMPORARY),
    retainAgentFiles: z.boolean().optional(),
    runCode: z.boolean().optional(),
    webSearch: z.boolean().optional(),
    contextUsage: z.boolean().optional(),
    contextCost: z.boolean().optional(),
    /** Opening the artifacts pane in its own browser window. Enabled by
     *  default; a deployment that cannot use popups can turn it off and keep
     *  the docked pane. */
    artifactUndocking: z.boolean().optional(),
    /** Opening a conversation of the reader's own beside the main one: continuing a
     *  subagent's thread opens the new chat in the side panel instead of leaving
     *  the conversation. Enabled by default; false restores the navigation. */
    sideChat: z.boolean().optional(),
    /** The session rail: a column beside the conversation listing its subagents and
     *  background tasks, opened from the chat header. Enabled by default; false restores
     *  the header button that lists them in a popover and appears only once there are any. */
    sessionRail: z.boolean().optional(),
    /** Shows the session rail by itself when work starts running in a conversation, on
     *  screens wide enough to dock it. Enabled by default; false leaves the rail to the
     *  header control, as it was. A reader who closes it is not shown it again for that
     *  conversation either way. */
    sessionRailAutoOpen: z.boolean().optional(),
    /** Asks each viewer for consent before Google Tag Manager (`ANALYTICS_GTM_ID`)
     *  loads. A deployment that settles consent itself, such as an internal one
     *  covered by its own policy, can set false to load the container without the
     *  banner or the Settings toggle. */
    analyticsConsent: z.boolean().optional(),
    feedback: z.boolean().optional(),
    /** Collect and expose daily item usage only when explicitly enabled. */
    usageStats: z.boolean().default(false),
    /** Maximum lifetime of newly recorded usage buckets, in UTC calendar days. */
    usageStatsRetentionDays: z.number().int().min(1).max(90).default(90),
    /** Administrators read Insights by default; false leaves it to `ENABLE_INSIGHTS`, the switch
     *  that opens it to everyone with agent access, as it was before. The object form keeps that
     *  switch as `enabled` and sets how many rows each ranking returns. */
    insights: z
      .union([
        z.boolean(),
        z.object({
          enabled: z.boolean().optional(),
          /** Rows in each ranking: models, agents, top and quiet people. */
          limit: z.number().int().min(1).max(50).optional(),
          fixes: insightsFixesSchema.partial().optional(),
        }),
      ])
      .optional(),
    currency: z
      .object({
        code: z.string(),
        rate: z.number().positive(),
      })
      .optional(),
    peoplePicker: z
      .object({
        users: z.boolean().optional(),
        groups: z.boolean().optional(),
        roles: z.boolean().optional(),
      })
      .optional(),
    marketplace: z
      .object({
        use: z.boolean().optional(),
        /** Seeds the role permission to publish to Marketplace v2. */
        publish: z.boolean().optional(),
        /** Backoff steps, in milliseconds, before each automatic retry of a failed
         *  marketplace request; the count is also how many automatic attempts there are.
         *  An empty array leaves only the manual Retry. Omit for LibreChat's sequence. */
        retryDelaysMs: z.array(z.number().int().min(0).max(600_000)).max(20).optional(),
        categories: agentCategoriesSchema.optional(),
      })
      .optional(),
    fileSearch: z.boolean().optional(),
    fileCitations: z.boolean().optional(),
    traceViewer: traceViewerSchema.optional(),
    /** Tool keys (and `'mcp'` or an MCP server name) pinned to the prompt bar by default */
    defaultPinnedTools: z.array(z.string()).optional(),
    buildInfo: z.boolean().optional(),
    /** Offers a reload in tabs whose app files or settings are older than the server's. */
    updateNotice: z.boolean().optional(),
    /** Allows Lia, the welcome screen mascot. Users still opt in from Settings. */
    mascot: z.boolean().optional(),
    remoteAgents: z
      .object({
        use: z.boolean().optional(),
        create: z.boolean().optional(),
        share: z.boolean().optional(),
        shareGroups: z.boolean().optional(),
        public: z.boolean().optional(),
      })
      .optional(),
    /** Seeds the AGENT_EVENTS role permissions at startup: who may subscribe agents to events. */
    agentEvents: z
      .object({
        use: z.boolean().optional(),
        create: z.boolean().optional(),
      })
      .optional(),
    skills: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          shareGroups: z.boolean().optional(),
          public: z.boolean().optional(),
          defaultActiveOnShare: z.boolean().optional(),
          githubImport: z.boolean().optional(),
          githubImportTimeoutMs: z.number().int().positive().max(2147483647).optional(),
          githubImportConcurrency: z.number().int().positive().optional(),
        }),
      ])
      .optional(),
    /**
     * Seeds the ARTIFACTS role permissions at startup: who may use, create and share artifacts
     * of the library. Artifacts written inside a chat message are not affected.
     */
    artifacts: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          shareGroups: z.boolean().optional(),
          public: z.boolean().optional(),
        }),
      ])
      .optional(),
    sharedLinks: z
      .union([
        z.boolean(),
        z.object({
          create: z.boolean().optional(),
          share: z.boolean().optional(),
          public: z.boolean().optional(),
          snapshotFiles: z.boolean().optional(),
          qrCode: z.boolean().optional(),
        }),
      ])
      .optional(),
    /**
     * What the reply-alert capabilities may do on this deployment. Each field gates a
     * capability rather than setting it: the preferences themselves stay per device, because
     * notification permission and audio output belong to the machine the reader sits at.
     */
    replyNotifications: z
      .object({
        /** Whether an unseen count may reach the tab title and favicon. */
        tabBadge: z.boolean().optional(),
        /** Whether readers may turn on desktop notifications for replies. */
        desktop: z.boolean().optional(),
        /** Whether readers may turn on the reply chime. */
        sound: z.boolean().optional(),
        /**
         * How many conversations one away poll looks at. A reply lifts its conversation, so the
         * newest activity is what the first page holds.
         *
         * Bounded by the conversation list's own maximum page, which the server clamps every
         * request to: advertising a wider range here would accept a number the read silently
         * truncates. Covering a deployment whose replies outpace a single page wants the
         * server-side unseen query rather than a larger page.
         */
        pollLimit: z.number().int().min(1).max(100).optional(),
        /** Milliseconds between list checks while the tab is unfocused and an away alert is on.
         *  Also how often at most a tab in use looks for chats that started running elsewhere. */
        pollIntervalMs: z.number().int().min(10_000).max(600_000).optional(),
        /**
         * Milliseconds between list refreshes while the tab is focused, so a reply produced
         * elsewhere eventually shows its dot. Deliberately far slower than the away poll.
         *
         * Capped at five minutes because this refresh is what renews the unfiltered discovery
         * snapshot, and the client holds an unobserved snapshot authoritative for five minutes:
         * a slower refresh would let it lapse, dropping its unseen rows from the count until the
         * next one.
         */
        focusedRefreshMs: z.number().int().min(60_000).max(300_000).optional(),
      })
      .default({
        tabBadge: true,
        desktop: true,
        sound: true,
        pollLimit: 100,
        pollIntervalMs: 30_000,
        focusedRefreshMs: 300_000,
      }),
    schedules: z
      .union([
        z.boolean(),
        z.object({
          use: z.boolean().optional(),
          create: z.boolean().optional(),
          maxPerUser: z.number().int().min(0).optional(),
          minIntervalMinutes: z.number().int().min(1).optional(),
          autoDisableAfterFailures: z.number().int().min(1).optional(),
          fixed: z.boolean().optional(),
          fixedDispatch: z.boolean().optional(),
          admissionConcurrency: z.number().int().min(1).max(100).optional(),
          fireConcurrency: z.number().int().min(1).optional(),
          /** Minutes a due schedule may wait for a free place before it is given up as missed,
           *  the whole deployment's. Default 60. One-time schedules go by `once.lateMinutes`. */
          startWithinMinutes: z.number().int().min(5).max(1440).optional(),
          mcpConsent: z
            .object({
              enabled: z.boolean().optional(),
              maxLifetimeHours: z.number().int().min(1).max(8760).optional(),
              /**
               * Moves the end of what an owner already allowed each time they sign in. Nothing
               * new is allowed. A grant shorter than `maxLifetimeHours` or 168 hours, whichever
               * is less, was made to end and is left alone. Default true.
               */
              renewOnSignIn: z.boolean().optional(),
              /**
               * From this instant a schedule its owner never authorized can no longer use
               * MCP tools. Unset, such schedules keep running until their next edit.
               */
              requireAfter: z.string().datetime({ offset: true }).optional(),
              resources: z.record(z.string(), runGrantResourceBindingSchema).optional(),
            })
            .optional(),
          /** Bounded exponential receipt retry interval; equal jitter prevents outage waves. */
          mcpReceiptRetry: z
            .object({
              baseMs: z.number().int().min(100).max(60_000).optional(),
              maxMs: z.number().int().min(100).max(600_000).optional(),
            })
            .refine(
              (value) => (value.maxMs ?? 30_000) >= (value.baseMs ?? 250),
              'Receipt retry maxMs must be at least baseMs',
            )
            .optional(),
          /** Minutes a due schedule waits for a server that cannot be reached, checking it about
           *  once a minute, before it runs without it. Default 5; 0 does not wait. At most half
           *  of `startWithinMinutes` (of `once.lateMinutes` for a one-time schedule). */
          mcpWaitMinutes: z.number().int().min(0).max(60).optional(),
          mcpPreflightConcurrency: z.number().int().min(1).max(10).optional(),
          mcpPreflightTimeoutMs: z.number().int().min(1000).max(600000).optional(),
          /** Refuse schedules that are not filed under a chat project. Enforced on
           *  create/update AND at every fire, so raising it later stops schedules
           *  that predate the policy instead of grandfathering them. */
          requireProject: z.boolean().optional(),
          /** Pins every scheduled run to ONE chat project, ignoring any client
           *  choice. Implies `requireProject`. The project must belong to the
           *  schedule's owner, so a deployment-wide value only makes sense with
           *  a per-user/per-role config override. */
          projectId: z.string().trim().min(1).optional(),
          /** Schedules that end. `lateMinutes`: how long after its moment a one-time one may still
           *  run when the server was down or had no free place, before it counts as missed (default
           *  1440); `startWithinMinutes` is for repeating ones. `keepDays`: how
           *  long a finished schedule stays in Automations; its chats stay (default 30). It
           *  holds for the whole server: only the base configuration is read for it. */
          once: z
            .object({
              lateMinutes: z.number().int().min(0).max(10_080).optional(),
              keepDays: z.number().int().min(1).max(3650).optional(),
            })
            .optional(),
          /** Run history in Automations' activity list: runs per page when the client does
           *  not ask (default 20), and the most one page may hold (default 50). */
          history: z
            .object({
              pageSize: z.number().int().min(1).max(200).optional(),
              maxPageSize: z.number().int().min(1).max(500).optional(),
            })
            .optional(),
        }),
      ])
      .optional(),
    /** Client confirmation window for a steer escalation arm, in milliseconds. */
    steerArmConfirmationTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(2_147_483_647)
      .default(DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS),
    /** How long the client keeps reconciling a transport-ambiguous queued turn
     *  before it stops polling, in milliseconds. A slow proxy or a delayed
     *  read replica needs a longer window than the default. */
    queuedTurnReconciliationTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(2_147_483_647)
      .default(DEFAULT_QUEUED_TURN_RECONCILIATION_TIMEOUT_MS),
    /** How long a queued send may hold its pane before the claim is treated as
     *  broken and released, in milliseconds. A healthy start releases it at once;
     *  this only bounds a start that failed without ever reporting progress. */
    queuedSendLockTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(2_147_483_647)
      .default(DEFAULT_QUEUED_SEND_LOCK_TIMEOUT_MS),
    /** How many recently touched files the composer palette requests and shows
     *  while idle; 0 turns that idle list off. Searching the palette still
     *  finds any of the user's files, since it is the composer's only way to
     *  reuse one. Capped at the file list endpoint's
     *  own default maximum (`fileListLimit`) so the palette can never ask for
     *  more than a typical deployment will return. */
    composerRecentFiles: z.number().int().min(0).max(100).default(DEFAULT_COMPOSER_RECENT_FILES),
    /** Milliseconds a conversation's message history stays cached in the browser after the
     *  user leaves it, so returning soon renders without refetching. Long agent transcripts
     *  run to tens of megabytes each, so mobile browsers need this short. */
    historyCacheTtlMs: z
      .number()
      .int()
      .min(0)
      .max(60 * 60_000)
      .default(DEFAULT_HISTORY_CACHE_TTL_MS),
    /** How many of the most recently left conversations keep that grace; older ones are
     *  released at the next conversation switch. */
    historyCacheRecent: z.number().int().min(0).max(20).default(DEFAULT_HISTORY_CACHE_RECENT),
    /** Aggregate estimated payload budget for histories kept during the grace period.
     *  Oversized histories reload on return; observed and running histories stay.
     *  Zero disables the inactive-history grace. This is not a browser heap limit. */
    historyCacheMaxBytes: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_HISTORY_CACHE_MAX_BYTES),
  })
  .prefault({
    playground: true,
    modelSelect: true,
    runningChatRename: true,
    codeHighlightThrottleMs: DEFAULT_CODE_HIGHLIGHT_THROTTLE_MS,
    agentSelectorLimit: DEFAULT_AGENT_SELECTOR_LIMIT,
    parameters: true,
    presets: true,
    multiConvo: true,
    bookmarks: true,
    memories: true,
    prompts: {
      use: true,
      create: true,
      share: false,
      public: false,
    },
    projects: {
      use: true,
      create: true,
      share: false,
      public: false,
      shareChats: false,
    },
    agents: {
      use: true,
      create: true,
      share: false,
      public: false,
    },
    temporaryChat: true,
    autoSubmitFromUrl: false,
    colorModeFromUrl: false,
    runCode: true,
    webSearch: true,
    contextUsage: true,
    contextCost: false,
    artifactUndocking: true,
    sideChat: true,
    sessionRail: true,
    sessionRailAutoOpen: true,
    feedback: true,
    insights: true,
    usageStats: false,
    usageStatsRetentionDays: 90,
    peoplePicker: {
      users: true,
      groups: true,
      roles: true,
    },
    marketplace: {
      use: false,
      publish: false,
    },
    mcpServers: {
      use: true,
      create: true,
      share: false,
      public: false,
    },
    fileSearch: true,
    fileCitations: true,
    buildInfo: true,
    updateNotice: true,
    mascot: true,
    landingHeading: 'entity',
    landingFooter: true,
    messageAuthor: 'always',
    conversationIcons: true,
    remoteAgents: {
      use: false,
      create: false,
      share: false,
      public: false,
    },
    agentEvents: {
      use: false,
      create: false,
    },
    skills: {
      use: true,
      create: true,
      share: false,
      public: false,
      defaultActiveOnShare: false,
    },
    artifacts: {
      use: true,
      create: true,
      share: false,
      public: false,
    },
    sharedLinks: {
      create: true,
      share: true,
      public: true,
      snapshotFiles: true,
      qrCode: true,
    },
    replyNotifications: {
      tabBadge: true,
      desktop: true,
      sound: true,
      pollLimit: 100,
      pollIntervalMs: 30_000,
      focusedRefreshMs: 300_000,
    },
    // `schedules` is deliberately ABSENT from this default. It is experimental and
    // default-off in v1, and zod applies this whole object when `interface` is omitted
    // from librechat.yaml — including it would silently enable the feature (and permit
    // billable scheduled runs) on every deployment that never opted in. The PERMISSION
    // defaults live in updateInterfacePermissions, which is a separate concern.
    steerArmConfirmationTimeoutMs: DEFAULT_STEER_ARM_CONFIRMATION_TIMEOUT_MS,
    queuedTurnReconciliationTimeoutMs: DEFAULT_QUEUED_TURN_RECONCILIATION_TIMEOUT_MS,
    queuedSendLockTimeoutMs: DEFAULT_QUEUED_SEND_LOCK_TIMEOUT_MS,
    composerRecentFiles: DEFAULT_COMPOSER_RECENT_FILES,
    historyCacheTtlMs: DEFAULT_HISTORY_CACHE_TTL_MS,
    historyCacheRecent: DEFAULT_HISTORY_CACHE_RECENT,
    historyCacheMaxBytes: DEFAULT_HISTORY_CACHE_MAX_BYTES,
  });

export type TInterfaceConfig = z.infer<typeof interfaceSchema>;

export function isGitHubSkillImportEnabled(skills: TInterfaceConfig['skills']): boolean {
  const enabled = typeof skills === 'object' ? skills?.githubImport : undefined;
  return skills !== false && (enabled ?? true) === true;
}
export type TReplyNotificationsConfig = TInterfaceConfig['replyNotifications'];
export type TBalanceConfig = z.infer<typeof balanceSchema>;
export type TTransactionsConfig = z.infer<typeof transactionsSchema>;

export const turnstileOptionsSchema = z
  .object({
    language: z.string().default('auto'),
    size: z.enum(['normal', 'compact', 'flexible', 'invisible']).default('normal'),
  })
  .default({
    language: 'auto',
    size: 'normal',
  });

export const turnstileSchema = z.object({
  siteKey: z.string(),
  options: turnstileOptionsSchema.unwrap().optional(),
});

export type TTurnstileConfig = z.infer<typeof turnstileSchema>;

/** Distinguishes collector acceptance from the proxy's silent 204 authentication drop. */
export const RUM_COLLECTOR_ACK_HEADER = 'x-librechat-rum-accepted';

/** The only source of product session defaults. */
export const PRODUCT_TRACKING_SESSION_DEFAULTS = Object.freeze({
  shareAcrossTabs: true,
  idleTimeoutMs: 1800000,
  activityIntervalMs: 60000,
});
/** Server facts that a host sink may hold unsettled before LibreChat drops new ones. */
export const PRODUCT_TRACKING_MAX_PENDING_DELIVERIES_DEFAULT = 1000;

export const productTrackingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * A stalled collector must not grow server memory and sockets without a limit. Unset uses
     * `PRODUCT_TRACKING_MAX_PENDING_DELIVERIES_DEFAULT`.
     */
    maxPendingDeliveries: z.number().int().min(1).max(1000000).optional(),
    session: z
      .object({
        shareAcrossTabs: z.boolean().default(PRODUCT_TRACKING_SESSION_DEFAULTS.shareAcrossTabs),
        idleTimeoutMs: z
          .number()
          .int()
          .min(60000)
          .max(2147483647)
          .default(PRODUCT_TRACKING_SESSION_DEFAULTS.idleTimeoutMs),
        /** Activity checkpoints carry timestamps, never individual clicks or keystrokes. */
        activityIntervalMs: z
          .number()
          .int()
          .min(1000)
          .max(2147483647)
          .default(PRODUCT_TRACKING_SESSION_DEFAULTS.activityIntervalMs),
      })
      .strict()
      .optional(),
  })
  .strict();

export type TProductTrackingConfig = z.infer<typeof productTrackingConfigSchema>;
/**
 * Settings a host publishes for its browser sink. LibreChat passes them to the browser unchanged
 * in `GET /api/config`, also before login, so they must never hold credentials or identity.
 */
export type ProductSinkDescriptor = Readonly<Record<string, string | number | boolean>>;
/**
 * The resolved policy that `GET /api/config` publishes. Every session setting has a value.
 * Server delivery limits stay on the server.
 */
export type TProductTrackingPolicy = Required<
  Omit<TProductTrackingConfig, 'maxPendingDeliveries'>
> & {
  /** Present only when tracking is enabled and the host supplies browser sink settings. */
  browserSink?: ProductSinkDescriptor;
};

export const telemetrySchema = z
  .object({
    productTracking: productTrackingConfigSchema.optional(),
    /**
     * Frames V8 records per error stack (`Error.stackTraceLimit`), applied when librechat.yaml
     * loads. Unset keeps the process default: 10, or `--stack-trace-limit` from NODE_OPTIONS.
     * Deeper stacks cost more on every thrown error.
     */
    stackTraceLimit: z.number().int().min(1).max(1000).optional(),
    rum: z
      .object({
        enabled: z.boolean().optional(),
        sessionReplay: z
          .object({ enabled: z.boolean().default(false) })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type TTelemetryConfig = DeepPartial<z.infer<typeof telemetrySchema>>;

export type TRumConfig = {
  provider: 'hyperdx';
  enabled: boolean;
  url: string;
  serviceName: string;
  authMode: 'publicToken' | 'proxy';
  publicToken?: string;
  tracePropagationTargets?: string[];
  consoleCapture?: boolean;
  disableReplay?: boolean;
  /** Positive replay policy; disableReplay is retained for older browser bundles. */
  sessionReplay?: { enabled: boolean };
  advancedNetworkCapture?: boolean;
  /** Omit request and response bodies for routes carrying chat text. */
  withholdMessageBodies?: boolean;
  sampleRate?: number;
  environment?: string;
  /** Opt-in, proxy mode only: export client logger warnings/errors as OTLP logs via the RUM proxy. */
  clientLogs?: boolean;
};

export type StartupConfigContext = 'share';

/**
 * Per-endpoint dropParams for the startup config. Most endpoints (e.g. `custom`) map a
 * provider name directly to its dropParams. `azureOpenAI` instead maps a provider name to
 * a per-model dropParams lookup, since each Azure group can drop different parameters.
 */
export type EndpointsDropParamsMap = Record<string, string[] | Record<string, string[]>>;

export type TMCPAppOperationLimits = {
  maxBytes: number;
  timeoutMs: number;
  maxActive: number;
  /** One user's share of `maxActive`. Unset means half of it, rounded up. */
  maxActivePerUser?: number;
};

export const DEFAULT_MCP_APP_OPERATION_LIMITS: TMCPAppOperationLimits = {
  maxBytes: 4 * 1024 * 1024,
  timeoutMs: 30_000,
  maxActive: 16,
};

export function resolveMCPAppOperationLimits(
  limits?: Partial<TMCPAppOperationLimits>,
): TMCPAppOperationLimits {
  return { ...DEFAULT_MCP_APP_OPERATION_LIMITS, ...limits };
}

export type TMCPAppsPolicy = {
  enabled: boolean;
  legacyHtmlEnabled: boolean;
  cspLimits?: MCPAppCspLimits;
  /** Server-enforced UTF-8 JSON byte cap for one persisted MCP App artifact. */
  maxPersistedAppBytes?: number;
  /** Shared per-user ceiling applied before principal-scoped MCP App admission. */
  maxAdmissionRequestsPerMinute?: number;
  /** Maximum simultaneously opened App views per authenticated host. */
  maxActiveViews?: number;
  /** Maximum UTF-16 characters displayed for an App-requested action before denying it. */
  maxActionPreviewChars?: number;
  /** Server-side bounds for App operations; never derived from App-provided content. */
  operationLimits?: TMCPAppOperationLimits;
  /** Deployment-owned dedicated Sandbox Proxy URL published to authenticated clients. */
  sandboxUrl?: string;
};

/** Aggregate App-bearing message target; cannot exceed the safe storage ceiling. */
export const DEFAULT_MCP_APP_MESSAGE_BYTES: number = 12 * 1024 * 1024;
export const MAX_MCP_APP_MESSAGE_BYTES: number = 12 * 1024 * 1024;
export const DEFAULT_MCP_APP_PERSISTED_BYTES = 1024 * 1024;
export const MAX_MCP_APP_PERSISTED_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE = 240;
export const DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS = 3;
export const MAX_MCP_APP_ACTIVE_VIEWS = 32;
export const DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS = 16_384;
export const MAX_MCP_APP_ACTION_PREVIEW_CHARS = 131_072;

export const DEFAULT_MCP_APPS_POLICY: TMCPAppsPolicy = {
  enabled: false,
  legacyHtmlEnabled: false,
  maxPersistedAppBytes: DEFAULT_MCP_APP_PERSISTED_BYTES,
  maxAdmissionRequestsPerMinute: DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
  maxActiveViews: DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
  maxActionPreviewChars: DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
};

export function resolveMCPAppsPolicy(
  value?: boolean,
  cspLimits?: Partial<MCPAppCspLimits>,
  maxPersistedAppBytes = DEFAULT_MCP_APP_PERSISTED_BYTES,
  maxAdmissionRequestsPerMinute = DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE,
  sandboxUrl?: string,
  maxActiveViews = DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS,
  maxActionPreviewChars = DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS,
  operationLimits?: Partial<TMCPAppOperationLimits>,
): TMCPAppsPolicy {
  return {
    enabled: value === true,
    legacyHtmlEnabled: value !== false,
    ...(cspLimits != null ? { cspLimits: resolveMCPAppCspLimits(cspLimits) } : {}),
    maxPersistedAppBytes,
    maxAdmissionRequestsPerMinute,
    maxActiveViews,
    maxActionPreviewChars,
    ...(operationLimits != null
      ? { operationLimits: resolveMCPAppOperationLimits(operationLimits) }
      : {}),
    ...(sandboxUrl !== undefined ? { sandboxUrl } : {}),
  };
}

export const DEFAULT_MCP_FILE_TRANSFER_MAX_FILES = 10;
export const MAX_MCP_FILE_TRANSFER_FILES = 50;
export const DEFAULT_MCP_FILE_TRANSFER_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_MCP_FILE_TRANSFER_FILE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MCP_FILE_TRANSFER_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_MCP_FILE_TRANSFER_TOTAL_BYTES = 250 * 1024 * 1024;

export type TMCPFileTransferConfig = {
  enabled?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  allowedMimeTypes?: string[];
};

export type TMCPServerFileTransferConfig = {
  enabled?: boolean;
  allowedMimeTypes?: string[];
};

export type TMCPFileTransferPolicy = {
  enabled: boolean;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  allowedMimeTypes?: string[];
};

function normalizeMCPFileTransferMimeList(types?: readonly string[]): string[] | undefined {
  if (types == null) {
    return undefined;
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of types) {
    if (typeof entry !== 'string') {
      continue;
    }
    const base = (entry.split(';')[0] ?? '').trim().toLowerCase();
    if (base && !seen.has(base)) {
      seen.add(base);
      normalized.push(base);
    }
  }
  return normalized;
}

/**
 * Resolves the effective MCP binary file-transfer policy for one server.
 * Global opt-in (`mcpSettings.fileTransfer.enabled: true`) is required; a server may
 * disable transfer (`enabled: false`) or narrow the allowed MIME list, never widen it.
 */
export function resolveMCPFileTransferPolicy(
  globalPolicy?: TMCPFileTransferConfig | null,
  serverPolicy?: TMCPServerFileTransferConfig | null,
): TMCPFileTransferPolicy {
  const maxFiles =
    typeof globalPolicy?.maxFiles === 'number' && globalPolicy.maxFiles > 0
      ? Math.min(globalPolicy.maxFiles, MAX_MCP_FILE_TRANSFER_FILES)
      : DEFAULT_MCP_FILE_TRANSFER_MAX_FILES;
  const maxFileBytes =
    typeof globalPolicy?.maxFileBytes === 'number' && globalPolicy.maxFileBytes > 0
      ? Math.min(globalPolicy.maxFileBytes, MAX_MCP_FILE_TRANSFER_FILE_BYTES)
      : DEFAULT_MCP_FILE_TRANSFER_MAX_FILE_BYTES;
  const maxTotalBytes =
    typeof globalPolicy?.maxTotalBytes === 'number' && globalPolicy.maxTotalBytes > 0
      ? Math.min(globalPolicy.maxTotalBytes, MAX_MCP_FILE_TRANSFER_TOTAL_BYTES)
      : DEFAULT_MCP_FILE_TRANSFER_MAX_TOTAL_BYTES;

  const enabled = globalPolicy?.enabled === true && serverPolicy?.enabled !== false;
  const globalMimes = normalizeMCPFileTransferMimeList(globalPolicy?.allowedMimeTypes);
  const serverMimes = normalizeMCPFileTransferMimeList(serverPolicy?.allowedMimeTypes);

  let allowedMimeTypes: string[] | undefined;
  if (globalMimes !== undefined && serverMimes !== undefined) {
    const serverSet = new Set(serverMimes);
    allowedMimeTypes = globalMimes.filter((mime) => serverSet.has(mime));
  } else {
    allowedMimeTypes = serverMimes ?? globalMimes;
  }

  return {
    enabled,
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
    ...(allowedMimeTypes !== undefined ? { allowedMimeTypes } : {}),
  };
}

export const CONVERSATION_TITLE_OWNERSHIP_VERSION = 1 as const;

/** Missing capability means an older replica, even when its YAML has the new option. */
export function supportsConversationTitleOwnership(config?: {
  conversationTitleOwnershipVersion?: typeof CONVERSATION_TITLE_OWNERSHIP_VERSION;
  interface?: Pick<TInterfaceConfig, 'runningChatRename'>;
}): boolean {
  return (
    config?.conversationTitleOwnershipVersion === CONVERSATION_TITLE_OWNERSHIP_VERSION &&
    config.interface?.runningChatRename === true
  );
}

/** A credential slot used only by the archived Files adapter, never by generation. */
export type ArchiveFileKey = {
  name: 'assistants' | 'azureAssistants';
  userProvideURL: boolean;
};

export type TStartupConfig = {
  /** Derived from the signed-in user's effective interface policy. */
  autoSubmitFromUrlOptIn?: boolean;
  archiveFileKeys?: ArchiveFileKey[];
  conversationTitleOwnershipVersion?: typeof CONVERSATION_TITLE_OWNERSHIP_VERSION;
  appTitle: string;
  socialLogins?: string[];
  /** `marketplace.enabled`; signed in only. Without it the client offers no publishing. */
  marketplaceV2?: boolean;
  /** Whether the caller holds `manage:marketplace`, which gates the review page. */
  marketplaceModerator?: boolean;
  langfuseFanoutEnabled?: boolean;
  langfuseConnectionAccess?: boolean;
  langfusePromptSyncAccess?: boolean;
  /** Whether this admin also holds `manage:prompts`, the capability the server's
   *  `POST /prompts/sync` route requires in addition to Langfuse settings access. Gates the
   *  "Sync prompts" action in the connection tab; absent (falsy) for an older server. */
  langfusePromptManageAccess?: boolean;
  insightsEnabled?: boolean;
  /** `endpoints.agents.events.enabled`; signed in only. Without it the client never asks who
   *  may set events up. */
  agentEventsEnabled?: boolean;
  /** `exhibits.enabled`; signed in only. Without it the client shows no artifact library. */
  exhibitsEnabled?: boolean;
  /** `exhibits.fileSizeLimit` in bytes, with the library; the editor checks a file before sending. */
  exhibitsFileSizeLimit?: number;
  /** Present while pages of artifacts may read live data, with what the browser has to go by. */
  exhibitsLive?: { cacheSeconds: number; minRefreshSeconds: number };
  /** People may draw on artifacts for their agent. */
  exhibitsMarkup?: true;
  /** Notes can be kept on an artifact, for everybody who may see it. */
  exhibitsNotes?: true;
  /** `exhibits.publicLinks.enabled`, and shared links are on; signed in only. Making one also
   *  needs the role's SHARE_PUBLIC and the right to share the artifact. */
  exhibitsPublicLinks?: boolean;
  /** Present while the `custom_visuals` capability is on and there is an address to draw them on. */
  customVisuals?: TCustomVisuals;
  /** Present only when the server entrypoint cannot run Automations. */
  automationsUnavailable?: 'clustered';
  /** Whether pull requests are active (on unless turned off, with a token and a repository scope);
   *  the header does not ask for a pull request without it. */
  pullRequestsEnabled?: boolean;
  /** Present with `pullRequestsEnabled` once this server has the batch route the sidebar uses. */
  pullRequestsBatchVersion?: typeof PULL_REQUEST_BATCH_VERSION;
  /** `endpoints.agents.pullRequests.maxConcurrentLookups`, so the single-route fallback of an
   *  upgrade in progress keeps to the limit the operator configured. */
  pullRequestsMaxConcurrentLookups?: number;
  /** The provider users can connect their own account to, from `pullRequests.oauth`. */
  pullRequestsConnect?: PullRequestProvider;
  /** Manual context compaction, gated by the same `summarization.enabled`
   *  switch that governs the automatic detour. */
  compactionEnabled?: boolean;
  queuedCompactionEnabled?: boolean;
  /** Conversation-owned code-environment decision protocol supported by the API.
   * Clients must not emit selection-less decisions unless this is advertised. */
  codeEnvironmentDecisionVersion?: typeof CODE_ENVIRONMENT_DECISION_VERSION;
  /** Owner moves of a sealed code-environment decision supported by the API. Clients must not
   * offer to move a conversation unless this is advertised. */
  codeEnvironmentMoveVersion?: typeof CODE_ENVIRONMENT_MOVE_VERSION;
  /** Owner attach and detach of a sealed code-environment decision supported by the API. Clients
   * must not offer either unless this is advertised, independently of the move version. */
  codeEnvironmentTransitionVersion?: typeof CODE_ENVIRONMENT_TRANSITION_VERSION;
  /** Additive recovery support. Clients require this and the move capability before replacing
   * a missing workspace. Keeping it separate preserves exact-version checks in older clients. */
  codeWorkspaceRecoveryVersion?: typeof CODE_WORKSPACE_RECOVERY_VERSION;
  /** Subagents follow their parent's attached machine. Clients mirror that routing only when this
   * is advertised. */
  codeWorkspaceInheritanceVersion?: typeof CODE_WORKSPACE_INHERITANCE_VERSION;
  interface?: TInterfaceConfig;
  turnstile?: TTurnstileConfig;
  balance?: TBalanceConfig;
  transactions?: TTransactionsConfig;
  discordLoginEnabled: boolean;
  facebookLoginEnabled: boolean;
  githubLoginEnabled: boolean;
  googleLoginEnabled: boolean;
  openidLoginEnabled: boolean;
  appleLoginEnabled: boolean;
  samlLoginEnabled: boolean;
  passkeyLoginEnabled: boolean;
  /** Per-account passkey enrollment cap, from `passkeys.perUserMax`; post-login only. */
  maxPasskeysPerUser?: number;
  /** What one chat list filter request may name (`conversationList`), resolved from the
   *  deployment's base config as the list route resolves it; post-login only. */
  conversationListLimits?: TConversationListConfig;
  openidLabel: string;
  openidImageUrl: string;
  openidAutoRedirect: boolean;
  samlLabel: string;
  samlImageUrl: string;
  /** LDAP Auth Configuration */
  ldap?: {
    /** LDAP enabled */
    enabled: boolean;
    /** Whether LDAP uses username vs. email */
    username?: boolean;
  };
  serverDomain: string;
  emailLoginEnabled: boolean;
  registrationEnabled: boolean;
  socialLoginEnabled: boolean;
  passwordResetEnabled: boolean;
  twoFactorAuthenticationRequired?: boolean;
  emailEnabled: boolean;
  allowNameChange?: boolean;
  allowEmailChange: boolean;
  /** Users may store a sign-in for background runs; post-login only. */
  backgroundSignIn?: true;
  showBirthdayIcon: boolean;
  helpAndFaqURL: string;
  /** Admin panel link, only present for users with admin access */
  adminPanelURL?: string;
  customFooter?: string;
  modelSpecs?: TSpecsConfig;
  projects?: TChatProjectsConfig;
  modelDescriptions?: Record<string, Record<string, string>>;
  sharedLinksEnabled: boolean;
  sessionHandoff?: true;
  publicSharedLinksEnabled: boolean;
  /** Whether shared links snapshot conversation files (gates the per-link "share files" checkbox). */
  sharedLinksSnapshotFilesEnabled?: boolean;
  /** Effective default timing for when conversation titles become fetchable.
   * `immediate` = fetch in parallel with the active stream (default);
   * `final` = fetch only after the stream completes (legacy). */
  titleGenerationTiming?: 'immediate' | 'final';
  analyticsGtmId?: string;
  productTracking?: TProductTrackingPolicy;
  rum?: TRumConfig;
  clientLimits?: TClientLimits;
  bundlerURL?: string;
  staticBundlerURL?: string;
  /** Whether the deployment has a configured RAG service. */
  ragEnabled?: boolean;
  sharePointFilePickerEnabled?: boolean;
  sharePointBaseUrl?: string;
  sharePointPickerSharePointScope?: string;
  openidReuseTokens?: boolean;
  allowAccountDeletion: boolean;
  minPasswordLength?: number;
  webSearch?: {
    searchProvider?: SearchProviders;
    scraperProvider?: ScraperProviders;
    rerankerType?: RerankerTypes;
  };
  cloudFront?: {
    cookieRefresh?: {
      endpoint: string;
      domain: string;
    };
  };
  mcpServers?: Record<
    string,
    {
      customUserVars: Record<
        string,
        {
          title: string;
          description: string;
          sensitive?: boolean;
          optional?: boolean;
        }
      >;
      chatMenu?: boolean;
      isOAuth?: boolean;
      startup?: boolean;
      iconPath?: string;
    }
  >;
  mcpPlaceholder?: string;
  mcpApps?: TMCPAppsPolicy;
  conversationImportMaxFileSize?: number;
  buildInfo?: {
    commit?: string | null;
    commitShort?: string | null;
    branch?: string | null;
    buildDate?: string | null;
  };
  fileUploadSseEnabled?: boolean;
  endpointsDropParamsMap?: EndpointsDropParamsMap;
};

export type TSharedLinkStartupInterface = Pick<
  Partial<TInterfaceConfig>,
  | 'privacyPolicy'
  | 'termsOfService'
  | 'codeHighlightThrottleMs'
  | 'theme'
  | 'artifactUndocking'
  | 'analyticsConsent'
>;

export type TSharedLinkStartupConfig = Pick<TStartupConfig, 'appTitle'> &
  Pick<
    Partial<TStartupConfig>,
    'analyticsGtmId' | 'bundlerURL' | 'customFooter' | 'customVisuals' | 'staticBundlerURL'
  > & {
    interface?: TSharedLinkStartupInterface;
  };

export enum OCRStrategy {
  MISTRAL_OCR = 'mistral_ocr',
  CUSTOM_OCR = 'custom_ocr',
  AZURE_MISTRAL_OCR = 'azure_mistral_ocr',
  VERTEXAI_MISTRAL_OCR = 'vertexai_mistral_ocr',
  DOCUMENT_PARSER = 'document_parser',
}

export enum SearchCategories {
  PROVIDERS = 'providers',
  SCRAPERS = 'scrapers',
  RERANKERS = 'rerankers',
}

export enum SearchProviders {
  SERPER = 'serper',
  SEARXNG = 'searxng',
  TAVILY = 'tavily',
  KEENABLE = 'keenable',
}

export enum ScraperProviders {
  FIRECRAWL = 'firecrawl',
  SERPER = 'serper',
  TAVILY = 'tavily',
  KEENABLE = 'keenable',
}

export enum RerankerTypes {
  JINA = 'jina',
  COHERE = 'cohere',
  NONE = 'none',
}

export enum SafeSearchTypes {
  OFF = 0,
  MODERATE = 1,
  STRICT = 2,
}

/**
 * Normalizes a SearXNG engine list into the comma-separated form the API expects.
 * Accepts the YAML list or comma-separated string an operator may write, and is
 * shared by schema validation and callers that load web search directly from raw input.
 */
export function normalizeSearxngEngines(engines?: string | string[]): string | undefined {
  if (engines == null) {
    return undefined;
  }
  const normalized = (Array.isArray(engines) ? engines : engines.split(','))
    .map((engine) => engine.trim())
    .filter(Boolean);
  return normalized.length ? normalized.join(',') : undefined;
}

export const webSearchSchema = z.object({
  allowedAddresses: allowedAddressesSchema,
  serperApiKey: z.string().optional().default('${SERPER_API_KEY}'),
  serperApiKeyPreview: apiKeyPreviewSchema,
  searxngInstanceUrl: z.string().optional().default('${SEARXNG_INSTANCE_URL}'),
  searxngApiKey: z.string().optional().default('${SEARXNG_API_KEY}'),
  searxngApiKeyPreview: apiKeyPreviewSchema,
  firecrawlApiKey: z.string().optional().default('${FIRECRAWL_API_KEY}'),
  firecrawlApiKeyPreview: apiKeyPreviewSchema,
  firecrawlApiUrl: z.string().optional().default('${FIRECRAWL_API_URL}'),
  firecrawlVersion: z.string().optional().default('${FIRECRAWL_VERSION}'),
  tavilyApiKey: z.string().optional().default('${TAVILY_API_KEY}'),
  tavilyApiKeyPreview: apiKeyPreviewSchema,
  tavilySearchUrl: z.string().optional().default('${TAVILY_SEARCH_URL}'),
  tavilyExtractUrl: z.string().optional().default('${TAVILY_EXTRACT_URL}'),
  keenableApiKey: z.string().optional().default('${KEENABLE_API_KEY}'),
  keenableApiKeyPreview: apiKeyPreviewSchema,
  keenableApiUrl: z.string().optional().default('${KEENABLE_API_URL}'),
  jinaApiKey: z.string().optional().default('${JINA_API_KEY}'),
  jinaApiKeyPreview: apiKeyPreviewSchema,
  jinaApiUrl: z.string().optional().default('${JINA_API_URL}'),
  cohereApiKey: z.string().optional().default('${COHERE_API_KEY}'),
  cohereApiKeyPreview: apiKeyPreviewSchema,
  searchProvider: z.nativeEnum(SearchProviders).optional(),
  scraperProvider: z.nativeEnum(ScraperProviders).optional(),
  rerankerType: z.nativeEnum(RerankerTypes).optional(),
  scraperTimeout: z.number().int().nonnegative().optional(),
  rerankerTimeout: outboundTimeoutMs,
  safeSearch: z.nativeEnum(SafeSearchTypes).default(SafeSearchTypes.MODERATE),
  firecrawlOptions: z
    .object({
      formats: z.array(z.string()).optional(),
      includeTags: z.array(z.string()).optional(),
      excludeTags: z.array(z.string()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      waitFor: z.number().optional(),
      timeout: z.number().int().nonnegative().optional(),
      maxAge: z.number().optional(),
      mobile: z.boolean().optional(),
      skipTlsVerification: z.boolean().optional(),
      blockAds: z.boolean().optional(),
      removeBase64Images: z.boolean().optional(),
      parsePDF: z.boolean().optional(),
      storeInCache: z.boolean().optional(),
      zeroDataRetention: z.boolean().optional(),
      location: z
        .object({
          country: z.string().optional(),
          languages: z.array(z.string()).optional(),
        })
        .optional(),
      onlyMainContent: z.boolean().optional(),
      changeTrackingOptions: z
        .object({
          modes: z.array(z.string()).optional(),
          schema: z.record(z.string(), z.unknown()).optional(),
          prompt: z.string().optional(),
          tag: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
  searxngSearchOptions: z
    .object({
      engines: z
        .union([z.string(), z.array(z.string())])
        .transform(normalizeSearxngEngines)
        .optional(),
      language: z.string().optional(),
      timeRange: z.enum(['day', 'month', 'year']).optional(),
      timeout: z.number().int().positive().max(120000).optional(),
    })
    .optional(),
  tavilySearchOptions: z
    .object({
      searchDepth: z.enum(['basic', 'advanced', 'fast', 'ultra-fast']).optional(),
      maxResults: z.number().int().min(1).max(20).optional(),
      includeImages: z.boolean().optional(),
      includeAnswer: z.union([z.boolean(), z.enum(['basic', 'advanced'])]).optional(),
      includeRawContent: z.union([z.boolean(), z.enum(['markdown', 'text'])]).optional(),
      includeDomains: z.array(z.string()).optional(),
      excludeDomains: z.array(z.string()).optional(),
      topic: z.enum(['general', 'news', 'finance']).optional(),
      timeRange: z.enum(['day', 'week', 'month', 'year', 'd', 'w', 'm', 'y']).optional(),
      includeImageDescriptions: z.boolean().optional(),
      includeFavicon: z.boolean().optional(),
      chunksPerSource: z.number().int().min(1).max(3).optional(),
      safeSearch: z.boolean().optional(),
      timeout: z.number().int().nonnegative().max(120000).optional(),
    })
    .optional(),
  tavilyScraperOptions: z
    .object({
      extractDepth: z.enum(['basic', 'advanced']).optional(),
      includeImages: z.boolean().optional(),
      includeFavicon: z.boolean().optional(),
      format: z.enum(['markdown', 'text']).optional(),
      timeout: z.number().int().nonnegative().max(120000).optional(),
    })
    .optional(),
  keenableSearchOptions: z
    .object({
      maxResults: z.number().int().min(1).max(20).optional(),
      site: z.string().optional(),
      attributionTitle: z.string().optional(),
      timeout: z.number().int().nonnegative().max(120000).optional(),
    })
    .optional(),
  keenableScraperOptions: z
    .object({
      attributionTitle: z.string().optional(),
      timeout: z.number().int().nonnegative().max(120000).optional(),
    })
    .optional(),
});

export type TWebSearchConfig = DeepPartial<z.infer<typeof webSearchSchema>>;

export const ocrSchema = z.object({
  allowedAddresses: allowedAddressesSchema,
  /** Maximum buffered upload metadata response from a Mistral-compatible provider. */
  uploadResponseMaxBytes: z.number().int().min(1024).max(16_777_216).optional(),
  mistralModel: z.string().optional(),
  apiKey: z.string().optional().default('${OCR_API_KEY}'),
  apiKeyPreview: apiKeyPreviewSchema,
  baseURL: z.string().optional().default('${OCR_BASEURL}'),
  strategy: z.nativeEnum(OCRStrategy).default(OCRStrategy.MISTRAL_OCR),
});

export const balanceSchema = z
  .object({
    enabled: z.boolean().optional().default(false),
    startBalance: z.number().optional().default(20000),
    autoRefillEnabled: z.boolean().optional().default(false),
    refillIntervalValue: z.number().optional().default(30),
    refillIntervalUnit: z.enum(REFILL_INTERVAL_UNITS).optional().default('days'),
    refillAmount: z.number().optional().default(10000),
    /** Add credits on exhaustion, or replace the allowance on the next read/request once due. */
    refillMode: z.enum(BALANCE_REFILL_MODES).optional().default('add'),
    /** Aligns every period to this instant plus whole intervals (e.g. a Monday at 00:00Z for
     *  weekly resets); omitted, each user's period runs from their own last refill. */
    refillAnchor: z
      .string()
      .refine((anchor) => parseRefillAnchor(anchor) != null, {
        message: 'Use an ISO 8601 timestamp with a Z or ±HH:MM offset',
      })
      .optional(),
    reservationTtlMs: z
      .number()
      .int()
      .min(MIN_BALANCE_RESERVATION_TTL_MS)
      .optional()
      .default(DEFAULT_BALANCE_RESERVATION_TTL_MS),
    /** How the UI presents the balance; `credits` keeps the raw figure. */
    display: z.enum(BALANCE_DISPLAY_MODES).optional().default('credits'),
  })
  .superRefine((balance, ctx) => {
    if (
      balance.refillMode === 'reset' &&
      !(Number.isInteger(balance.refillIntervalValue) && balance.refillIntervalValue > 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['refillIntervalValue'],
        message: 'Reset intervals must be positive integers',
      });
    }
    if (
      balance.refillAnchor != null &&
      !(Number.isInteger(balance.refillIntervalValue) && balance.refillIntervalValue > 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['refillIntervalValue'],
        message: 'Anchored intervals must be positive integers',
      });
    }
  });

export const transactionsSchema = z.object({
  enabled: z.boolean().optional().default(true),
});

export const DEFAULT_MEMORY_MAX_INPUT_TOKENS = 12000;

export const memorySchema = z.object({
  disabled: z.boolean().optional(),
  validKeys: z.array(z.string()).optional(),
  tokenLimit: z.number().optional(),
  charLimit: z.number().optional().default(10000),
  maxInputTokens: z.number().int().positive().optional().default(DEFAULT_MEMORY_MAX_INPUT_TOKENS),
  personalize: z.boolean().default(true),
  messageWindowSize: z.number().optional().default(5),
  agent: z
    .union([
      z.object({
        enabled: z.boolean().optional(),
        id: z.string(),
      }),
      z.object({
        enabled: z.boolean().optional(),
        provider: z.string(),
        model: z.string(),
        instructions: z.string().optional(),
        model_parameters: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
      }),
    ])
    .optional(),
});

export type TMemoryConfig = DeepPartial<z.infer<typeof memorySchema>>;

export const summarizationTriggerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('token_ratio'),
    value: z.number().finite().min(0).max(1),
  }),
  z.object({
    type: z.literal('remaining_tokens'),
    value: z.number().finite().int().positive(),
  }),
  z.object({
    type: z.literal('messages_to_refine'),
    value: z.number().finite().int().positive(),
  }),
]);

export const contextPruningSchema = z.object({
  enabled: z.boolean().optional(),
  keepLastAssistants: z.number().min(0).max(10).optional(),
  softTrimRatio: z.number().min(0).max(1).optional(),
  hardClearRatio: z.number().min(0).max(1).optional(),
  minPrunableToolChars: z.number().min(0).optional(),
});

export const retainRecentConfigSchema = z.object({
  turns: z.number().min(0).max(20).optional(),
  tokens: z.number().positive().optional(),
});

/**
 * When a run compacts on its own. `threshold` is the share of the agent's context budget at which
 * a run compacts before its next model call; `false` turns that off. `overflowRecovery` reads a
 * generic provider rejection of a near-full prompt as a context overflow, so the run compacts and
 * retries once instead of failing.
 */
export const compactionPolicySchema = z.object({
  threshold: z.union([z.number().gt(0).max(1), z.literal(false)]).optional(),
  overflowRecovery: z.boolean().optional(),
});

export type CompactionPolicy = z.infer<typeof compactionPolicySchema>;

export const summarizationConfigSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  parameters: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional(),
  trigger: summarizationTriggerSchema.optional(),
  prompt: z.string().optional(),
  updatePrompt: z.string().optional(),
  reserveRatio: z.number().min(0).max(1).optional(),
  maxSummaryTokens: z.number().positive().optional(),
  contextPruning: contextPruningSchema.optional(),
  retainRecent: retainRecentConfigSchema.optional(),
  compaction: compactionPolicySchema.optional(),
});

export type SummarizationConfig = z.infer<typeof summarizationConfigSchema>;

const customEndpointsSchema = z.array(endpointSchema.partial()).optional();

/**
 * Validates a messageFilter PII regex at config load. Defaults to native RegExp so browser
 * builds add no extra engine; the server injects a check backed by the linear-time runtime
 * engine (RE2) via setMessageFilterRegexValidator, so a pattern the runtime cannot compile
 * (backreferences, lookaround, control escapes, and so on) is rejected at load rather than
 * silently dropped at request time.
 */
interface MessageFilterRegexValidation {
  readonly supported: boolean;
  readonly programSize?: number;
}

type MessageFilterRegexValidationResult = boolean | MessageFilterRegexValidation;

let messageFilterRegexValidator: (pattern: string) => MessageFilterRegexValidationResult = (
  value,
) => {
  try {
    new RegExp(value, 'g');
    return true;
  } catch {
    return false;
  }
};

export const setMessageFilterRegexValidator = (
  validate: (pattern: string) => MessageFilterRegexValidationResult,
): void => {
  messageFilterRegexValidator = validate;
};

const messageFilterPiiCustomPatternSchema = z.object({
  id: z.string().min(1).max(MAX_PII_PATTERN_ID_LENGTH),
  label: z.string().min(1).max(MAX_PII_PATTERN_LABEL_LENGTH),
  regex: z.string().min(1).max(MAX_PII_PATTERN_LENGTH),
});

export const messageFilterPiiSchema = z
  .object({
    starterPatterns: z
      .array(z.string().max(MAX_PII_PATTERN_ID_LENGTH))
      .max(MAX_PII_PATTERNS_PER_SOURCE)
      .optional(),
    customPatterns: z
      .array(messageFilterPiiCustomPatternSchema)
      .max(MAX_PII_PATTERNS_PER_SOURCE)
      .optional(),
  })
  .superRefine((pii, context) => {
    let regexCharacters = 0;
    let regexInstructions = 0;
    for (let index = 0; index < (pii.customPatterns?.length ?? 0); index++) {
      const pattern = pii.customPatterns?.[index];
      if (pattern == null) {
        continue;
      }
      regexCharacters += pattern.regex.length;
      const result = messageFilterRegexValidator(pattern.regex);
      const supported = typeof result === 'boolean' ? result : result.supported;
      if (!supported) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customPatterns', index, 'regex'],
          message:
            'Unsupported regex: not compatible with the RE2 engine (no backreferences, lookaround, or control escapes)',
        });
        continue;
      }
      if (typeof result !== 'boolean' && result.programSize != null) {
        regexInstructions += result.programSize;
      }
    }
    if (regexCharacters > MAX_PII_CUSTOM_REGEX_CHARACTERS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customPatterns'],
        message: `Custom PII regexes may contain at most ${MAX_PII_CUSTOM_REGEX_CHARACTERS} characters in total`,
      });
    }
    if (regexInstructions > MAX_PII_CUSTOM_REGEX_INSTRUCTIONS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customPatterns'],
        message: `Custom PII regexes may compile to at most ${MAX_PII_CUSTOM_REGEX_INSTRUCTIONS} instructions in total`,
      });
    }
  });

export type MessageFilterPiiConfig = z.infer<typeof messageFilterPiiSchema>;

export const messageFilterSchema = z.object({
  pii: messageFilterPiiSchema.optional(),
});

export type MessageFilterConfig = z.infer<typeof messageFilterSchema>;

/** User fields a deployment may select as the Langfuse trace `userId`. */
export const LANGFUSE_TRACE_USER_ID_FIELDS = [
  'id',
  'email',
  'username',
  'name',
  'openidId',
  'samlId',
  'ldapId',
  'googleId',
  'githubId',
  'discordId',
  'appleId',
  'facebookId',
] as const;
export type LangfuseTraceUserIdField = (typeof LANGFUSE_TRACE_USER_ID_FIELDS)[number];

/** User fields a deployment may copy into Langfuse trace metadata. */
export const LANGFUSE_TRACE_USER_METADATA_FIELDS = [
  ...LANGFUSE_TRACE_USER_ID_FIELDS,
  'role',
  'provider',
] as const;
export type LangfuseTraceUserMetadataField = (typeof LANGFUSE_TRACE_USER_METADATA_FIELDS)[number];

/** Request fields a deployment may copy into Langfuse trace metadata. */
export const LANGFUSE_TRACE_CONVERSATION_METADATA_FIELDS = [
  'conversationId',
  'endpoint',
  'endpointType',
  'provider',
  'model',
  'modelLabel',
  'spec',
] as const;
export type LangfuseTraceConversationMetadataField =
  (typeof LANGFUSE_TRACE_CONVERSATION_METADATA_FIELDS)[number];

/** Deployment policy and optional identity and metadata fields for Langfuse traces. */
export const langfuseTraceConfigSchema = z.object({
  /** Defaults to all eligible chats. Only a saved primary agent qualifies under `agents`. */
  scope: z.enum(['all', 'agents']).optional(),
  /**
   * Which user field becomes the trace `userId`. Defaults to the internal user
   * id; a user with no value for the chosen field keeps the internal id.
   */
  userIdField: z.enum(LANGFUSE_TRACE_USER_ID_FIELDS).optional(),
  /** User fields exported as `librechat.user.<field>` trace metadata. */
  userMetadataFields: z.array(z.enum(LANGFUSE_TRACE_USER_METADATA_FIELDS)).optional(),
  /**
   * Request fields exported as trace metadata: `librechat.conversation.id`,
   * `librechat.endpoint`, `librechat.endpoint.type`, `librechat.provider`,
   * `librechat.model`, `librechat.model.label`, and `librechat.spec`.
   */
  conversationMetadataFields: z
    .array(z.enum(LANGFUSE_TRACE_CONVERSATION_METADATA_FIELDS))
    .optional(),
  /**
   * Whether temporary chats, including chats forced temporary by
   * `interface.retentionMode: "ephemeral"`, are traced and receive feedback
   * scores. Defaults to false: a temporary chat reaches no Langfuse destination.
   */
  temporaryChats: z.boolean().optional(),
});

export type LangfuseTraceConfig = z.infer<typeof langfuseTraceConfigSchema>;

/**
 * Format new stored user credentials (tool, web search and MCP custom user variable values)
 * are written in. Both formats are always readable; `legacy` keeps writes readable by
 * replicas on releases that predate `v3` during a rolling upgrade.
 */
export const credentialsConfigSchema = z
  .object({
    writeFormat: z.enum(['v3', 'legacy']).default('v3'),
  })
  .strict();

export type TCredentialsConfig = z.infer<typeof credentialsConfigSchema>;

const integrationScopeListSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(INTEGRATION_SCOPE_MAX_LENGTH)
      .regex(/^[A-Za-z0-9_:.-]+$/, 'must be a valid scope or permission name without whitespace'),
  )
  .max(INTEGRATION_SCOPES_MAX)
  .transform((scopes) => Array.from(new Set(scopes)));

const integrationOAuthClientSchema = z
  .object({ clientId: agentEventReferenceSchema, clientSecret: agentEventReferenceSchema })
  .strict();

const optBool = z.boolean().optional();
const optScopes = integrationScopeListSchema.optional();
const integrationTimingSchema = {
  flowTimeoutMinutes: z.number().int().min(1).max(60).optional(),
  requestTimeoutSeconds: z.number().int().min(1).max(60).optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
};

const pullsOnlyProviderSchema = (withHost: boolean) =>
  z
    .object({
      enabled: optBool,
      ...(withHost ? { host: pullRequestHostSchema.optional() } : {}),
      oauth: integrationOAuthClientSchema.optional(),
      features: z.object({ pulls: optBool }).strict().optional(),
      scopes: z.object({ pulls: optScopes }).strict().optional(),
      ...integrationTimingSchema,
    })
    .strict();

/** Operator config for unified provider integrations (librechat.yaml only). */
export const integrationsConfigSchema = z
  .object({
    maxAccountsPerProvider: z.number().int().min(1).max(20).optional(),
    revokeOnDisconnect: optBool,
    ...integrationTimingSchema,
    github: z
      .object({
        enabled: optBool,
        host: pullRequestHostSchema.optional(),
        oauthApp: integrationOAuthClientSchema.optional(),
        app: integrationOAuthClientSchema.optional(),
        features: z.object({ pulls: optBool, events: optBool, tools: optBool }).strict().optional(),
        scopes: z
          .object({
            pulls: optScopes,
            pullsPrivate: optScopes,
            events: optScopes,
            tools: optScopes,
          })
          .strict()
          .optional(),
        ...integrationTimingSchema,
      })
      .strict()
      .optional(),
    linear: z
      .object({
        enabled: optBool,
        oauth: integrationOAuthClientSchema.optional(),
        features: z.object({ tools: optBool }).strict().optional(),
        scopes: z.object({ tools: optScopes, toolsWrite: optScopes }).strict().optional(),
        ...integrationTimingSchema,
      })
      .strict()
      .optional(),
    gitlab: pullsOnlyProviderSchema(true).optional(),
    bitbucket: pullsOnlyProviderSchema(false).optional(),
  })
  .strict();

export type TIntegrationsConfig = z.infer<typeof integrationsConfigSchema>;

/** Text one span may have scanned for a protected trace before the rest of it is replaced. */
export const DEFAULT_PROTECTED_TRACE_MAX_SPAN_CHARACTERS = 1_048_576;

export const langfuseConfigSchema = z.object({
  enabled: z.boolean().optional(),
  publicKey: z.string().optional(),
  secretKey: z.string().optional(),
  /** Stable Langfuse project identity returned when credentials are verified. */
  projectId: z.string().optional(),
  /** Masked preview of the secret key, stored at write time so
   * admin reads can show which secret key is configured without returning the secret. */
  secretKeyPreview: z.string().optional(),
  /** Routing key for one of the deployment-configured tenant Langfuse destinations. */
  destination: z.string().optional(),
  /**
   * Custom request headers sent on every outbound Langfuse request — trace and
   * media export, feedback scores, and credential verification — for
   * self-hosted instances behind an authenticating proxy or gateway. Values
   * support `${ENV_VAR}` interpolation.
   *
   * Deployment-level only. Trace export batches spans from every user through
   * one exporter, so unlike endpoint headers these cannot carry per-user
   * placeholders. Headers referencing an unset variable, naming an
   * infrastructure secret, or carrying an invalid HTTP field name are dropped
   * with a warning rather than sent.
   *
   * Sent only when the deployment configures exactly one Langfuse origin, and
   * only to that origin. The map cannot say which endpoint it authenticates
   * to, so with several configured origins any choice of recipient would risk
   * disclosing a gateway credential to the others; a warning is logged instead.
   * Multi-destination deployments need per-destination headers, which this
   * schema does not yet express — and note the fanout collector forwards only
   * `Authorization` upstream regardless.
   */
  headers: z.record(z.string(), z.string()).optional(),
  /** Trace user identity and allowlisted user/request metadata. */
  trace: langfuseTraceConfigSchema.optional(),
  /** Tenant admin switch for Langfuse prompt sync. Effective only when the
   *  deployment sets LANGFUSE_PROMPT_SYNC_AVAILABLE.
   *  - enabled: the tenant admin switch itself.
   *  - lockLeaseMs: the per-tenant sync lock lease, in milliseconds (default
   *    300000, clamped to 60000-3600000).
   *  - maxPages: the page cap for one sync request, in pages of up to 100
   *    Langfuse prompts each (default 50, clamped to 1-1000). */
  promptSync: z
    .object({
      enabled: z.boolean().optional(),
      lockLeaseMs: z.number().int().min(60000).max(3600000).optional(),
      maxPages: z.number().int().min(1).max(1000).optional(),
    })
    .optional(),
  /**
   * Content privacy policy for exported traces, applied before trace data
   * leaves the server. `metricsOnly` replaces message, tool, and media
   * content with a redaction marker while keeping trace structure, timing,
   * model, token usage, cost, and error status. The default `full` mode
   * exports content unchanged.
   *
   * Fails closed: when the tracing runtime cannot enforce the policy, trace
   * export is disabled for the run instead of sending unmasked content.
   */
  privacy: z
    .object({
      mode: z.enum(['full', 'metricsOnly']).optional(),
      /** Replacement text used for suppressed content. Blank after
       * trimming is rejected so a configured marker always exists. */
      redactionText: z.string().trim().min(1).max(128).optional(),
    })
    .optional(),
  /**
   * What a chat sends to Langfuse when the deployment protects chats against
   * PII (`filters.<source>.pii`, `messageFilter.pii` or `outputProtection`).
   * Set in librechat.yaml only.
   * - mode `masked` (the default) exports the trace to every destination an
   *   ordinary chat reaches, after every text value in it has been scanned
   *   with the deployment's PII patterns and each match replaced. A span's
   *   failure message, media, encoded bytes and anything else the scan
   *   cannot read is replaced whole, and no user field is exported.
   * - mode `tenant` exports the same masked trace through fanout to the
   *   tenant's own Langfuse project only, and its feedback scores with it.
   *   Without fanout or a tenant project, the chat is not traced.
   * - mode `off` sends nothing.
   * - maxCharacters: the longest text value scanned (default 65536). A
   *   longer one is replaced whole.
   * - maxSpanCharacters: the text scanned for one span (default 1048576).
   *   Past it, the rest of that span's text is replaced whole.
   *
   * Fails closed: with no PII pattern to scan with, a pattern that does not
   * compile, `privacy.mode: metricsOnly`, or a tracing runtime that cannot
   * mask, a protected chat is not traced.
   */
  protectedTraces: z
    .object({
      mode: z.enum(['masked', 'tenant', 'off']).optional(),
      maxCharacters: z.number().int().positive().max(262_144).optional(),
      maxSpanCharacters: z.number().int().positive().max(16_777_216).optional(),
    })
    .strict()
    .optional(),
});

export type LangfuseConfig = z.infer<typeof langfuseConfigSchema>;

export const openIdDiscoverySchema = z.object({
  /** Discovery attempts made before startup continues; `0` retries only in the background. */
  startupAttempts: z.number().int().min(0).max(100).default(1),
  /** Milliseconds between startup and background discovery attempts. */
  retryDelayMs: z.number().int().min(100).max(3_600_000).default(5000),
});

export type TOpenIdDiscoveryConfig = z.infer<typeof openIdDiscoverySchema>;
export const chatProjectsConfigSchema = z
  .object({
    /** Maximum number of reference files attached to one Chat Project. Defaults to 50. `0` turns
     *  project files off, as `files.enabled: false` does. */
    maxFiles: z
      .number()
      .int()
      .min(0)
      .max(MAX_CHAT_PROJECT_FILES_CEILING)
      .optional()
      .default(MAX_CHAT_PROJECT_FILES),
    /** Maximum instruction characters stored for one Chat Project. Defaults to 16000. `0` turns
     *  project instructions off: none can be saved, and stored ones never reach the model. */
    maxInstructionsLength: z
      .number()
      .int()
      .min(0)
      .max(MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH_CEILING)
      .optional()
      .default(MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH),
    /** Maximum description characters stored for one Chat Project. Defaults to 1000. `0` turns
     *  project descriptions off: none can be saved, and stored ones are not shown. */
    maxDescriptionLength: z
      .number()
      .int()
      .min(0)
      .max(MAX_CHAT_PROJECT_DESCRIPTION_LENGTH_CEILING)
      .optional()
      .default(MAX_CHAT_PROJECT_DESCRIPTION_LENGTH),
    /** Most projects one user may own. Unset, there is no cap. Lowering it never removes
     *  projects; it only refuses new ones until the user is under the cap. */
    /** Project reference files, on top of the deployment's `fileConfig` (which every upload
     *  already passes). Unset fields add no project-specific limit. */
    files: z
      .object({
        /** `false` turns project files off: none can be attached, attached ones stop reaching
         *  chats, and the files panel is hidden. Defaults to true. */
        enabled: z.boolean().optional(),
        /** Largest file, in MB, that may be attached to a project. */
        fileSizeLimit: z.number().positive().optional(),
        /** Largest combined size, in MB, of one project's attached files. */
        totalSizeLimit: z.number().positive().optional(),
        /** MIME type patterns (regular expressions, as in `fileConfig`) a project file must match. */
        supportedMimeTypes: supportedMimeTypesSchema.optional(),
      })
      .strict()
      .optional(),
    maxProjectsPerUser: z
      .number()
      .int()
      .positive()
      .max(MAX_CHAT_PROJECTS_PER_USER_CEILING)
      .optional(),
    /** Most projects of others that one person's list and project menus show, by name. Defaults to
     *  100. The search on the Projects page also finds the ones beyond it. */
    maxSharedProjects: z
      .number()
      .int()
      .positive()
      .max(MAX_SHARED_CHAT_PROJECTS_CEILING)
      .optional()
      .default(MAX_SHARED_CHAT_PROJECTS),
  })
  .strict()
  .prefault({});

export type TChatProjectsConfig = z.infer<typeof chatProjectsConfigSchema>;

/** Whether Chat Projects take reference files on this deployment (`files.enabled`, `maxFiles`). */
export function projectFilesEnabled(
  config: Partial<Pick<TChatProjectsConfig, 'files' | 'maxFiles'>> | undefined,
): boolean {
  return config?.files?.enabled !== false && config?.maxFiles !== 0;
}

/** Maximum CAS attempts per ACL document, including the initial attempt. */
export const permissionWriteAttemptsSchema = z.number().int().min(1).max(100).default(3);

/** How long a holder keeps the per-resource permission lease without renewing it. */
export const DEFAULT_ROLE_RENAME_LEASE_TTL_MS = 60_000;
export const permissionLeaseTtlSchema = z.number().int().min(1000).max(600000).default(30000);

/** How long a permission update waits for a contended per-resource lease before answering 409. */
export const permissionLeaseWaitSchema = z.number().int().min(0).max(60000).default(3000);

export const conversationImportsSchema = z.object({
  attachmentMimeTypes: z
    .array(z.string().trim().min(1))
    .max(100)
    .default([
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'audio/mpeg',
      'audio/wav',
      'audio/ogg',
      'video/mp4',
      'application/pdf',
      'text/plain',
    ]),
  maxDepth: z.number().int().positive().max(512).default(128),
  maxNodes: z.number().int().positive().max(8_000_000).default(2_000_000),
  maxConcurrent: z.number().int().positive().max(100).default(4),
  maxEntries: z.number().int().positive().max(100_000).default(20_000),
  maxEntryBytes: z
    .number()
    .int()
    .positive()
    .max(256 * 1024 ** 2)
    .default(64 * 1024 ** 2),
  maxTotalBytes: z
    .number()
    .int()
    .positive()
    .safe()
    .default(4 * 1024 ** 3),
  previewMinutes: z.number().int().positive().max(60).default(15),
  leaseSeconds: z.number().int().positive().max(3600).default(60),
  heartbeatSeconds: z.number().int().positive().max(1800).default(15),
});
export type ConversationImportLimits = z.infer<typeof conversationImportsSchema>;

/**
 * Validation limits for the conversation list's filter facets. The field defaults are the
 * only definition of these values: `getConfigDefaults()` resolves them for AppService, and
 * the parser takes what AppService resolved.
 */
export const conversationListConfigSchema = z.object({
  /** How many endpoint names one filter request may name. The list is a fixed menu of the
   * endpoints a deployment serves, so a request naming more than this is not a user
   * choosing filters: it is an unbounded `$in` arriving from somewhere else. */
  maxEndpointFilters: z.number().int().min(1).max(1_000).default(50),
  /** One endpoint name. Long enough for a custom endpoint, short enough to bound the query. */
  maxEndpointNameLength: z.number().int().min(1).max(1_024).default(128),
});

export type TConversationListConfig = z.infer<typeof conversationListConfigSchema>;

/**
 * Bounded previews of settled tool calls on conversation loads. A client that asks for them
 * receives the start and end of each long output and argument string, without subagent
 * transcripts, and fetches a part in full only when the reader opens it. `enabled: false` sends
 * every load in full, as before previews existed.
 */
export const toolCallPreviewsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Characters of `output` kept per tool call, half from the start and half from the end.
   *  JSON output stays valid JSON, and an exit-status trailer is always kept whole. */
  outputChars: z.number().int().min(256).max(1_000_000).default(512),
  /** Characters of serialized `args` kept per tool call. JSON arguments stay valid JSON with
   *  every field present; only the longest strings are shortened. */
  argsChars: z.number().int().min(256).max(1_000_000).default(512),
  /** Transcript nodes and unique scope lookups per message; exhausted calls keep their transcript. */
  attachmentWorkLimit: z.number().int().min(1).max(1_000_000).default(100_000),
});

export type TToolCallPreviewsConfig = z.infer<typeof toolCallPreviewsConfigSchema>;

export const DEFAULT_PLUGIN_MAX_LINKED_FILES = 10_000;

/** What a plugin guard that crashed, gave no usable answer or ran out of time means for the call. */
export const pluginGuardFailureSchema = z.enum(['allow', 'ask', 'deny']);

export type PluginGuardFailure = z.infer<typeof pluginGuardFailureSchema>;

export const DEFAULT_PLUGIN_GUARD_FAILURE: PluginGuardFailure = 'ask';

export const DEFAULT_PLUGIN_HOOK_TIMEOUT_MS = 60_000;

/** The Agent Plugins packages an operator installs in `DEPLOYMENT_PLUGINS_DIR`. */
export const agentPluginsConfigSchema = z
  .object({
    /** Files and folders the skills of one plugin may read through symlinks inside the package. */
    maxLinkedFiles: z.number().int().min(0).max(1_000_000).default(DEFAULT_PLUGIN_MAX_LINKED_FILES),
    /** `ask` refuses the call where nobody can be asked. A plugin may demand more, never less. */
    onGuardFailure: pluginGuardFailureSchema.default(DEFAULT_PLUGIN_GUARD_FAILURE),
    /**
     * Ends the start when a guard that a plugin declares will not run, and lets no run start in an
     * agent host that has other plugins or hooks than the web process.
     */
    requireGuards: z.boolean().default(false),
    /** How long one hook of a portable `hooks.json` may run. That format has no limit of its own. */
    hookTimeoutMs: z.number().int().min(100).max(600_000).default(DEFAULT_PLUGIN_HOOK_TIMEOUT_MS),
    /** Limits of the plugins people add themselves. Packages of the operator's folder have none. */
    library: z
      .object({
        /** Size of one package as a ZIP file or as the archive of its GitHub repository. */
        maxZipBytes: z.number().int().min(1024).max(1_000_000_000).default(52_428_800),
        /** Size of the files of one package once they are unpacked. */
        maxUnpackedBytes: z.number().int().min(1024).max(4_000_000_000).default(209_715_200),
        /** Files in one ZIP file or repository. */
        maxFiles: z.number().int().min(1).max(100_000).default(5000),
        /** Plugins one person may have, their own and those others share. */
        maxPerUser: z.number().int().min(1).max(10_000).default(50),
        /** How long a version that an update replaced is kept after nobody gets it any more. */
        keepReplacedMs: z.number().int().min(0).max(2_592_000_000).default(86_400_000),
        /** How long the download of a repository may take. */
        downloadTimeoutMs: z.number().int().min(1000).max(600_000).default(30_000),
        /** Unpacked packages each server process keeps on its disk for the runs that use them. Those
         * it just dropped stay for ten minutes and may take as much again. */
        cacheBytes: z.number().int().min(1024).max(100_000_000_000).default(1_073_741_824),
        /** Repositories one server process downloads at the same time. Uploads do not wait for them. */
        maxDownloadsAtOnce: z.number().int().min(1).max(100).default(4),
        /** Packages one server process reads at the same time. Each is held in memory meanwhile. */
        maxReadsAtOnce: z.number().int().min(1).max(100).default(2),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type TPluginLibraryConfig = z.infer<typeof agentPluginsConfigSchema>['library'];

/** Regional role caching. Change streams must be enabled on the roles collection. */
export const roleCacheConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Keep bounded caching but stop watchers during staged rollout or source failures. */
  changeStreamsEnabled: z.boolean().default(true),
  ttlMs: z.number().int().min(1000).max(300_000).default(60_000),
  retryDelayMs: z.number().int().min(100).max(60_000).default(1000),
  maxAwaitTimeMs: z.number().int().min(100).max(5000).default(1000),
});

export const persistenceConfigSchema = z
  .object({
    favorites: z.enum(['mongo', 'postgres']).default('mongo'),
    postgres: z
      .object({
        connectionStringEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        max: z.number().int().min(1).max(100).default(10),
        maxWaiting: z.number().int().min(1).max(1000).default(100),
        acquireTimeoutMs: z.number().int().min(1).max(60000).default(5000),
        queryTimeoutMs: z.number().int().min(1).max(300000).default(15000),
        idleTimeoutMs: z.number().int().min(1).max(300000).default(30000),
      })
      .strict()
      .optional(),
  })
  .strict()
  .default({ favorites: 'mongo' })
  .superRefine((config, context) => {
    if (config.favorites === 'postgres' && !config.postgres) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['postgres'],
        message: 'PostgreSQL configuration is required',
      });
    }
  });

/** Local APP_CONFIG retention only; eviction changes cache hits, never resolved configuration. */
export const DEFAULT_CONFIG_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CONFIG_CACHE_MAX_ENTRIES = 1000;

const serverReadinessChecksSchema = z
  .object({
    redis: z.boolean().default(true),
    oidc: z.boolean().default(false),
    /** Off by default: servers that share a database would all be taken out of traffic at once. */
    database: z.boolean().default(false),
  })
  .strict();

export const DEFAULT_READINESS_SILENT_MS = 5000;

export const serverReadinessSchema = z
  .object({
    checks: serverReadinessChecksSchema.default({ redis: true, oidc: false, database: false }),
    /** How long Redis or the database may leave `/readyz` without an answer before it returns 503. */
    silentMs: z.number().int().min(3000).max(300_000).default(DEFAULT_READINESS_SILENT_MS),
  })
  .strict();

export const streamRuntimeReconcileAttemptsSchema = z.number().int().min(1).max(32).default(8);

const serverConfigSchema = z
  .object({
    streams: z
      .object({
        /** Maximum confirmation reads when a generation changes during runtime recovery. */
        maxRuntimeReconcileAttempts: streamRuntimeReconcileAttemptsSchema,
      })
      .strict()
      .optional(),
    readiness: serverReadinessSchema.default({
      checks: { redis: true, oidc: false, database: false },
      silentMs: DEFAULT_READINESS_SILENT_MS,
    }),
  })
  .strict()
  .default({
    readiness: {
      checks: { redis: true, oidc: false, database: false },
      silentMs: DEFAULT_READINESS_SILENT_MS,
    },
  });

export type TServerReadinessChecks = z.infer<typeof serverReadinessChecksSchema>;
const localCacheLimits = z
  .object({
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_CONFIG_CACHE_MAX_BYTES),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_CONFIG_CACHE_MAX_ENTRIES),
  })
  .strict();

export const defaultTwoFactorLifetimes = {
  setupTtlSeconds: 600,
  acknowledgementTtlSeconds: 300,
  finalizationTtlSeconds: 300,
  loginChallengeTtlSeconds: 300,
} as const;

export const defaultTwoFactorConfig = {
  ...defaultTwoFactorLifetimes,
  /** Whether Google, OpenID, SAML and the other outside sign-ins ask for the account's code. */
  externalSignIn: true,
} as const;

const tokenLifetimeSeconds = z.number().int().positive().safe();

export const nameChangeEnabled = (settings?: { enabled?: boolean }) => settings?.enabled ?? true;

export const displayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{M}\p{N}\p{Zs}.'’ʼ-]+$/u);

export const openAICacheOptionsSchema = z.object({
  ttl: z.enum(['30m', '12h']),
  mode: z.literal('implicit').optional(),
});

const endpointsSchema = z
  .object({
    allowedAddresses: allowedAddressesSchema,
    /**
     * Milliseconds the admin config catalog (`GET /api/admin/config/catalog`) reuses a scope's
     * model lists while its endpoint config is unchanged, up to one hour; `0` resolves them on
     * every read, where a fetched list may still come from the two-minute model-list cache.
     * Only librechat.yaml sets it. Omission keeps `DEFAULT_CATALOG_MODELS_TTL_MS` (two minutes).
     */
    catalogModelsTtlMs: z.number().int().min(0).max(3_600_000).optional(),
    /**
     * Defaults applied to every endpoint. Omit-based, so options added to
     * `baseEndpointSchema` are inherited here automatically — no list to
     * maintain (contrast `azureEndpointSchema`, which enumerates via
     * `.pick()`). Resolution order at read sites is `all` > the named
     * endpoint > a custom endpoint's own config.
     */
    all: baseEndpointSchema.omit({ baseURL: true }).optional(),
    [EModelEndpoint.openAI]: modelListEndpointSchema
      .extend({
        addParams: z
          .object({
            prompt_cache_options: openAICacheOptionsSchema.optional(),
            /** Decides the API for every request, for a reverse proxy LibreChat cannot tell apart. */
            useResponsesApi: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    [EModelEndpoint.google]: googleEndpointSchema.optional(),
    [EModelEndpoint.anthropic]: anthropicEndpointSchema.optional(),
    [EModelEndpoint.azureOpenAI]: azureEndpointSchema.optional(),
    [EModelEndpoint.agents]: agentsEndpointSchema.unwrap().optional(),
    [EModelEndpoint.custom]: customEndpointsSchema.optional(),
    [EModelEndpoint.bedrock]: bedrockEndpointSchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one `endpoints` field must be provided.',
  })
  .optional();

export const meiliRetentionSchema = z
  .object({
    /** Zero disables scheduled removal of expired search projections. */
    intervalMs: z.number().int().min(0).max(2_147_483_647).default(60_000),
    /** Maximum documents selected per index per sweep. */
    batchSize: z.number().int().min(1).max(1_000).default(100),
  })
  .strict();

export const DEFAULT_SEARCH_STARTUP_RETRY_MAX_MS = 60_000;

export const protectedSearchPoolSchema = z
  .object({
    max: z.number().int().min(1).max(100).default(6),
    maxWaiting: z.number().int().min(1).max(1_000).default(24),
    acquireTimeoutMs: z.number().int().min(1).max(2_147_483_647).default(2_000),
    queryTimeoutMs: z.number().int().min(1).max(2_147_483_647).default(10_000),
    idleTimeoutMs: z.number().int().min(1).max(2_147_483_647).default(5_000),
  })
  .strict();

/** Limits of the visuals that a model draws itself, for the `custom_visuals` capability. */
export const customVisualsSchema = z
  .object({
    /** Characters of one, with its title and sentence. A longer one is shown in words. */
    maxCharacters: z.number().int().min(1_000).max(24_000).default(24_000),
    /** How many of one answer are drawn. The others are shown in words. */
    maxPerAnswer: z.number().int().min(1).max(10).default(2),
    /** Pixels. A taller one scrolls inside. */
    maxHeight: z.number().int().min(100).max(2_000).default(800),
    /** Milliseconds without a sign of life, while it can be seen, after which one is closed. */
    silentMs: z.number().int().min(1_000).max(60_000).default(3_000),
  })
  .strict();

export const visualsConfigSchema = z
  .object({ custom: customVisualsSchema.default(() => customVisualsSchema.parse({})) })
  .strict();

/** What the browser needs to draw them: their limits, and the page that they are drawn in. */
export type TCustomVisuals = z.infer<typeof customVisualsSchema> & { url: string };

/**
 * Section for the standalone artifact library, separate from the `artifacts` agent
 * capability that renders artifacts written inside a message. Readers go through this
 * constant, so the key is spelled in one place.
 */
export const EXHIBITS_CONFIG_KEY = 'exhibits';

const liveToolsSchema = z.object({ tools: z.array(z.string().min(1)) }).strict();

const exhibitsLiveSchema = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * Which tools pages may call, by server. Each person is asked before a page uses any of them.
     */
    mcp: z
      .object({
        /**
         * Only these, and only of servers in the configuration. Without it, a page may use the
         * servers of the person who looks at it. `{}` allows none.
         */
        allow: z.record(z.string(), liveToolsSchema).optional(),
        /** Never these: `true` for all tools of a server. Wins over `allow`. */
        exclude: z
          .record(z.string(), z.union([z.literal(true), liveToolsSchema]))
          .default(() => ({})),
        /** Calls that one person's view of one artifact may make in a minute. */
        callsPerMinute: z.number().int().min(1).max(1_000).default(30),
        /** The same for all artifacts that a person has open. */
        callsPerMinuteTotal: z.number().int().min(1).max(10_000).default(60),
        /** Calls of all people together to one server in a minute. Without it there is no limit. */
        callsPerMinutePerServer: z.number().int().min(1).max(100_000).optional(),
        /** Calls of one person from one artifact to one server at the same time. */
        parallelPerServer: z.number().int().min(1).max(10).default(4),
        /**
         * Calls of all people together to one server at the same time, in one process of LibreChat.
         * Without it, half of what the process does at once, so that a slow server leaves room. One
         * person gets at most half of these.
         */
        maxActivePerServer: z.number().int().min(1).max(1_000).optional(),
        /**
         * Milliseconds for one call on the server, with waiting for a place and connecting. The time
         * in which a person decides whether to allow it comes before and does not count.
         */
        callTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
        /**
         * Seconds after which the identity provider is asked again for a token that it has refused
         * for a server, or a token that a server does not take is replaced again. A new sign-in is
         * tried at once.
         */
        exchangeRetrySeconds: z.number().int().min(30).max(86_400).default(300),
        /** Largest result of a call in KB. A larger one is refused, not cut. */
        maxResultKB: z.number().int().min(1).max(4_096).default(256),
      })
      .strict()
      .default(() => ({
        exclude: {},
        callsPerMinute: 30,
        callsPerMinuteTotal: 60,
        parallelPerServer: 4,
        callTimeoutMs: 30_000,
        exchangeRetrySeconds: 300,
        maxResultKB: 256,
      })),
    /** Days after which a person is asked again. */
    consentDays: z.number().int().min(1).max(3_650).default(90),
    /** Seconds for which the browser uses a result again. 0: each call goes to the server. */
    cacheSeconds: z.number().int().min(0).max(300).default(60),
    /** Shortest time in seconds after which an open page may repeat a call by itself. */
    minRefreshSeconds: z.number().int().min(10).max(86_400).default(60),
  })
  .strict();

export const exhibitsConfigSchema = z
  .object({
    /** While this is false, every artifact route answers 404. Can be set for a role or tenant. */
    enabled: z.boolean().default(false),
    /** Largest file in MB. A single request is also bound by the server's 3 MB body limit. */
    fileSizeLimit: z.number().positive().max(100).default(2),
    /** Largest total of one version's files in MB. */
    versionSizeLimit: z.number().positive().max(1_000).default(20),
    maxFiles: z.number().int().min(1).max(1_000).default(200),
    /** Newest versions kept per artifact. Older ones stay only if they have a label. */
    maxVersions: z.number().int().min(1).max(1_000).default(200),
    maxLabelled: z.number().int().min(0).max(1_000).default(100),
    /** Artifacts one user may create. Creates at the same moment can slightly exceed it. */
    maxPerUser: z.number().int().min(0).default(1_000),
    /** Large files of one publish that are uploaded to file storage at the same time. */
    uploadConcurrency: z.number().int().min(1).max(100).default(5),
    /**
     * Where the content of artifacts is served. They are pages a model or another user wrote, so
     * this must not be the address of LibreChat. Without it artifacts cannot be shown.
     */
    origin: z
      .object({
        /** `{artifact}` in place of the first label gives every artifact a host of its own. */
        url: z.string().optional(),
        /** Origins that may show artifacts in a frame. Default: `DOMAIN_CLIENT`. */
        frameAncestors: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    /** Limits of one call of an agent's artifact tools. Files on disk are not affected. */
    tools: z
      .object({
        /** Text in KB a model may write in one call. It is generated token by token, and held in memory. */
        inlineLimit: z.number().int().min(1).max(2_048).default(128),
        /** Text in KB of one file that a read returns at a time. */
        readLimit: z.number().int().min(1).max(1_024).default(64),
        /**
         * Milliseconds until the check of a change must have begun: until one of the server's few
         * places is free and its process has started. After that whole files are saved unchecked
         * and edits are refused as busy. Everyone on a server shares the places, so only
         * librechat.yaml sets this.
         */
        checkStartMs: z.number().int().min(1_000).max(300_000).default(15_000),
        /**
         * Milliseconds that a change may wait to learn how the person's panel displays it, so that
         * the agent hears of errors. Only when someone is connected to the run. 0 turns it off.
         */
        displayWaitMs: z.number().int().min(0).max(10_000).default(3_000),
        /** Files of a chat or a sandbox that one call may copy into an artifact. */
        maxReferences: z.number().int().min(1).max(200).default(50),
        /** Milliseconds for copying files out of a sandbox, waiting for a place in it included. */
        copyTimeoutMs: z.number().int().min(1_000).max(300_000).default(60_000),
      })
      .strict()
      .default({
        inlineLimit: 128,
        readLimit: 64,
        checkStartMs: 15_000,
        displayWaitMs: 3_000,
        maxReferences: 50,
        copyTimeoutMs: 60_000,
      }),
    /**
     * Artifacts written in React. Each change is built by the Code API of the deployment, which
     * needs the `artifact-build` program for it. Turn this on once every server runs a release that
     * knows it: an older one would show the sources of a built artifact.
     */
    react: z
      .object({
        enabled: z.boolean().default(false),
        /** Milliseconds for a whole build, waiting for a place in the Code API included. */
        timeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
      })
      .strict()
      .default({ enabled: false, timeoutMs: 30_000 }),
    /**
     * Pages that show current data: a version lists the calls of MCP tools that its page may make,
     * with the access of whoever looks at it and after asking them. Turn this on once every server
     * runs a release that knows it. An older one cannot open these versions and drops the calls when
     * it saves the next one.
     */
    live: exhibitsLiveSchema.default(() => exhibitsLiveSchema.parse({})),
    /**
     * Pages that show other artifacts inside them. Each person sees there only what they may open
     * themselves. Turn this on once every server runs a release that knows it: an older one drops
     * them when it saves a version.
     */
    embeds: z
      .object({
        enabled: z.boolean().default(false),
        /** Artifacts that one page may show. */
        maxPerPage: z.number().int().min(1).max(20).default(8),
        /** Artifacts inside pages that one person may open in a minute. */
        opensPerMinute: z.number().int().min(1).max(10_000).default(60),
      })
      .strict()
      .default({ enabled: false, maxPerPage: 8, opensPerMinute: 60 }),
    /** What the panel found out when it displayed an artifact, kept for the agent of that person. */
    reports: z
      .object({
        /** Days until a report is removed. The next display writes a new one. */
        retentionDays: z.number().int().min(1).max(365).default(30),
        /** Reports one person may send in a minute. Each display sends one or two. */
        maxPerMinute: z.number().int().min(1).max(1_000).default(30),
      })
      .strict()
      .default({ retentionDays: 30, maxPerMinute: 30 }),
    /**
     * Drawing on an artifact to show the agent what a message is about. The drawing lasts as long as
     * the chat it was sent in. Turn this on once every server runs a release that knows it: an older
     * one does not keep the drawing with the chat, so it is gone after a day.
     */
    markup: z
      .object({
        enabled: z.boolean().default(false),
        /**
         * Notes can also be kept on the artifact. Whoever sees it reads them, except through a public
         * link. Turning this off hides them and deletes none.
         */
        keep: z.boolean().default(false),
        /** Kept notes on one artifact. Two people at the same moment can go over it a little. */
        maxNotes: z.number().int().min(1).max(2_000).default(500),
        /** Those of one person on one artifact. */
        maxNotesPerPerson: z.number().int().min(1).max(500).default(100),
        /** The most days a drawing lasts, even if its chat is still there. Kept notes stay. */
        retentionDays: z.number().int().min(1).max(3_650).optional(),
        /** Drawings one person may send or keep in a minute. */
        maxPerMinute: z.number().int().min(1).max(1_000).default(30),
      })
      .strict()
      .default({
        enabled: false,
        keep: false,
        maxNotes: 500,
        maxNotesPerPerson: 100,
        maxPerMinute: 30,
      }),
    /**
     * Links that open one artifact for people without an account. Only who may share the artifact,
     * and whose role has SHARE_PUBLIC, can make one. `ALLOW_SHARED_LINKS=false` ends them as well.
     *
     * Turn this on once every server runs a release that knows it. An older one does not see that a
     * link needs a version, and can remove it with the other old versions.
     */
    publicLinks: z
      .object({
        enabled: z.boolean().default(false),
        /** Days until a link ends when the person chooses nothing else. */
        defaultDays: z.number().int().min(1).max(3_650).default(30),
        /** The most days a link may last. Also ends links that were made without this limit. */
        maxDays: z.number().int().min(1).max(3_650).optional(),
        /**
         * Opens of public links from one network address in a minute. Visitors have no account
         * and no tenant yet, so the three limits are read from librechat.yaml only.
         */
        opensPerMinute: z.number().int().min(1).max(10_000).default(100),
        /** Of those, the ones that found no working link. Each costs a lookup. */
        refusalsPerMinute: z.number().int().min(1).max(10_000).default(30),
        /** Links one person may make, change or replace in a minute. */
        changesPerMinute: z.number().int().min(1).max(1_000).default(7),
        /** Above this many shared chats, ask before restoring without inspecting each publisher. */
        maxRestoreChats: z.number().int().min(1).max(100).default(20),
      })
      .strict()
      .default({
        enabled: false,
        defaultDays: 30,
        opensPerMinute: 100,
        refusalsPerMinute: 30,
        changesPerMinute: 7,
        maxRestoreChats: 20,
      }),
    /** Background removal of content that deleted artifacts and pruned versions left behind. */
    sweep: z
      .object({
        intervalMs: z.number().int().min(1_000).max(2_147_483_647).default(300_000),
        /** Rows read at a time; a pass continues until nothing is due. */
        batchSize: z.number().int().min(1).max(1_000).default(100),
        /** Rows handled at the same time, which bounds parallel deletions in file storage. */
        concurrency: z.number().int().min(1).max(100).default(5),
      })
      .strict()
      .default({ intervalMs: 300_000, batchSize: 100, concurrency: 5 }),
  })
  .strict();

export type TExhibitsConfig = z.infer<typeof exhibitsConfigSchema>;

const isProgramServiceUrl = (value: string): boolean => {
  if (value.startsWith('unix:/')) return true;
  try {
    const { protocol, username, password, pathname, search, hash } = new URL(value);
    return /^https?:$/.test(protocol) && pathname === '/' && !(username + password + search + hash);
  } catch {
    return false;
  }
};

/** Where MCP servers that are programs (`type: stdio`) run instead of in the LibreChat server. */
export const programServiceSchema = z
  .object({
    /** `http://host:port`, or `unix:` and the path of a socket. */
    url: z
      .string()
      .refine(isProgramServiceUrl, 'Use an address such as unix:/run/mcp-programs/socket')
      .default('unix:/run/mcp-programs/socket'),
    /** The file with the token of the service. */
    tokenFile: z.string().min(1).default('/run/mcp-programs-token/token'),
    /**
     * How often either side says that it is there. Keep it below the time after which a proxy
     * between the two closes a quiet connection.
     */
    pingMs: z.number().int().min(1000).max(300_000).default(15_000),
    /** After how long without a sign of the other side the connection and the program end. */
    idleMs: z.number().int().min(2000).max(600_000).default(45_000),
  })
  .strict()
  .refine(({ pingMs, idleMs }) => idleMs >= 2 * pingMs, {
    path: ['idleMs'],
    message: 'idleMs must be at least twice as long as pingMs',
  });

export type ProgramServiceConfig = z.input<typeof programServiceSchema>;

export const configSchema = z.object({
  sessionHandoff: z.boolean().default(false),
  sessionHandoffReceiptDays: z.number().int().min(1).max(365).default(DEFAULT_HANDOFF_RECEIPT_DAYS),
  protectedSearch: z
    .object({
      enabled: z.boolean().default(false),
      intervalMs: z.number().int().min(1_000).max(3_600_000).default(15_000),
      batchSize: z.number().int().min(1).max(100).default(8),
      startupRetryMaxMs: z
        .number()
        .int()
        .min(1_000)
        .max(3_600_000)
        .default(DEFAULT_SEARCH_STARTUP_RETRY_MAX_MS),
      pool: protectedSearchPoolSchema.optional(),
    })
    .strict()
    .optional(),
  persistence: persistenceConfigSchema,
  version: z.string(),
  server: serverConfigSchema,
  telemetry: telemetrySchema.optional(),
  clientLimits: clientLimitsSchema.optional(),
  twoFactor: z
    .object({
      setupTtlSeconds: tokenLifetimeSeconds.default(defaultTwoFactorLifetimes.setupTtlSeconds),
      acknowledgementTtlSeconds: tokenLifetimeSeconds.default(
        defaultTwoFactorLifetimes.acknowledgementTtlSeconds,
      ),
      finalizationTtlSeconds: tokenLifetimeSeconds.default(
        defaultTwoFactorLifetimes.finalizationTtlSeconds,
      ),
      loginChallengeTtlSeconds: tokenLifetimeSeconds.default(
        defaultTwoFactorLifetimes.loginChallengeTtlSeconds,
      ),
      externalSignIn: z.boolean().default(defaultTwoFactorConfig.externalSignIn),
    })
    .default(defaultTwoFactorConfig),
  audit: z
    .object({
      failClosed: z.boolean().optional(),
      /** Records who approved, rejected, edited or answered a tool call. Off by default. */
      toolDecisions: z.boolean().optional(),
    })
    .optional(),
  permissions: z
    .object({
      maxWriteAttempts: permissionWriteAttemptsSchema,
      leaseTtlMs: permissionLeaseTtlSchema,
      roleRenameLeaseTtlMs: permissionLeaseTtlSchema
        .removeDefault()
        .default(DEFAULT_ROLE_RENAME_LEASE_TTL_MS),
      leaseWaitMs: permissionLeaseWaitSchema,
      leasePollMs: z.number().int().min(1).max(60000).default(50),
      leaseIndexBuildWaitMs: z.number().int().min(1).max(60000).default(2000),
    })
    .optional(),
  cache: z.boolean().default(true),
  roleCache: roleCacheConfigSchema.optional(),
  agentPlugins: agentPluginsConfigSchema.optional(),
  configCache: localCacheLimits.optional(),
  authorOrderCache: localCacheLimits.optional(),
  projects: chatProjectsConfigSchema,
  ocr: ocrSchema.optional(),
  webSearch: webSearchSchema.optional(),
  meiliRetention: meiliRetentionSchema.optional(),
  githubCompare: z
    .object({
      enabled: z.boolean().default(false),
      timeoutMs: z.number().int().min(1).max(30000).default(10000),
    })
    .strict()
    .optional(),
  /** Editing a selected area of an image with the agent's image tool. */
  imageEdit: z
    .object({
      /** `auto` sends each tool what it takes: OpenAI-compatible servers get a mask. `marked`
       *  sends every tool a marked copy instead, which a server that rejects or ignores masks
       *  needs. `off` refuses a message that selects an area. */
      area: z.enum(['auto', 'marked', 'off']).default('auto'),
    })
    .strict()
    .optional(),
  langfuse: langfuseConfigSchema.optional(),
  /**
   * The addresses at which settings saved in the admin panel may use a `${NAME}` reference, by
   * name, beyond those librechat.yaml and the environment already send it to. An address covers
   * the paths below it and may hold references itself.
   */
  envDestinations: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.array(z.string().min(1)).min(1))
    .optional(),
  /** Marketplace v2. Tenant base only; `enabled` is set by librechat.yaml alone. */
  marketplace: marketplaceConfigSchema.optional(),
  integrations: integrationsConfigSchema.optional(),
  credentials: credentialsConfigSchema.optional(),
  memory: memorySchema.optional(),
  summarization: summarizationConfigSchema.optional(),
  skillSync: skillSyncConfigSchema,
  skillDeletion: z
    .object({
      /** Enable only after every server that can write Skill files uses upload intents. */
      finalizationEnabled: z.boolean().default(false),
      sweepIntervalMs: z.number().int().min(1_000).default(60_000),
      claimLeaseMs: z.number().int().min(1_000).default(120_000),
      /** Bounds both sweep candidates and per-Skill manifest batches. */
      batchSize: z.number().int().min(1).max(1_000).default(DEFAULT_SKILL_DELETION_BATCH_SIZE),
      recheckIntervalMs: z.number().int().min(60_000).default(3_600_000),
    })
    .strict()
    .default(() => ({
      finalizationEnabled: false,
      sweepIntervalMs: 60_000,
      claimLeaseMs: 120_000,
      batchSize: DEFAULT_SKILL_DELETION_BATCH_SIZE,
      recheckIntervalMs: 3_600_000,
    })),
  [EXHIBITS_CONFIG_KEY]: exhibitsConfigSchema.default(() => exhibitsConfigSchema.parse({})),
  visuals: visualsConfigSchema.optional(),
  secureImageLinks: z.boolean().optional(),
  imageOutputType: z.nativeEnum(EImageOutputType).default(EImageOutputType.PNG),
  conversationImports: conversationImportsSchema.optional(),
  conversationList: conversationListConfigSchema.default(() =>
    conversationListConfigSchema.parse({}),
  ),
  toolCallPreviews: toolCallPreviewsConfigSchema.default(() =>
    toolCallPreviewsConfigSchema.parse({}),
  ),
  includedTools: z.array(z.string()).optional(),
  filteredTools: z.array(z.string()).optional(),
  mcpServers: MCPServersSchema.optional(),
  mcpAppSandbox: z
    .object({
      url: z
        .string()
        .trim()
        .url()
        .refine(
          (value) => {
            try {
              return ['http:', 'https:'].includes(new URL(value).protocol);
            } catch {
              return false;
            }
          },
          { message: 'MCP App sandbox URL must use http:// or https://' },
        )
        .optional(),
      maxSourcesPerDirective: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .default(DEFAULT_MCP_APP_CSP_LIMITS.maxSourcesPerDirective),
      maxSerializedLength: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .default(DEFAULT_MCP_APP_CSP_LIMITS.maxSerializedLength),
      maxPersistedAppBytes: z
        .number()
        .int()
        .positive()
        .max(MAX_MCP_APP_PERSISTED_BYTES)
        .default(DEFAULT_MCP_APP_PERSISTED_BYTES),
      maxPersistedMessageBytes: z
        .number()
        .int()
        .positive()
        .max(MAX_MCP_APP_MESSAGE_BYTES)
        .default(DEFAULT_MCP_APP_MESSAGE_BYTES),
      maxAdmissionRequestsPerMinute: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .default(DEFAULT_MCP_APP_ADMISSION_REQUESTS_PER_MINUTE),
      maxActiveViews: z
        .number()
        .int()
        .positive()
        .max(MAX_MCP_APP_ACTIVE_VIEWS)
        .default(DEFAULT_MCP_APP_MAX_ACTIVE_VIEWS),
      maxActionPreviewChars: z
        .number()
        .int()
        .positive()
        .max(MAX_MCP_APP_ACTION_PREVIEW_CHARS)
        .default(DEFAULT_MCP_APP_ACTION_PREVIEW_CHARS),
      operationLimits: z
        .object({
          maxBytes: z
            .number()
            .int()
            .positive()
            .max(16 * 1024 * 1024)
            .default(DEFAULT_MCP_APP_OPERATION_LIMITS.maxBytes),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .max(10 * 60_000)
            .default(DEFAULT_MCP_APP_OPERATION_LIMITS.timeoutMs),
          maxActive: z
            .number()
            .int()
            .positive()
            .max(256)
            .default(DEFAULT_MCP_APP_OPERATION_LIMITS.maxActive),
          maxActivePerUser: z.number().int().positive().max(256).optional(),
        })
        .prefault({}),
    })
    .prefault({}),
  mcpSettings: z
    .object({
      allowedDomains: z.array(z.string()).optional(),
      allowedAddresses: allowedAddressesSchema,
      programs: programServiceSchema.optional(),
      /** How long a failed OAuth reconnection is remembered before its attempt count resets.
       * Defaults to 24 hours. */
      oauthFailureRetentionMs: z
        .number()
        .int()
        .positive()
        .max(30 * 24 * 60 * 60_000)
        .optional(),
      catalogRecovery: z
        .object({
          discoveryBackoffMs: z
            .array(
              z
                .number()
                .int()
                .positive()
                .max(24 * 60 * 60_000),
            )
            .min(1)
            .max(8)
            .default([5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000]),
          /** How long one server may take to list its tools: for a chat whose catalog is cold, and
           * for the tools the owner of an event trigger is shown to allow. Also how long a run of
           * such a trigger may wait to learn which servers there are. */
          discoveryTimeoutMs: z
            .number()
            .int()
            .positive()
            .max(5 * 60_000)
            .default(3_000),
          /** How long past `discoveryTimeoutMs` a stalled discovery may hold its catalog slot and
           * coalesced requests. It is never cancelled, so OAuth tokens it redeemed still persist,
           * and no other discovery for the same server state starts until it settles. */
          discoverySettleGraceMs: z
            .number()
            .int()
            .nonnegative()
            .max(5 * 60_000)
            .default(10_000),
          reauthRetryMs: z
            .number()
            .int()
            .positive()
            .max(24 * 60 * 60_000)
            .default(30 * 60_000),
          maxStateEntries: z.number().int().positive().max(1_000_000).default(10_000),
          /** Process-wide: how many discoveries released past `discoverySettleGraceMs` may still be
           * running before recovery starts no new discovery until one settles. The default matches
           * the three catalog slots a stalled dependency could hold before discoveries were released. */
          maxDetachedDiscoveries: z.number().int().positive().max(1_000).default(3),
          generationReadTimeoutMs: z.number().int().positive().max(10_000).default(500),
          authorizationFenceRetryMs: z
            .array(z.number().int().nonnegative().max(60_000))
            .min(1)
            .max(8)
            .default([0, 50, 200]),
          authorizationFenceTimeoutMs: z.number().int().positive().max(30_000).default(1_000),
          authorizationFenceRetryIntervalMs: z
            .number()
            .int()
            .positive()
            .max(60 * 60_000)
            .default(30_000),
          authorizationFenceRetryBatchSize: z.number().int().positive().max(10_000).default(100),
        })
        .prefault({}),
      apps: z.boolean().optional(),
      /** Questions a server puts to the person while one of its tools runs. */
      questions: z
        .object({
          /** How often one call may ask before it fails. `0` refuses every question. */
          maxRounds: z.number().int().nonnegative().max(20).default(DEFAULT_MCP_QUESTION_ROUNDS),
          /**
           * How many calls of one person may stay open at a time while a server of an older
           * revision waits for the answer. `0` keeps none, so such a server cannot ask that way.
           */
          maxOpenCalls: z.number().int().nonnegative().max(100).default(DEFAULT_MCP_OPEN_CALLS),
          /** How large the result of such a call may be that one process hands to another. */
          maxResultBytes: z
            .number()
            .int()
            .positive()
            .max(256 * 1024 * 1024)
            .default(DEFAULT_MCP_QUESTION_RESULT_BYTES),
          /**
           * How long such a call waits for one answer, in milliseconds. It holds a connection all
           * that time. An approval that expires sooner ends it as well.
           */
          maxWaitMs: z
            .number()
            .int()
            .positive()
            .max(24 * 60 * 60_000)
            .default(DEFAULT_MCP_QUESTION_WAIT_MS),
        })
        .optional(),
      fileTransfer: z
        .object({
          enabled: z.boolean().default(false),
          maxFiles: z
            .number()
            .int()
            .positive()
            .max(MAX_MCP_FILE_TRANSFER_FILES)
            .default(DEFAULT_MCP_FILE_TRANSFER_MAX_FILES),
          maxFileBytes: z
            .number()
            .int()
            .positive()
            .max(MAX_MCP_FILE_TRANSFER_FILE_BYTES)
            .default(DEFAULT_MCP_FILE_TRANSFER_MAX_FILE_BYTES),
          maxTotalBytes: z
            .number()
            .int()
            .positive()
            .max(MAX_MCP_FILE_TRANSFER_TOTAL_BYTES)
            .default(DEFAULT_MCP_FILE_TRANSFER_MAX_TOTAL_BYTES),
          allowedMimeTypes: z.array(z.string().trim().min(1)).max(100).optional(),
        })
        .optional(),
    })
    .optional(),
  interface: interfaceSchema,
  turnstile: turnstileSchema.optional(),
  /** Maximum days a file may be restored from Trash. Earlier file expiry takes precedence. */
  fileTrashWriteConcurrency: z.number().int().min(1).max(1000).default(4),
  fileTrashPurgeLeaseHours: z.number().int().min(1).max(24).default(24),
  fileTrashPurgeIntervalHours: z.number().int().min(1).max(24).default(24),
  fileTrashBatchSize: z.number().int().min(1).max(1000).default(100),
  fileTrashRetentionDays: z.number().int().min(1).max(3650).default(30),
  /** Maximum rows an explicitly limited GET /files request may return. */
  fileListLimit: z.number().int().positive().default(100),
  /** Maximum query length accepted by GET /files and GET /files/trash `search` parameters. */
  fileSearchMaxLength: z.number().int().positive().default(500),
  fileStrategy: fileStorageSchema.default(FileSources.local),
  fileStrategies: fileStrategiesSchema,
  cloudfront: cloudfrontConfigSchema,
  actions: z
    .object({
      allowedDomains: z.array(z.string()).optional(),
      allowedAddresses: allowedAddressesSchema,
      /** Decoded response bytes accepted from an Action. Defaults to 8 MiB. */
      maxResponseBytes: z
        .number()
        .int()
        .positive()
        .max(64 * 1024 * 1024)
        .optional(),
    })
    .optional(),
  registration: z
    .object({
      socialLogins: z.array(z.string()).optional(),
      bootstrap: registrationBootstrapSchema.optional(),
      allowedDomains: z.array(z.string()).optional(),
      /** Milliseconds a started social login may take to reach its callback; defaults to `DEFAULT_OAUTH_STATE_TTL_MS`. */
      oauthStateTtlMs: z.number().int().min(60_000).max(3_600_000).optional(),
      /** Per-process pending SAML requests when Redis is disabled. */
      samlPendingRequests: z.number().int().min(1).max(100_000).optional(),
      /** OpenID discovery retries; an unset field falls back to its `OPENID_DISCOVERY_RETRY_*` env var, then the schema default. */
      openidDiscovery: partialWithoutDefaults(openIdDiscoverySchema).optional(),
      /** Only sync these Entra group object IDs on sign-in. Omit for all groups, [] for none. */
      entraGroupIds: z.array(z.guid()).optional(),
    })
    .default({ socialLogins: defaultSocialLogins }),
  nameChange: z.object({ enabled: z.boolean().optional() }).optional(),
  backgroundSignIn: backgroundSignInSchema.optional(),
  /** Changing the registered email address. An unset field falls back to its env var, then the
   *  documented default, so an existing deployment keeps the behavior it has today. */
  emailChange: z
    .object({
      /** `ALLOW_EMAIL_CHANGE` when unset; enabled when neither is given. */
      enabled: z.boolean().optional(),
      /** Lifetime of a verification link. */
      tokenTTLSeconds: z.number().int().min(60).max(86_400).optional(),
    })
    .optional(),
  /** WebAuthn passkey enrollment. An unset field falls back to its env var, then the
   *  documented default, so an existing deployment keeps the behavior it has today. */
  passkeys: z
    .object({
      /** `MAX_PASSKEYS_PER_USER` when unset; the documented default when neither is given. */
      perUserMax: z.number().int().min(1).max(100).optional(),
    })
    .default({}),
  balance: balanceSchema.optional(),
  transactions: transactionsSchema.optional(),
  speech: z
    .object({
      tts: ttsSchema.optional(),
      stt: sttSchema.optional(),
      speechTab: speechTab.optional(),
    })
    .optional(),
  rateLimits: rateLimitSchema.optional(),
  /** Worker threads that hash and verify passwords and auth tokens off the event loop. */
  passwordHashing: z
    .object({
      /** Defaults to one less than the CPU count, at most 4. */
      maxWorkers: z.number().int().min(1).max(32).optional(),
    })
    .optional(),
  timeouts: outboundTimeoutsSchema.optional(),
  violationLog: violationLogSchema.optional(),
  messages: z
    .object({
      /** Maximum operations visited per playground recovery batch. */
      playgroundRepairBatchSize: z.number().int().min(1).max(1000).optional(),
      /** Largest `pageSize` accepted by `GET /api/messages`. Defaults to 1000. */
      maxPageSize: z.number().int().min(1).max(10000).optional(),
    })
    .optional(),
  concurrency: lookupConcurrencySchema.optional(),
  spreadsheetParsing: spreadsheetParsingSchema.optional(),
  fileConfig: fileConfigSchema.optional(),
  modelSpecs: specsConfigSchema.optional(),
  filters: filtersConfigSchema.optional(),
  outputProtection: outputProtectionSchema.optional(),
  messageFilter: messageFilterSchema.optional(),
  endpoints: z.preprocess((input) => {
    const endpoints = omitRetiredEndpointKeys(input);
    /** Unlike an explicitly empty object, a retired-only section is ignored. */
    return endpoints !== input && Object.keys(endpoints as object).length === 0
      ? undefined
      : endpoints;
  }, endpointsSchema),
  /** Serve the OpenAPI spec and docs for the public Agents API. Off by default. */
  openapi: z
    .object({
      enabled: z.boolean().optional(),
    })
    .optional(),
});

/**
 * Recursively makes all properties of T optional, including nested objects.
 * Handles arrays, primitives, functions, and Date objects correctly.
 */
export type DeepPartial<T> = T extends (infer U)[]
  ? DeepPartial<U>[]
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<DeepPartial<U>>
    : // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
      T extends Function
      ? T
      : T extends Date
        ? T
        : T extends object
          ? {
              [P in keyof T]?: DeepPartial<T[P]>;
            }
          : T;

export const getConfigDefaults = () => getSchemaDefaults(configSchema);
export type TCustomConfig = DeepPartial<z.infer<typeof configSchema>>;

/**
 * Shape of the `webSearch` block as written in `librechat.yaml`, where
 * `searxngSearchOptions.engines` may still be the YAML list or untrimmed string an
 * operator wrote. Direct callers of the web search loader also accept this form.
 */
export type TWebSearchConfigInput = Omit<
  NonNullable<TCustomConfig['webSearch']>,
  'searxngSearchOptions'
> & {
  searxngSearchOptions?: z.input<typeof webSearchSchema>['searxngSearchOptions'];
};
export type TCustomEndpoints = z.infer<typeof customEndpointsSchema>;

export type TProviderSchema =
  | z.infer<typeof ttsOpenaiSchema>
  | z.infer<typeof ttsElevenLabsSchema>
  | z.infer<typeof ttsLocalaiSchema>
  | undefined;

export enum KnownEndpoints {
  anyscale = 'anyscale',
  apipie = 'apipie',
  cohere = 'cohere',
  fireworks = 'fireworks',
  deepseek = 'deepseek',
  moonshot = 'moonshot',
  groq = 'groq',
  helicone = 'helicone',
  huggingface = 'huggingface',
  lemonade = 'lemonade',
  mistral = 'mistral',
  mlx = 'mlx',
  ollama = 'ollama',
  openrouter = 'openrouter',
  perplexity = 'perplexity',
  scaleway = 'scaleway',
  shuttleai = 'shuttleai',
  'together.ai' = 'together.ai',
  unify = 'unify',
  vercel = 'vercel',
  xai = 'xai',
}

export enum FetchTokenConfig {
  openrouter = KnownEndpoints.openrouter,
  helicone = KnownEndpoints.helicone,
}

export const defaultEndpoints: EModelEndpoint[] = [
  EModelEndpoint.openAI,
  EModelEndpoint.azureOpenAI,
  EModelEndpoint.agents,
  EModelEndpoint.google,
  EModelEndpoint.anthropic,
  EModelEndpoint.custom,
  EModelEndpoint.bedrock,
];

export const alternateName = {
  [EModelEndpoint.openAI]: 'OpenAI',
  [EModelEndpoint.agents]: 'My Agents',
  [EModelEndpoint.azureOpenAI]: 'Azure OpenAI',
  [EModelEndpoint.google]: 'Google',
  [EModelEndpoint.anthropic]: 'Anthropic',
  [EModelEndpoint.custom]: 'Custom',
  [EModelEndpoint.bedrock]: 'AWS Bedrock',
  [KnownEndpoints.lemonade]: 'AMD Lemonade',
  [KnownEndpoints.ollama]: 'Ollama',
  [KnownEndpoints.deepseek]: 'DeepSeek',
  [KnownEndpoints.moonshot]: 'Moonshot',
  [KnownEndpoints.xai]: 'xAI',
  [KnownEndpoints.vercel]: 'Vercel',
  [KnownEndpoints.helicone]: 'Helicone',
  [KnownEndpoints.scaleway]: 'Scaleway',
};

/** Tool calls with Astra, Sol, Luna and Terra require the Responses API. */
const responsesOnlyOpenAIModels = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'];
const responsesReasoningOpenAIModels = [
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
];
/** Catalog models whose native execution defaults to the Responses API. */
export const responsesPreferredOpenAIModels: readonly string[] = [
  // Restricted to approved Daybreak projects, never a universal catalog default.
  'gpt-6.2-cyber',
  'gpt-6-cyber',
  ...responsesOnlyOpenAIModels,
  ...responsesReasoningOpenAIModels,
];

const sharedOpenAIModels = [
  'gpt-5.6',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.5-pro',
  'chat-latest',
  'gpt-5.4',
  'gpt-5.4-pro',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5.3-codex',
  'gpt-5.2',
  'gpt-5.1',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4o-mini',
  'gpt-4o',
];

const sharedAnthropicModels = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-opus-4-5',
];

/**
 * Claude 4+ models are not invocable on-demand by their bare foundation-model
 * ID on the Converse path — Bedrock rejects those with "Invocation of model ID
 * ... with on-demand throughput isn't supported. Retry your request with the ID
 * or ARN of an inference profile that contains this model." Default to the
 * `global.` cross-region profile (no regional pricing premium, widest
 * availability); Opus 4.1 has no global profile, so it uses `us.`.
 */
export const bedrockModels = [
  'global.anthropic.claude-fable-5-2',
  'global.anthropic.claude-fable-5-1',
  'global.anthropic.claude-fable-5',
  'global.anthropic.claude-opus-5-6',
  'global.anthropic.claude-opus-5-5',
  'global.anthropic.claude-opus-5',
  'global.anthropic.claude-sonnet-5-6',
  'global.anthropic.claude-sonnet-5-5',
  'global.anthropic.claude-opus-4-8',
  'global.anthropic.claude-opus-4-7',
  'global.anthropic.claude-sonnet-5',
  'global.anthropic.claude-sonnet-4-6',
  'global.anthropic.claude-opus-4-6-v1',
  'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
  'global.anthropic.claude-haiku-5-5',
  'global.anthropic.claude-haiku-4-5-20251001-v1:0',
  'us.anthropic.claude-opus-4-1-20250805-v1:0',
  // 'cohere.command-text-v14', // no conversation history
  // 'cohere.command-light-text-v14', // no conversation history
  'meta.llama2-13b-chat-v1',
  'meta.llama2-70b-chat-v1',
  'meta.llama3-8b-instruct-v1:0',
  'meta.llama3-70b-instruct-v1:0',
  'meta.llama3-1-8b-instruct-v1:0',
  'meta.llama3-1-70b-instruct-v1:0',
  'mistral.mistral-7b-instruct-v0:2',
  'mistral.mixtral-8x7b-instruct-v0:1',
  'mistral.mistral-large-2402-v1:0',
  'mistral.mistral-large-2407-v1:0',
  'mistral.mistral-small-2402-v1:0',
  'ai21.jamba-instruct-v1:0',
  // 'ai21.j2-mid-v1', // no streaming
  // 'ai21.j2-ultra-v1', no conversation history
  'amazon.titan-text-lite-v1',
  'amazon.titan-text-express-v1',
  'amazon.titan-text-premier-v1:0',
];

export const defaultModels = {
  // TODO: Add agent models (agentsModels)
  [EModelEndpoint.agents]: [
    ...responsesOnlyOpenAIModels,
    ...responsesReasoningOpenAIModels,
    ...sharedOpenAIModels,
  ],
  [EModelEndpoint.google]: [
    // Gemini 4 Models
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-4-argon',
    // Gemini 3.8 Models
    'gemini-3.8-flash',
    // Gemini 3.7 Models
    'gemini-3.7-flash',
    // Gemini 3.6 Models
    'gemini-3.6-flash',
    // Gemini 3.5 Models
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    // Gemini 3.1 Models
    'gemini-3.1-pro-preview',
    'gemini-3.1-pro-preview-customtools',
    // Gemini 3 Models
    'gemini-3-flash-preview',
    // Gemini 2.5 Models
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ],
  [EModelEndpoint.anthropic]: sharedAnthropicModels,
  [EModelEndpoint.openAI]: [
    ...responsesOnlyOpenAIModels,
    ...responsesReasoningOpenAIModels,
    ...sharedOpenAIModels,
  ],
  [EModelEndpoint.bedrock]: bedrockModels,
};

const openAIModels = defaultModels[EModelEndpoint.openAI];

/**
 * Preserve Azure's fallback default selection when the OpenAI catalog gains
 * Responses-preferred models. Configured Azure deployments supply their own
 * model list, including Astra when deployed.
 */
const nonResponsesOnlyOpenAIModels = openAIModels.filter(
  (model) =>
    !responsesOnlyOpenAIModels.includes(model) && !responsesReasoningOpenAIModels.includes(model),
);

export const initialModelsConfig: TModelsConfig = {
  initial: [],
  [EModelEndpoint.openAI]: openAIModels,
  [EModelEndpoint.agents]: openAIModels, // TODO: Add agent models (agentsModels)
  [EModelEndpoint.azureOpenAI]: nonResponsesOnlyOpenAIModels,
  [EModelEndpoint.google]: defaultModels[EModelEndpoint.google],
  [EModelEndpoint.anthropic]: defaultModels[EModelEndpoint.anthropic],
  [EModelEndpoint.bedrock]: defaultModels[EModelEndpoint.bedrock],
};

export const EndpointURLs = {
  [EModelEndpoint.agents]: `${apiBaseUrl()}/api/${EModelEndpoint.agents}/chat`,
} as const;

export const modularEndpoints = new Set<EModelEndpoint | string>([
  EModelEndpoint.anthropic,
  EModelEndpoint.google,
  EModelEndpoint.openAI,
  EModelEndpoint.azureOpenAI,
  EModelEndpoint.custom,
  EModelEndpoint.agents,
  EModelEndpoint.bedrock,
]);

export const supportsBalanceCheck = {
  [EModelEndpoint.custom]: true,
  [EModelEndpoint.openAI]: true,
  [EModelEndpoint.anthropic]: true,
  [EModelEndpoint.agents]: true,
  [EModelEndpoint.azureOpenAI]: true,
  [EModelEndpoint.bedrock]: true,
  [EModelEndpoint.google]: true,
};

export enum VisionModes {
  generative = 'generative',
  agents = 'agents',
}

export const imageGenTools = new Set([
  'dalle',
  'dall-e',
  'stable-diffusion',
  'flux',
  'gemini_image_gen',
]);

/**
 * Enum for collections using infinite queries
 */
export enum InfiniteCollections {
  /**
   * Collection for Prompt Groups
   */
  PROMPT_GROUPS = 'promptGroups',
  /**
   * Collection for Shared Links
   */
  SHARED_LINKS = 'sharedLinks',
}

/**
 * Enum for time intervals
 */
export enum Time {
  ONE_DAY = 86400000,
  TWELVE_HOURS = 43200000,
  ONE_HOUR = 3600000,
  THIRTY_MINUTES = 1800000,
  TEN_MINUTES = 600000,
  FIVE_MINUTES = 300000,
  THREE_MINUTES = 180000,
  TWO_MINUTES = 120000,
  ONE_MINUTE = 60000,
  THIRTY_SECONDS = 30000,
}

/**
 * Enum for cache keys.
 */
export enum CacheKeys {
  /**
   * Key for the config store namespace.
   */
  CONFIG_STORE = 'CONFIG_STORE',
  /**
   * Key for the tool cache namespace (plugins, MCP tools, tool definitions).
   */
  TOOL_CACHE = 'TOOL_CACHE',
  /**
   * Key for the roles cache.
   */
  ROLES = 'ROLES',
  /**
   * Key for cached group memberships used to resolve ACL user principals.
   */
  USER_PRINCIPALS = 'USER_PRINCIPALS',
  /**
   * Key for cached prompt group access ID sets (accessible, public, owned).
   */
  PROMPT_GROUPS_ACCESS = 'PROMPT_GROUPS_ACCESS',
  /**
   * Key for cached resolved content of an agent's linked native prompt-group instructions.
   */
  AGENT_LINKED_INSTRUCTIONS = 'AGENT_LINKED_INSTRUCTIONS',
  /**
   * Key for the author order of a marketplace walk: the agents a viewer's scope lists, in author
   * order, held for the length of one walk so later pages need not resolve every owner again.
   */
  AGENT_AUTHOR_ORDER = 'AGENT_AUTHOR_ORDER',
  /**
   * Key for per-conversation stateful code sandbox prewarm/warm state.
   */
  SANDBOX_PREWARM = 'SANDBOX_PREWARM',
  /**
   * Key for the title generation cache.
   */
  GEN_TITLE = 'GEN_TITLE',
  /**
   * Key for the attempt that owns each conversation's pending title.
   */
  TITLE_TASKS = 'TITLE_TASKS',
  /**
   * Key for the tools cache.
   */
  TOOLS = 'TOOLS',
  /**
   * Key for the model config cache.
   */
  MODELS_CONFIG = 'MODELS_CONFIG',
  /**
   * Key for the model queries cache.
   */
  MODEL_QUERIES = 'MODEL_QUERIES',
  /**
   * Key for the default startup config cache.
   */
  STARTUP_CONFIG = 'STARTUP_CONFIG',
  /**
   * Key for the default endpoint config cache.
   */
  ENDPOINT_CONFIG = 'ENDPOINT_CONFIG',
  /**
   * Key for accessing the model token config cache.
   */
  TOKEN_CONFIG = 'TOKEN_CONFIG',
  /**
   * Key for the per-model reasoning effort cache of OpenRouter endpoints.
   */
  REASONING_CAPABILITIES = 'REASONING_CAPABILITIES',
  /**
   * Key for pull request lookups and GitHub rate limit cooldowns shared across replicas.
   */
  PULL_REQUESTS = 'PULL_REQUESTS',
  /**
   * Key for the app config namespace.
   */
  APP_CONFIG = 'APP_CONFIG',
  /**
   * Key for accessing Abort Keys
   */
  ABORT_KEYS = 'ABORT_KEYS',
  /**
   * Key for the bans cache.
   */
  BANS = 'BANS',
  /** Encoded domains for Agent Actions. */
  ENCODED_DOMAINS = 'ENCODED_DOMAINS',
  /**
   * Key for the cached audio run Ids.
   */
  AUDIO_RUNS = 'AUDIO_RUNS',
  /**
   * Key for in-progress messages.
   */
  MESSAGES = 'MESSAGES',
  TTS_MESSAGES = 'TTS_MESSAGES',
  /**
   * Key for in-progress flow states.
   */
  FLOWS = 'FLOWS',
  /**
   * Key for pending chat requests (concurrency check)
   */
  PENDING_REQ = 'PENDING_REQ',
  /**
   * Key for s3 check intervals per user
   */
  S3_EXPIRY_INTERVAL = 'S3_EXPIRY_INTERVAL',
  /**
   * key for open id exchanged tokens
   */
  OPENID_EXCHANGED_TOKENS = 'OPENID_EXCHANGED_TOKENS',
  /**
   * Key for cached authenticated user documents.
   */
  AUTH_USER_DOC = 'AUTH_USER_DOC',
  /**
   * Key for OpenID session.
   */
  OPENID_SESSION = 'OPENID_SESSION',
  /**
   * Key for SAML session.
   */
  SAML_REQUEST = 'SAML_REQUEST',
  SAML_SESSION = 'SAML_SESSION',
  /**
   * Key for admin panel OAuth exchange codes (one-time-use, short TTL).
   */
  ADMIN_OAUTH_EXCHANGE = 'ADMIN_OAUTH_EXCHANGE',
  /**
   * Key for outside sign-ins that wait for the account's two-factor code.
   */
  EXTERNAL_SIGN_IN = 'EXTERNAL_SIGN_IN',
  /**
   * Key for pending WebAuthn (passkey) ceremony challenges (one-time-use, short TTL).
   */
  PASSKEY_CHALLENGE = 'PASSKEY_CHALLENGE',
  /**
   * Key for Discord bot-token metadata reads (application, channel, guild, member), short TTL.
   */
  DISCORD_METADATA = 'DISCORD_METADATA',
  /**
   * Key for the Slack channel gateway's latest check-in, read by the workspace status.
   */
  SLACK_GATEWAY_PULSE = 'SLACK_GATEWAY_PULSE',
}

export const AUTH_USER_DOC_BY_ID_PREFIX = 'auth-user-doc-byid';

/** Lifetime of a cached auth user document, and so the longest a stale one can be served. */
export const AUTH_USER_DOC_CACHE_TTL_MS = 5000;

/**
 * Longest a cached auth user document can live after its lookup began: the lookup may take one
 * cache TTL before the write, and the document lives at most one more.
 */
export const AUTH_USER_DOC_MAX_AGE_MS = AUTH_USER_DOC_CACHE_TTL_MS * 2;

/** Per-user marker an eviction leaves so a lookup that began before it cannot be cached or served. */
export const AUTH_USER_DOC_EVICTED_PREFIX = 'auth-user-doc-evicted';

/**
 * Lifetime of that marker. A document is only cached when its lookup took at most one cache TTL
 * and then lives one more, so any document read before an eviction expires within two TTLs of it.
 */
export const AUTH_USER_DOC_EVICTION_FENCE_TTL_MS = AUTH_USER_DOC_CACHE_TTL_MS * 3;

/**
 * Enum for violation types, used to identify, log, and cache violations.
 */
export enum ViolationTypes {
  /**
   * File Upload Violations (exceeding limit).
   */
  FILE_UPLOAD_LIMIT = 'file_upload_limit',
  /**
   * Illegal Model Request (not available).
   */
  ILLEGAL_MODEL_REQUEST = 'illegal_model_request',
  /**
   * Token Limit Violation.
   */
  TOKEN_BALANCE = 'token_balance',
  /**
   * An issued ban.
   */
  BAN = 'ban',
  /**
   * TTS Request Limit Violation.
   */
  TTS_LIMIT = 'tts_limit',
  /**
   * STT Request Limit Violation.
   */
  STT_LIMIT = 'stt_limit',
  /**
   * Reset Password Limit Violation.
   */
  RESET_PASSWORD_LIMIT = 'reset_password_limit',
  /**
   * Verify Email Limit Violation.
   */
  VERIFY_EMAIL_LIMIT = 'verify_email_limit',
  /**
   * Verify Conversation Access violation.
   */
  CONVO_ACCESS = 'convo_access',
  /**
   * Tool Call Limit Violation.
   */
  TOOL_CALL_LIMIT = 'tool_call_limit',
  /**
   * General violation (catch-all).
   */
  GENERAL = 'general',
  /**
   * Login attempt violations.
   */
  LOGINS = 'logins',
  /**
   * Concurrent request violations.
   */
  CONCURRENT = 'concurrent',
  /**
   * Non-browser access violations.
   */
  NON_BROWSER = 'non_browser',
  /**
   * Message limit violations.
   */
  MESSAGE_LIMIT = 'message_limit',
  /**
   * Registration violations.
   */
  REGISTRATIONS = 'registrations',
  /**
   * Shared link retrieval limit violations.
   */
  SHARE_LIMIT = 'share_limit',
}

/** What a remote A2A agent waits for. The id of its question card, which picks the card's words. */
export enum A2AQuestions {
  /** Its own question, in its own words. */
  REPLY = 'reply',
  /** It asks something, but does not say what. */
  DETAILS = 'a2a_details',
  /** It asks to run one of its tools. */
  APPROVAL = 'a2a_approval',
  /** It waits for a sign-in that happens elsewhere. */
  SIGN_IN = 'a2a_sign_in',
}

/**
 * Enum for error message types that are not "violations" as above, used to identify client-facing errors.
 */
export enum ErrorTypes {
  ASSISTANT_OUTPUT_UNSUPPORTED = 'assistant_output_unsupported',
  ASSISTANT_OUTPUT_WITHHELD = 'assistant_output_withheld',
  TOOL_OUTPUT_WITHHELD = 'tool_output_withheld',
  TOOL_OUTPUT_UNSUPPORTED = 'tool_output_unsupported',
  ASSISTANT_OUTPUT_BLOCKED = 'assistant_output_blocked',
  /**
   * Submitted content blocked by a content filter.
   */
  CONTENT_FILTER_BLOCK = 'content_filter_block',
  /** A plugin read the message and refused it. */
  PLUGIN_REFUSED = 'plugin_refused',
  /** A plugin could not check the message. */
  PLUGIN_CHECK_FAILED = 'plugin_check_failed',
  /**
   * No User-provided Key.
   */
  NO_USER_KEY = 'no_user_key',
  /**
   * Expired User-provided Key.
   */
  EXPIRED_USER_KEY = 'expired_user_key',
  /**
   * Invalid User-provided Key.
   */
  INVALID_USER_KEY = 'invalid_user_key',
  /**
   * No Base URL Provided.
   */
  NO_BASE_URL = 'no_base_url',
  /**
   * Base URL targets a restricted or invalid address (SSRF protection).
   */
  INVALID_BASE_URL = 'invalid_base_url',
  /**
   * The endpoint's address was saved in the admin panel and the server does not connect to it.
   */
  ENDPOINT_ADDRESS_BLOCKED = 'endpoint_address_blocked',
  /**
   * The code environment was saved in the admin panel and the server does not send code to it.
   */
  CODE_ENVIRONMENT_REFUSED = 'code_environment_refused',
  /**
   * The code environment did not take a file that the code of this turn needs.
   */
  CODE_FILES_REFUSED = 'code_files_refused',
  /**
   * The same, when the only reason was the code environment's rate limit.
   */
  CODE_FILES_RATE_LIMITED = 'code_files_rate_limited',
  /**
   * A failure LibreChat raised itself, so no model provider is named for it. The payload carries
   * the failure's `code` and `message` where they may be shown.
   */
  HOST_ERROR = 'host_error',
  /**
   * The reply could not be saved while waiting for the user's answer.
   */
  PAUSE_SAVE_FAILED = 'pause_save_failed',
  /**
   * The server that was writing the answer is gone.
   */
  RUN_PROCESS_LOST = 'run_process_lost',
  /**
   * Moderation error
   */
  MODERATION = 'moderation',
  /**
   * Prompt exceeds max length
   */
  INPUT_LENGTH = 'INPUT_LENGTH',
  /**
   * Invalid request error, API rejected request
   */
  INVALID_REQUEST = 'invalid_request_error',
  /**
   * Invalid action request error, likely not on list of allowed domains
   */
  INVALID_ACTION = 'invalid_action_error',
  /**
   * Invalid request error, API rejected request
   */
  NO_SYSTEM_MESSAGES = 'no_system_messages',
  /**
   * Google provider returned an error
   */
  GOOGLE_ERROR = 'google_error',
  /**
   * Google provider does not allow custom tools with built-in tools
   */
  GOOGLE_TOOL_CONFLICT = 'google_tool_conflict',
  /**
   * Google provider could not process a linked video (most often longer than the model accepts)
   */
  GOOGLE_VIDEO_UNPROCESSABLE = 'google_video_unprocessable',
  /**
   * Required CodeAPI resources could not be restored before model invocation.
   */
  RESOURCE_RECOVERY_REQUIRED = 'resource_recovery_required',
  /**
   * Agent selected a stateful Code API workspace scope disabled by the deployment.
   */
  STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED = 'stateful_code_environment_not_allowed',
  /**
   * A conversation's selected attached workspace cannot be used as requested.
   */
  CODE_WORKSPACE_UNAVAILABLE = 'code_workspace_unavailable',
  /**
   * An attached spreadsheet was uploaded for Code Interpreter without extracted text, and Run Code is disabled.
   */
  CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE = 'code_interpreter_spreadsheet_unavailable',
  /**
   * Invalid Agent Provider (excluded by Admin)
   */
  INVALID_AGENT_PROVIDER = 'invalid_agent_provider',
  /**
   * The requester lacks permission on the selected agent
   */
  AGENT_ACCESS = 'agent_access',
  /**
   * The selected agent no longer exists
   */
  AGENT_NOT_FOUND = 'agent_not_found',
  /**
   * Missing model selection
   */
  MISSING_MODEL = 'missing_model',
  /**
   * Models configuration not loaded
   */
  MODELS_NOT_LOADED = 'models_not_loaded',
  /**
   * Endpoint models not loaded
   */
  ENDPOINT_MODELS_NOT_LOADED = 'endpoint_models_not_loaded',
  /**
   * Generic Authentication failure
   */
  AUTH_FAILED = 'auth_failed',
  /**
   * Authentication rejected by a rate limiter
   */
  AUTH_RATE_LIMITED = 'auth_rate_limited',
  /**
   * Authentication rejected because the account or IP is banned
   */
  AUTH_BANNED = 'auth_banned',
  /**
   * Authentication request was not sent from this application's origin
   */
  AUTH_CROSS_ORIGIN = 'auth_cross_origin',
  /**
   * Model refused to respond (content policy violation)
   */
  REFUSAL = 'refusal',
  /**
   * Model reached its output token limit before writing any answer text (e.g. spent it on reasoning)
   */
  OUTPUT_BUDGET_EXHAUSTED = 'output_budget_exhausted',
  /**
   * Model reached its output token limit before finishing a tool call's arguments
   */
  TOOL_CALL_TRUNCATED = 'tool_call_truncated',
  /** What the agent runs on is not configured here, or is configured no more. */
  SDK_RUNTIME_UNAVAILABLE = 'sdk_runtime_unavailable',
  /** The user's role may not use what the agent runs on. */
  SDK_RUNTIME_FORBIDDEN = 'sdk_runtime_forbidden',
  /** The agent has tools, and the remote agent it runs on cannot be given any. */
  SDK_RUNTIME_TOOLS_UNSUPPORTED = 'sdk_runtime_tools_unsupported',
  /** The agent has subagents or handoffs, which what it runs on cannot take part in. */
  SDK_RUNTIME_COMPOSITION_UNSUPPORTED = 'sdk_runtime_composition_unsupported',
  /** What the agent runs on cannot be used as it is set up. */
  SDK_RUNTIME_INVALID = 'sdk_runtime_invalid',
  /** The remote A2A agent could not be reached, or stopped answering. */
  A2A_UNAVAILABLE = 'a2a_unavailable',
  /** The remote A2A agent reported that its task failed. */
  A2A_TASK_FAILED = 'a2a_task_failed',
  /** The remote A2A agent refused the task, or canceled it itself. */
  A2A_REJECTED = 'a2a_rejected',
  /** The message, or the remote agent's answer, is over the configured size. */
  A2A_TOO_LARGE = 'a2a_too_large',
  /** The remote A2A agent takes no files, or none of this type. */
  A2A_FILES_UNSUPPORTED = 'a2a_files_unsupported',
  /** The remote A2A agent asked something that this run cannot put to the user. */
  A2A_QUESTION_UNSUPPORTED = 'a2a_question_unsupported',
  /** The request carries earlier turns that the remote A2A agent would never see. */
  A2A_HISTORY_UNSUPPORTED = 'a2a_history_unsupported',
  /** Not a failure: the remote agent's final answer contradicts what it had streamed. */
  A2A_ANSWER_REVISED = 'a2a_answer_revised',
  /**
   * Model stopped without writing any answer text because it could not form a valid tool call
   * (Gemini's `MALFORMED_FUNCTION_CALL` and related finish reasons)
   */
  MODEL_TOOL_CALL_FAILED = 'model_tool_call_failed',
  /**
   * Model stopped for an unusual reason without writing any answer text
   */
  MODEL_NO_ANSWER = 'model_no_answer',
  /**
   * SSE stream 404 — job completed, expired, or was deleted before the subscriber connected
   */
  STREAM_EXPIRED = 'stream_expired',
  /**
   * An event subscription's run was not started or not continued: the subscription was off or
   * changed, lost what it needs, or the run had already ended
   */
  SUBSCRIPTION_RUN_REFUSED = 'subscription_run_refused',
  /**
   * Provider does not serve the requested model
   */
  MODEL_NOT_FOUND = 'model_not_found',
  /**
   * Provider throttled or refused the request for exceeding a rate/spend allowance
   */
  MODEL_RATE_LIMIT = 'model_rate_limit',
  /**
   * Provider accepted the request, then closed the connection before the response finished
   */
  MODEL_STREAM_CLOSED = 'model_stream_closed',
  /**
   * Provider accepted the request, then sent nothing for longer than the model response timeout
   */
  MODEL_STREAM_STALLED = 'model_stream_stalled',
  /**
   * Provider refuses tools on Chat Completions while the model reasons
   */
  REASONING_TOOLS_REFUSED = 'reasoning_tools_refused',
  /**
   * An agent got none of its MCP tools, and the sign-in of the servers in `servers` was refused
   */
  MCP_SIGN_IN_REFUSED = 'mcp_sign_in_refused',
  /**
   * An agent model provider failed and the run could not recover.
   */
  UPSTREAM_MODEL_ERROR = 'upstream_model_error',
  /**
   * Context pruning removed every message; nothing fits the configured context window
   */
  EMPTY_MESSAGES = 'empty_messages',
  /**
   * Formatted provider payload exceeded the context budget before invocation
   */
  FINAL_CONTEXT_OVERFLOW = 'final_context_overflow',
  /**
   * A manual compaction the graph could not attempt; `reason` says why
   */
  COMPACTION_SKIPPED = 'compaction_skipped',
  SESSION_RUN_BUDGET_EXHAUSTED = 'session_run_budget_exhausted',
  SESSION_RUN_BUDGET_UNAVAILABLE = 'session_run_budget_unavailable',
  /**
   * A manual compaction whose summarizer produced nothing; history is untouched
   */
  COMPACTION_FAILED = 'compaction_failed',
  /**
   * The newest message's PDFs hold more pages than one request may carry; `pages` and `limit`
   */
  DOCUMENT_PAGE_LIMIT = 'document_page_limit',
}

/**
 * Enum for authentication keys.
 */
export enum AuthKeys {
  /**
   * Key for the Service Account to use Vertex AI.
   */
  GOOGLE_SERVICE_KEY = 'GOOGLE_SERVICE_KEY',
  /**
   * API key to use Google Generative AI.
   *
   * Note: this is not for Environment Variables, but to access encrypted object values.
   */
  GOOGLE_API_KEY = 'GOOGLE_API_KEY',
  /**
   * API key to use Anthropic.
   *
   * Note: this is not for Environment Variables, but to access encrypted object values.
   */
  ANTHROPIC_API_KEY = 'ANTHROPIC_API_KEY',
}

/**
 * Tab values for Settings Dialog
 */
export enum SettingsTabValues {
  /**
   * Tab for General Settings
   */
  GENERAL = 'general',
  /**
   * Tab for Chat Settings
   */
  CHAT = 'chat',
  /**
   * Tab for Speech Settings
   */
  SPEECH = 'speech',
  /**
   * Tab for Langfuse Settings
   */
  LANGFUSE = 'langfuse',
  /**
   * Tab for provider accounts, installs and webhooks
   */
  INTEGRATIONS = 'integrations',
  /**
   * Tab for Beta Features
   */
  BETA = 'beta',
  /**
   * Tab for Data Controls
   */
  DATA = 'data',
  /**
   * Tab for Balance Settings
   */
  BALANCE = 'balance',
  /**
   * Tab for Account Settings
   */
  ACCOUNT = 'account',
  /**
   * Chat input commands
   */
  COMMANDS = 'commands',
  /**
   * Tab for Personalization Settings
   */
  PERSONALIZATION = 'personalization',
  /**
   * Tab for saved Memories
   */
  MEMORIES = 'memories',
  /**
   * Tab for About / Build Info
   */
  ABOUT = 'about',
}

export enum STTProviders {
  /**
   * Provider for OpenAI STT
   */
  OPENAI = 'openai',
  /**
   * Provider for Microsoft Azure STT
   */
  AZURE_OPENAI = 'azureOpenAI',
}

export enum STTErrorCode {
  EMPTY_TRANSCRIPT = 'EMPTY_EXTRACTED_TEXT',
  AUDIO_REJECTED = 'STT_AUDIO_REJECTED',
  AUDIO_TOO_LARGE = 'STT_AUDIO_TOO_LARGE',
  UNSUPPORTED_AUDIO = 'STT_UNSUPPORTED_AUDIO',
  RATE_LIMITED = 'STT_RATE_LIMITED',
}

export enum TTSProviders {
  /**
   * Provider for OpenAI TTS
   */
  OPENAI = 'openai',
  /**
   * Provider for Microsoft Azure OpenAI TTS
   */
  AZURE_OPENAI = 'azureOpenAI',
  /**
   * Provider for ElevenLabs TTS
   */
  ELEVENLABS = 'elevenlabs',
  /**
   * Provider for LocalAI TTS
   */
  LOCALAI = 'localai',
}

/** Enum for app-wide constants */
export enum Constants {
  /**
   * Key for the app's version. The placeholder `__LIBRECHAT_VERSION__` is
   * swapped in by `@rollup/plugin-replace` during `npm run build:data-provider`
   * using the value of the root `package.json`'s `version` field. Consumers
   * always import this via the built dist bundle (see `main` field in
   * `packages/data-provider/package.json`), so production and UI code get the
   * substituted value. Only tests that import the TypeScript source directly
   * would observe the raw placeholder.
   */
  VERSION = '__LIBRECHAT_VERSION__',
  /** Key for the Custom Config's version (librechat.yaml). */
  CONFIG_VERSION = '1.3.21',
  /** Standard value for the first message's `parentMessageId` value, to indicate no parent exists. */
  NO_PARENT = '00000000-0000-0000-0000-000000000000',
  /** Standard value to use whatever the submission prelim. `responseMessageId` is */
  USE_PRELIM_RESPONSE_MESSAGE_ID = 'USE_PRELIM_RESPONSE_MESSAGE_ID',
  /** Standard value for the initial conversationId before a request is sent */
  NEW_CONVO = 'new',
  /** Standard value for the temporary conversationId after a request is sent and before the server responds */
  PENDING_CONVO = 'PENDING',
  /** Standard value for the conversationId used for search queries */
  SEARCH = 'search',
  /** Fixed length for encoded action domains. */
  ENCODED_DOMAIN_LENGTH = 10,
  /** Identifier for using current_model in multi-model requests. */
  CURRENT_MODEL = 'current_model',
  /** Protocol bound for UUIDs, nanoids, and derived user identities. */
  MAX_MESSAGE_ID_LENGTH = 256,
  /** A preliminary response reserves one trailing underscore. */
  MAX_RESPONSE_MESSAGE_ID_LENGTH = MAX_MESSAGE_ID_LENGTH + 1,
  /** Common divider for text values */
  COMMON_DIVIDER = '__',
  /** Max length for commands */
  COMMANDS_MAX_LENGTH = 56,
  /** Default Stream Rate (ms) */
  DEFAULT_STREAM_RATE = 1,
  /** Saved Tag */
  SAVED_TAG = 'Saved',
  /** Maximum number of Agent conversation starters. */
  MAX_CONVO_STARTERS = 4,
  /** Delimiter for MCP tools */
  mcp_delimiter = '_mcp_',
  /** Prefix for MCP plugins */
  mcp_prefix = 'mcp_',
  /** Unique value to indicate all MCP servers. For backend use only. */
  mcp_all = 'sys__all__sys',
  /** Unique value to indicate clearing MCP servers from UI state. For frontend use only. */
  mcp_clear = 'sys__clear__sys',
  /** Key suffix for non-spec user default tool storage */
  spec_defaults_key = '__defaults__',
  /**
   * Unique value to indicate the MCP tool was added to an agent.
   * This helps inform the UI if the mcp server was previously added.
   * */
  mcp_server = 'sys__server__sys',
  /**
   * Handoff Tool Name Prefix
   */
  LC_TRANSFER_TO_ = 'lc_transfer_to_',
  /** Placeholder Agent ID for Ephemeral Agents */
  EPHEMERAL_AGENT_ID = 'ephemeral',
  MODEL_SPEC_AGENT_PREFIX = 'model_spec__',
  /** Programmatic Tool Calling tool name */
  PROGRAMMATIC_TOOL_CALLING = 'run_tools_with_code',
  /** Bash Programmatic Tool Calling tool name */
  BASH_PROGRAMMATIC_TOOL_CALLING = 'run_tools_with_bash',
  /** Subagent spawn tool name (must match `@librechat/agents` `Constants.SUBAGENT`). */
  SUBAGENT = 'subagent',
  /** Poll tool for retrieving the status/result of a backgrounded tool call. */
  CHECK_BACKGROUND_TASK = 'check_background_task',
  /**
   * `finish_reason` stamped on an assistant message whose turn ended because the
   * agent exhausted its per-turn graph step budget (`recursionLimit`) rather than
   * because the model chose to stop. Distinct from a user abort: nothing failed and
   * nothing was cancelled, the turn simply ran out of room. The UI keys its
   * "tool call limit reached" notice off this value. The hover Continue control
   * is withheld for this reason because the notice already offers the way forward.
   */
  TOOL_CALL_LIMIT_FINISH_REASON = 'tool_call_limit',
  /** The reply ended because a person stopped the run, in web chat or through the API. */
  CANCELLED_FINISH_REASON = 'cancelled',
  CONTENT_FILTER_FINISH_REASON = 'content_filter',
  ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON = 'assistant_output_blocked',
  ASSISTANT_OUTPUT_FAILED_FINISH_REASON = 'assistant_output_failed',
}

/**
 * This package's own version, swapped in from `packages/data-provider/package.json` at build
 * time like `Constants.VERSION`, so a server can report which schema package it validates with.
 */
export const DATA_PROVIDER_VERSION: string = '__DATA_PROVIDER_VERSION__';

/**
 * Normalizes a server name into the character set tool keys are built from.
 * Tool keys embed this output, so any candidate list matched against a key must
 * be normalized the same way.
 */
export function normalizeServerName(serverName: string): string {
  if (/^[a-zA-Z0-9_.-]+$/.test(serverName)) {
    return serverName;
  }

  const normalized = serverName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '_') {
    start++;
  }
  while (end > start && normalized[end - 1] === '_') {
    end--;
  }
  if (start < end) {
    return normalized.slice(start, end);
  }

  /** All characters were stripped; hash the original so the name stays unique. */
  let hash = 0;
  for (let i = 0; i < serverName.length; i++) {
    hash = (hash << 5) - hash + serverName.charCodeAt(i);
    hash |= 0;
  }
  return `server_${Math.abs(hash)}`;
}

/**
 * Splits a combined MCP tool key (`${rawToolName}${mcp_delimiter}${serverName}`)
 * back into its two parts.
 *
 * Both halves can legitimately contain the delimiter, so position alone cannot
 * identify the boundary. Raw tool names come from the upstream server and are
 * untrusted (`get_mcp_server_version`, or a gateway-prefixed
 * `gitlab-get_mcp_server_version`), and `normalizeServerName` preserves
 * underscores, so a configured server may be named `Google_mcp_Workspace`.
 *
 * When `knownServerNames` is supplied the boundary is resolved against it: the
 * longest configured name the key actually ends with wins. Otherwise this falls
 * back to the last delimiter, which is correct whenever only the tool half
 * contains one and matches `.split()` when neither does.
 *
 * One case stays undecidable from the key alone: if both `bar` and `foo_mcp_bar`
 * are configured, `tool_mcp_foo_mcp_bar` is a valid key for either. Longest match
 * is the deterministic tiebreak; resolving it properly needs the tool/server
 * mapping carried alongside the key rather than re-derived from the string.
 */
/**
 * Maps each configured server name's normalized form back to the raw config
 * name. Model-facing tool keys embed `normalizeServerName(server)`, while the
 * registry, config maps, tool cache, and plugin-auth rows are keyed by the raw
 * name — any consumer that parses a server out of a tool key must resolve it
 * through this map before those lookups. Identity entries are included so
 * `aliases.get(name) ?? name` works uniformly.
 *
 * When two configured names normalize to the same value their tool keys are
 * inherently ambiguous; the FIRST configured name wins deterministically here,
 * and `resolveMCPServerContext` warns about the collision so the operator can
 * rename one server.
 */
export function buildServerNameAliases(rawServerNames: readonly string[]): Map<string, string> {
  const aliases = new Map<string, string>();
  /** Identity entries claim their slot FIRST regardless of configuration
   *  order: a server literally named `foo` must never have its keys rerouted
   *  to a `foo!` whose normalized form collides with it. */
  for (const raw of rawServerNames) {
    if (raw && normalizeServerName(raw) === raw) {
      aliases.set(raw, raw);
    }
  }
  for (const raw of rawServerNames) {
    if (!raw) {
      continue;
    }
    const normalized = normalizeServerName(raw);
    if (!aliases.has(normalized)) {
      aliases.set(normalized, raw);
    }
  }
  return aliases;
}

/**
 * Rewrites a tool key's server segment into the normalized form model-facing
 * keys carry, resolving the boundary against the configured raw names (longest
 * suffix wins, mirroring {@link splitMCPToolKey}). Returns the key unchanged
 * when no configured raw name matches — already-normalized keys, placeholder
 * tokens, and keys for servers that are no longer configured all pass through.
 * Idempotent: a normalized segment never matches a raw candidate that needs
 * rewriting.
 */
export function normalizeMCPToolKey(toolKey: string, rawServerNames: readonly string[]): string {
  let matched: string | undefined;
  for (let i = 0; i < rawServerNames.length; i++) {
    const raw = rawServerNames[i];
    if (!raw || raw.length <= (matched?.length ?? 0)) {
      continue;
    }
    if (toolKey.endsWith(`${Constants.mcp_delimiter}${raw}`)) {
      matched = raw;
    }
  }
  if (matched == null) {
    return toolKey;
  }
  const normalized = normalizeServerName(matched);
  if (normalized === matched) {
    return toolKey;
  }
  return `${toolKey.slice(0, toolKey.length - matched.length)}${normalized}`;
}

/**
 * Strips a redundant leading server-name prefix from a raw upstream tool name
 * before it is embedded into a model-facing key, so the key doesn't carry the
 * server twice (`acme_trace_..._mcp_acme`) and push long tool names
 * past provider function-name limits (64 chars). The match is case-insensitive
 * because display-cased server names ("Acme") conventionally prefix their
 * tools in lowercase. Ingestion that strips must record the original name
 * (`serverToolName` on the cached definition) — tool calls send THAT name back
 * to the server, never the stripped one. Catalog producers must not call this
 * directly: only {@link stripServerNamePrefixes} sees the whole sibling set and
 * can keep colliding results apart.
 */
export function stripServerNamePrefix(toolName: string, normalizedServerName: string): string {
  const prefixLength = normalizedServerName.length + 1;
  if (toolName.length <= prefixLength) {
    return toolName;
  }
  const prefix = toolName.slice(0, prefixLength).toLowerCase();
  if (prefix !== `${normalizedServerName.toLowerCase()}_`) {
    return toolName;
  }
  const stripped = toolName.slice(prefixLength);
  if (isReservedMCPToolName(stripped)) {
    return toolName;
  }
  /** `isActionTool` classifies keys by the RELATIVE position of `_action_`
   *  and `_mcp_`; stripping moves the first `_mcp_` earlier, so a server
   *  whose normalized name contains `_action_` could see a real MCP tool
   *  reclassified as an OpenAPI action (bypassing MCP authorization). Never
   *  produce a key whose classification differs from the raw key's. */
  const keySuffix = `${Constants.mcp_delimiter}${normalizedServerName}`;
  if (isActionTool(`${stripped}${keySuffix}`) !== isActionTool(`${toolName}${keySuffix}`)) {
    return toolName;
  }
  return stripped;
}

/**
 * Synthetic markers consumed by prefix (`isMCPAllPlaceholder`, the server-pin
 * skip, the client's OAuth stream classification), so each reserves BOTH its
 * exact name and its `${marker}${mcp_delimiter}` namespace: a stripped
 * remainder inside any of them would turn a real upstream tool into the
 * server-wide wildcard, the UI pin placeholder, or a synthetic OAuth call.
 */
const RESERVED_MCP_TOOL_MARKERS: readonly string[] = [
  `${Constants.mcp_all}`,
  `${Constants.mcp_server}`,
  'oauth',
];

function isReservedMCPToolName(toolName: string): boolean {
  /** `mcp_` opens the server-scoped pluginKey namespace (`mcp_${serverName}`),
   *  and `lc_transfer_to_` opens the agent-handoff namespace (the client
   *  renders such calls as handoffs; the background and intent passes exclude
   *  them) — pre-strip tool keys could never enter either, since they always
   *  began with the server name itself. */
  if (
    toolName.startsWith(`${Constants.mcp_prefix}`) ||
    toolName.startsWith(`${Constants.LC_TRANSFER_TO_}`)
  ) {
    return true;
  }
  return RESERVED_MCP_TOOL_MARKERS.some(
    (marker) => toolName === marker || toolName.startsWith(`${marker}${Constants.mcp_delimiter}`),
  );
}

/**
 * Maps every raw tool name in a server's catalog to its model-facing name,
 * stripping redundant server-name prefixes collision-free: when two names
 * yield the same result — a bare `foo` next to `<server>_foo`, or the
 * case-variant pair `<server>_Foo` / `<Server>_Foo` under the case-insensitive
 * prefix match — every collider keeps its raw name, so two distinct upstream
 * tools can never collapse onto one key. Unprefixed names count against the
 * result set through their identity mapping, which is what makes the bare-name
 * case fall out of the same counter.
 */
export function stripServerNamePrefixes(
  toolNames: readonly string[],
  normalizedServerName: string,
): Map<string, string> {
  const rawNames = new Set(toolNames);
  const finalNames = new Map<string, string>(
    toolNames.map((name) => {
      const stripped = stripServerNamePrefix(name, normalizedServerName);
      /** Every sibling's RAW name is reserved even when that sibling itself
       *  strips away: keys persisted BEFORE stripping embed raw names, so a
       *  stripped result landing on another sibling's raw name would route
       *  that sibling's legacy references to the wrong upstream tool. */
      return [name, stripped !== name && rawNames.has(stripped) ? name : stripped];
    }),
  );
  /** Reverting a collider to its raw name can itself collide with ANOTHER
   *  sibling's stripped result (`foo` / `acme_foo` / `acme_acme_foo`), so the
   *  guard iterates to a fixpoint. Each pass converts at least one stripped
   *  result back to its unique raw name, so it terminates within the catalog
   *  size. */
  let changed = true;
  while (changed) {
    changed = false;
    const counts = new Map<string, number>();
    finalNames.forEach((result) => {
      counts.set(result, (counts.get(result) ?? 0) + 1);
    });
    finalNames.forEach((result, raw) => {
      if (result !== raw && (counts.get(result) ?? 0) > 1) {
        finalNames.set(raw, raw);
        changed = true;
      }
    });
  }
  return finalNames;
}

export function splitMCPToolKey(
  toolKey: string,
  knownServerNames?: readonly string[],
): [string, string | undefined] {
  if (knownServerNames?.length) {
    let matched: string | undefined;
    for (let i = 0; i < knownServerNames.length; i++) {
      const serverName = knownServerNames[i];
      if (!serverName || serverName.length <= (matched?.length ?? 0)) {
        continue;
      }
      if (toolKey.endsWith(`${Constants.mcp_delimiter}${serverName}`)) {
        matched = serverName;
      }
    }
    if (matched != null) {
      return [
        toolKey.slice(0, toolKey.length - matched.length - Constants.mcp_delimiter.length),
        matched,
      ];
    }
  }

  const idx = toolKey.lastIndexOf(Constants.mcp_delimiter);
  if (idx === -1) {
    return [toolKey, undefined];
  }
  return [toolKey.slice(0, idx), toolKey.slice(idx + Constants.mcp_delimiter.length)];
}

/**
 * Splits a tool-call name for display, where the key may be a synthetic MCP OAuth
 * call (`oauth${mcp_delimiter}${serverName}`) rather than a real tool key.
 *
 * A configured server name is authoritative when one matches, because a real tool key
 * always ends in its server. Only when none matches does the `oauth` prefix decide,
 * which keeps a genuine upstream tool named `oauth${mcp_delimiter}...` from being read
 * as a synthetic call while still resolving OAuth prompts for unconfigured servers.
 */
export function splitToolCallName(
  toolCallName: string,
  knownServerNames?: readonly string[],
): [string, string | undefined] {
  if (knownServerNames?.length) {
    const [toolName, serverName] = splitMCPToolKey(toolCallName, knownServerNames);
    if (serverName != null && knownServerNames.includes(serverName)) {
      return [toolName, serverName];
    }
  }

  const oauthPrefix = `oauth${Constants.mcp_delimiter}`;
  if (toolCallName.startsWith(oauthPrefix)) {
    return ['oauth', toolCallName.slice(oauthPrefix.length)];
  }
  return splitMCPToolKey(toolCallName, knownServerNames);
}

/** Upper bound on WebAuthn credentials a single user may register. */
export const MAX_PASSKEYS_PER_USER = 20;

/** Maximum subagent hops allowed below any root agent at runtime. A saved tree is checked
 * against it before a run starts; a self-spawned copy is one more hop, counted while the run
 * goes, so an agent that many hops down is not offered the subagent tool. */
export const MAX_SUBAGENT_DEPTH = 5;

/** Maximum unique explicit subagent targets that may be loaded at runtime. */
export const MAX_SUBAGENT_GRAPH_NODES = 50;

/** Maximum expanded SubagentConfig entries embedded into one run request. */
export const MAX_SUBAGENT_RUN_CONFIGS = 100;

export enum LocalStorageKeys {
  /** Key for the admin defined App Title */
  APP_TITLE = 'appTitle',
  /** Key for the last conversation setup. */
  LAST_CONVO_SETUP = 'lastConversationSetup',
  /** Key for the last selected model. */
  LAST_MODEL = 'lastSelectedModel',
  /** Key for the last selected tools. */
  LAST_TOOLS = 'lastSelectedTools',
  /** Key for the last selected spec by name*/
  LAST_SPEC = 'lastSelectedSpec',
  /** Key for temporary files to delete */
  FILES_TO_DELETE = 'filesToDelete',
  /** Prefix key for the last selected agent ID by index */
  AGENT_ID_PREFIX = 'agent_id__',
  /** Key for the last selected fork setting */
  FORK_SETTING = 'forkSetting',
  /** Key for remembering the last selected option, instead of manually selecting */
  REMEMBER_FORK_OPTION = 'rememberDefaultFork',
  /** Key for remembering the split at target fork option modifier */
  FORK_SPLIT_AT_TARGET = 'splitAtTarget',
  /** Key for saving text drafts */
  TEXT_DRAFT = 'textDraft_',
  /** Key for saving file drafts */
  FILES_DRAFT = 'filesDraft_',
  /** Key for last Selected Prompt Category */
  LAST_PROMPT_CATEGORY = 'lastPromptCategory',
  /** Key for rendering User Messages as Markdown */
  ENABLE_USER_MSG_MARKDOWN = 'enableUserMsgMarkdown',
  /** Key for auto-expanding tool call details */
  AUTO_EXPAND_TOOLS = 'autoExpandTools',
  /** Last selected MCP values per conversation ID */
  LAST_MCP_ = 'LAST_MCP_',
  /** Last checked toggle for Code Interpreter API per conversation ID */
  LAST_CODE_TOGGLE_ = 'LAST_CODE_TOGGLE_',
  /** Last checked toggle for Web Search per conversation ID */
  LAST_WEB_SEARCH_TOGGLE_ = 'LAST_WEB_SEARCH_TOGGLE_',
  /** Last checked toggle for File Search per conversation ID */
  LAST_FILE_SEARCH_TOGGLE_ = 'LAST_FILE_SEARCH_TOGGLE_',
  /** Last checked toggle for Artifacts per conversation ID */
  LAST_ARTIFACTS_TOGGLE_ = 'LAST_ARTIFACTS_TOGGLE_',
  /** Last checked toggle for Skills per conversation ID */
  LAST_SKILLS_TOGGLE_ = 'LAST_SKILLS_TOGGLE_',
  /** Last checked toggle for Memory per conversation ID */
  LAST_MEMORY_TOGGLE_ = 'LAST_MEMORY_TOGGLE_',
  /** Key for the last selected agent provider */
  LAST_AGENT_PROVIDER = 'lastAgentProvider',
  /** Key for the last selected agent model */
  LAST_AGENT_MODEL = 'lastAgentModel',
  /** Pin state for MCP tools per conversation ID */
  PIN_MCP_ = 'PIN_MCP_',
  /** Pin state for Web Search per conversation ID */
  PIN_WEB_SEARCH_ = 'PIN_WEB_SEARCH_',
  /** Pin state for Code Interpreter per conversation ID */
  PIN_CODE_INTERPRETER_ = 'PIN_CODE_INTERPRETER_',
  /** Key for the last selected code approval mode */
  LAST_CODE_APPROVAL_MODE = 'lastCodeApprovalMode',
}

export enum ForkOptions {
  /** Key for direct path option */
  DIRECT_PATH = 'directPath',
  /** Key for including branches */
  INCLUDE_BRANCHES = 'includeBranches',
  /** Key for target level fork (default) */
  TARGET_LEVEL = 'targetLevel',
  /** Default option */
  DEFAULT = 'default',
}

/**
 * Enum for Cohere related constants
 */
export enum CohereConstants {
  /**
   * Cohere API Endpoint, for special handling
   */
  API_URL = 'https://api.cohere.ai/v1',
  /**
   * Role for "USER" messages
   */
  ROLE_USER = 'USER',
  /**
   * Role for "SYSTEM" messages
   */
  ROLE_SYSTEM = 'SYSTEM',
  /**
   * Role for "CHATBOT" messages
   */
  ROLE_CHATBOT = 'CHATBOT',
  /**
   * Title message as required by Cohere
   */
  TITLE_MESSAGE = 'TITLE:',
}

export enum SystemCategories {
  ALL = 'sys__all__sys',
  MY_PROMPTS = 'sys__my__prompts__sys',
  NO_CATEGORY = 'sys__no__category__sys',
  SHARED_PROMPTS = 'sys__shared__prompts__sys',
}

export const providerEndpointMap = {
  [EModelEndpoint.openAI]: EModelEndpoint.openAI,
  [EModelEndpoint.bedrock]: EModelEndpoint.bedrock,
  [EModelEndpoint.anthropic]: EModelEndpoint.anthropic,
  [EModelEndpoint.azureOpenAI]: EModelEndpoint.azureOpenAI,
};

export const specialVariables = {
  current_date: true,
  current_user: true,
  iso_datetime: true,
  current_datetime: true,
};

export type TSpecialVarLabel = `com_ui_special_var_${keyof typeof specialVariables}`;

/**
 * Looks up the trimmed display label for a model id, returning `undefined`
 * when unset, inherited from Object.prototype, non-string, or blank.
 */
export function getModelLabel(
  modelLabels: Record<string, string> | null | undefined,
  modelId: string | null | undefined,
): string | undefined {
  if (!modelLabels || !modelId || !Object.prototype.hasOwnProperty.call(modelLabels, modelId)) {
    return undefined;
  }

  const label = modelLabels[modelId];
  if (typeof label !== 'string') {
    return undefined;
  }

  return label.trim() || undefined;
}

/**
 * Retrieves a specific field from the endpoints configuration for a given endpoint key.
 * Does not infer or default any endpoint type when absent.
 */
export function getEndpointField<
  K extends TConfig[keyof TConfig] extends never ? never : keyof TConfig,
>(
  endpointsConfig: TEndpointsConfig | undefined | null,
  endpoint: EModelEndpoint | string | null | undefined,
  property: K,
): TConfig[K] | undefined {
  if (!endpointsConfig || endpoint === null || endpoint === undefined) {
    return undefined;
  }
  const config = endpointsConfig[endpoint];
  if (!config) {
    return undefined;
  }
  return config[property];
}

/**
 * Resolves the effective endpoint type:
 * - Non-agents endpoint: config.type || endpoint
 * - Agents + provider: config[provider].type || provider
 * - Agents, no provider: EModelEndpoint.agents
 *
 * Returns `undefined` when endpoint is null/undefined.
 */
export function resolveEndpointType(
  endpointsConfig: TEndpointsConfig | undefined | null,
  endpoint: string | null | undefined,
  agentProvider?: string | null,
): EModelEndpoint | string | undefined {
  if (!endpoint) {
    return undefined;
  }

  if (!isAgentsEndpoint(endpoint)) {
    return getEndpointField(endpointsConfig, endpoint, 'type') || endpoint;
  }

  if (agentProvider) {
    const providerType = getEndpointField(endpointsConfig, agentProvider, 'type');
    if (providerType) {
      return providerType;
    }
    return agentProvider;
  }

  return EModelEndpoint.agents;
}

/** Resolves the `defaultParamsEndpoint` for a given endpoint from its custom params config */
export function getDefaultParamsEndpoint(
  endpointsConfig: TEndpointsConfig | undefined | null,
  endpoint: string | null | undefined,
): string | undefined {
  if (!endpointsConfig || !endpoint) {
    return undefined;
  }
  return endpointsConfig[endpoint]?.customParams?.defaultParamsEndpoint;
}
