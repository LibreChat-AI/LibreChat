import { z } from 'zod';
import { PermissionTypes } from './permissions';

/**
 * Marketplace v2: one listing model for prompts, skills, MCP servers and agents. A listing is
 * published from a resource its author owns, reviewed, and installed as a copy built from an
 * approved, immutable version; nothing an installer runs points at the author's live resource.
 */

/** The kinds a listing can be. A kind joins by adding a payload schema, projector and installer. */
export const LISTING_KINDS = ['prompt', 'skill', 'mcpServer', 'agent'] as const;
export type ListingKind = (typeof LISTING_KINDS)[number];

/** Where a listing is in its lifecycle. Only `published` listings appear in browse. */
export const LISTING_STATES = [
  'draft',
  'pending',
  'published',
  'rejected',
  'unlisted',
  'removed',
] as const;
export type ListingState = (typeof LISTING_STATES)[number];

/**
 * Who can find a listing, derived from its ACL rows: `private` (owner and named users),
 * `shared` (groups or roles), `tenant` (everyone in the tenant, a PUBLIC row).
 */
export const LISTING_VISIBILITIES = ['private', 'shared', 'tenant'] as const;
export type ListingVisibility = (typeof LISTING_VISIBILITIES)[number];

/**
 * Who an author may ask a version to be shared with: only themselves, or everyone in the tenant.
 * People, groups and roles are picked once the listing is published, so they are not a choice here.
 */
export const LISTING_AUDIENCES = ['private', 'tenant'] as const;
export type ListingAudience = (typeof LISTING_AUDIENCES)[number];

/** Review state of one listing version. A version is immutable once it leaves `pending`. */
export const LISTING_REVIEW_STATES = ['pending', 'approved', 'rejected'] as const;
export type ListingReviewState = (typeof LISTING_REVIEW_STATES)[number];

/**
 * What an approved version lets its copy do. Capabilities are derived from the payload, never
 * written by the author, and any widening against the approved version sends a new version to
 * the moderation queue. `serverInstructions` is never emitted while the field is not
 * publishable; it stays so stored values keep parsing.
 */
export type ListingCapability =
  | `network:${string}`
  | `oauth:${string}`
  | `oauthMismatch:${string}`
  | `tools:${string}`
  | `allowedTools:${string}`
  | `actions:${string}`
  | `skills:${string}`
  | `servers:${string}`
  | 'alwaysApply'
  | 'modelInvocation'
  | 'executableFiles'
  | 'needsCredentials'
  | 'serverInstructions';

const SIMPLE_CAPABILITIES = new Set([
  'alwaysApply',
  'modelInvocation',
  'executableFiles',
  'needsCredentials',
  'serverInstructions',
]);
const PREFIXED_CAPABILITY =
  /^(network|oauth|oauthMismatch|tools|allowedTools|actions|skills|servers):\S+$/;

export function isListingCapability(value: string): value is ListingCapability {
  return SIMPLE_CAPABILITIES.has(value) || PREFIXED_CAPABILITY.test(value);
}

/**
 * Hard ceiling on `marketplace.skills.maxFiles`, also the bound of the stored payload shape.
 * Kept under the content traversal node budget so a stored version is always fully scanned.
 */
export const SKILL_FILES_CEILING = 4000;
/** Hard ceilings on the payload limits a tenant may raise, also the bounds of the stored shapes. */
export const PROMPT_LENGTH_CEILING = 1_000_000;
export const SKILL_TOOLS_CEILING = 1000;
/** Hard ceiling on the tool names stored for an approved MCP server version, a storage bound. */
export const MCP_TOOLS_CEILING = 500;
export const SKILL_TOOL_LENGTH_CEILING = 1000;
export const AGENT_TOOLS_CEILING = 2000;
export const AGENT_INSTRUCTIONS_CEILING = 1_000_000;
export const AGENT_ACTIONS_CEILING = 200;
export const AGENT_SPEC_CEILING = 5_000_000;
export const AGENT_DEPENDENCIES_CEILING = 500;
/** Below MongoDB's 16 MiB document limit, so a complete inline agent payload always fits one version. */
export const AGENT_PAYLOAD_CEILING = 15 * 1024 * 1024;

/** Stable failure codes the marketplace returns; the UI maps each to localized copy. */
export const ListingErrorCodes = {
  NOT_FOUND: 'LISTING_NOT_FOUND',
  FORBIDDEN: 'LISTING_FORBIDDEN',
  /** The listing is visible, but the role may not create or delete its kind. */
  KIND_FORBIDDEN: 'LISTING_KIND_FORBIDDEN',
  NOT_PUBLISHED: 'LISTING_NOT_PUBLISHED',
  DISABLED: 'LISTING_DISABLED',
  SECRET_DETECTED: 'LISTING_SECRET_DETECTED',
  FIELD_UNSUPPORTED: 'LISTING_FIELD_UNSUPPORTED',
  TRANSPORT_UNSUPPORTED: 'LISTING_TRANSPORT_UNSUPPORTED',
  HOST_UNRESOLVED: 'LISTING_HOST_UNRESOLVED',
  DEPENDENCY_MISSING: 'INSTALL_DEPENDENCY_MISSING',
  NAME_CONFLICT: 'INSTALL_NAME_CONFLICT',
  INSTALL_CONFLICT: 'INSTALL_CONFLICT',
  /** The version the caller reviewed is no longer the one an install or update would apply. */
  VERSION_CHANGED: 'INSTALL_VERSION_CHANGED',
  INVALID: 'LISTING_INVALID',
  REMOVED: 'LISTING_REMOVED',
  NAME_RESERVED: 'LISTING_NAME_RESERVED',
  KIND_DISABLED: 'LISTING_KIND_DISABLED',
  ALREADY_LISTED: 'LISTING_ALREADY_LISTED',
  SOURCE_UNAVAILABLE: 'LISTING_SOURCE_UNAVAILABLE',
  CONTENT_BLOCKED: 'LISTING_CONTENT_BLOCKED',
  BINARY_FILE: 'LISTING_BINARY_FILE',
  FILE_TOO_LARGE: 'LISTING_FILE_TOO_LARGE',
  VERSION_TOO_LARGE: 'LISTING_VERSION_TOO_LARGE',
  WARNINGS_UNACKNOWLEDGED: 'LISTING_WARNINGS_UNACKNOWLEDGED',
  /** The source, card or findings changed since the preview the author reviewed. */
  PREVIEW_CHANGED: 'LISTING_PREVIEW_CHANGED',
  LIMIT_REACHED: 'LISTING_LIMIT_REACHED',
  /** The listing names a latest version whose row is missing, so the baseline is unknown. */
  BASELINE_MISSING: 'LISTING_BASELINE_MISSING',
  /** A version's MCP server could not be inspected or stored, so it was not approved. */
  SERVER_UNAVAILABLE: 'LISTING_SERVER_UNAVAILABLE',
  CATALOG_REQUIRED: 'LISTING_CATALOG_REQUIRED',
} as const;
export type ListingErrorCode = (typeof ListingErrorCodes)[keyof typeof ListingErrorCodes];

/**
 * The role permission type whose bits govern each kind: sharing a listing with everyone in the
 * tenant needs that type's `SHARE_PUBLIC`, and installing needs its `USE` and `CREATE`.
 */
export const LISTING_KIND_PERMISSION: Record<ListingKind, PermissionTypes> = {
  prompt: PermissionTypes.PROMPTS,
  skill: PermissionTypes.SKILLS,
  mcpServer: PermissionTypes.MCP_SERVERS,
  agent: PermissionTypes.AGENTS,
};

export function isListingKind(value: unknown): value is ListingKind {
  return typeof value === 'string' && (LISTING_KINDS as readonly string[]).includes(value);
}

/**
 * `marketplace` in librechat.yaml. Tenant base config only: role, group and user documents
 * cannot override it, and `enabled` is set by the operator's YAML alone. Every default
 * reproduces the behavior without the marketplace.
 */
export const marketplaceConfigSchema = z
  .object({
    /** Turns Marketplace v2 on. Off, every marketplace route answers 404. */
    enabled: z.boolean().default(false),
    /**
     * Recomputes of one listing's visibility that may race a concurrent grant change before the
     * permission update fails; each loses only to a newer recompute.
     */
    visibilitySyncAttempts: z.number().int().min(1).max(50).default(5),
    /** Minimum time to hold visibility below tenant during public grant removal, in milliseconds. */
    visibilityFenceMs: z.number().int().min(1000).max(600000).default(60_000),
    /** Kinds that may be published and installed. */
    kinds: z.array(z.enum(LISTING_KINDS)).default([...LISTING_KINDS]),
    moderation: z
      .object({
        /** Kinds whose first version, and later versions that widen no capability, skip review. */
        autoApprove: z.array(z.enum(LISTING_KINDS)).default(['prompt']),
        /** Lets a moderator approve their own listing; recorded as its own audit action. */
        allowSelfApproval: z.boolean().default(true),
        /** An approval still moving its listing after this long is treated as interrupted and offered again. */
        landingGraceMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
        /** Tries at an automatic approval before the version is left for a moderator. */
        approveAttempts: z.number().int().min(1).max(20).default(3),
        /** Items per page of the review queue, the reported list and one listing's reports and reviews. */
        queuePageSize: z.number().int().min(1).max(100).default(25),
        /** Write-and-check rounds that settle a listing's state against concurrent moderation decisions. */
        settleAttempts: z.number().int().min(2).max(20).default(5),
        /** Compare-and-set rounds to reconcile a listing's open reports. */
        reportRecountAttempts: z.number().int().min(1).max(50).default(5),
        /** Reports one user may send per minute, across all listings. */
        reportsPerMinute: z.number().int().min(1).max(1_000).default(20),
      })
      .strict()
      .prefault({}),
    publish: z
      .object({
        /** Listings one user may own, counted in the database. */
        maxListingsPerUser: z.number().int().min(1).max(10_000).default(50),
        /** Versions one user may submit per rolling day, counted in the database. */
        maxVersionsPerDay: z.number().int().min(1).max(10_000).default(20),
        /** Publish requests one user may send per minute, across all listings. */
        maxPerMinute: z.number().int().min(1).max(1_000).default(10),
        /** Candidate slugs tried in order, starting with the name and then numbered suffixes. */
        slugAttempts: z.number().int().min(1).max(1000).default(50),
        /** Random suffixes tried after numbered slugs are exhausted. */
        randomSlugAttempts: z.number().int().min(1).max(50).default(5),
        /** Tries at allocating the next version number against concurrent submissions of one listing. */
        versionAttempts: z.number().int().min(1).max(50).default(5),
        /** Dry runs (previews) one user may send per minute, as a multiple of `maxPerMinute`. */
        dryRunMultiple: z.number().int().min(1).max(100).default(5),
      })
      .strict()
      .prefault({}),
    /** How much a browse page reads; raise them for tenants with very many shared listings. */
    browse: z
      .object({
        /** Listings a browse page serves when the request names no limit. */
        pageSize: z.number().int().min(1).max(200).default(24),
        /** Most listings one browse page serves, whatever the request asks. */
        maxPageSize: z.number().int().min(1).max(200).default(60),
        /** Listings shared with the caller (groups, roles, people) read per walk; newest first. */
        maxSharedIds: z.number().int().min(1).max(20_000).default(1000),
        /** Listings a `q` search scores in memory. */
        maxSearchCandidates: z.number().int().min(1).max(5_000).default(500),
        /** Listings the promoted rail shows. */
        maxPromoted: z.number().int().min(1).max(200).default(24),
        /** Approved versions a listing's history lists. */
        maxVersions: z.number().int().min(1).max(500).default(50),
        /** Milliseconds before a popular cursor's read that the walk still looks for risers. */
        riseMarginMs: z.number().int().min(0).max(600_000).default(5000),
        /** Most listings one popular page serves again because they climbed past its cursor. */
        catchUpLimit: z.number().int().min(1).max(1000).default(200),
        /** Searches (browse requests with `q`) one user may send per minute. */
        searchesPerMinute: z.number().int().min(1).max(10_000).default(120),
      })
      .strict()
      .prefault({}),
    install: z
      .object({
        /** How long one install or update holds its per-user lock; the holder renews it while it works. */
        lockMs: z.number().int().min(1_000).max(600_000).default(60_000),
        /** Install, update and uninstall requests one user may send per minute, across all listings. */
        maxPerMinute: z.number().int().min(1).max(10_000).default(60),
        /** Dependencies an agent install or update installs at once. */
        dependencyConcurrency: z.number().int().min(1).max(32).default(4),
        /** Dependency lookups one install status read runs at once. */
        statusConcurrency: z.number().int().min(1).max(64).default(8),
      })
      .strict()
      .prefault({}),
    /** Marketplace-owned MCP servers. */
    mcp: z
      .object({
        /** Users in one page of viewers or token holders. */
        audiencePageSize: z.number().int().min(1).max(1000).default(500),
        /** Attempts to enqueue activation when the worker is claiming the job concurrently. */
        activationAttempts: z.number().int().min(1).max(50).default(5),
        /** Users whose credentials an approval resets at once. */
        resetConcurrency: z.number().int().min(1).max(64).default(10),
        /** Users whose cached tools and connections are invalidated at once. */
        fenceConcurrency: z.number().int().min(1).max(64).default(10),
        /** How long one listing's server creation or repair holds its lock; renewed while it works. */
        lockMs: z.number().int().min(1_000).max(600_000).default(60_000),
      })
      .strict()
      .prefault({}),
    /** The takedown job runner. */
    takedown: z
      .object({
        /** Attempts to queue a takedown when the worker is claiming the job concurrently. */
        writeAttempts: z.number().int().min(1).max(50).default(5),
        /** Minimum delay before retrying a job whose listing was locked. */
        lockedRetryMinMs: z.number().int().min(1).max(86_400_000).default(5000),
        /** How long a worker holds a job between renewals. */
        leaseMs: z.number().int().min(10_000).max(3_600_000).default(120_000),
        /** How often each process looks for due jobs. */
        intervalMs: z.number().int().min(1_000).max(3_600_000).default(30_000),
        /** Delay before each retry of a failed job; their count is the number of attempts. */
        retryDelaysMs: z
          .array(z.number().int().min(0).max(86_400_000))
          .min(1)
          .max(20)
          .default([30_000, 120_000, 600_000, 1_800_000, 3_600_000]),
        /** Install rows or copies one takedown batch handles before it saves its cursor. */
        batchSize: z.number().int().min(1).max(1_000).default(100),
      })
      .strict()
      .prefault({}),
    /** The sweep that deletes listing text no version points at. */
    blobs: z
      .object({
        /** How often each process sweeps; 0 keeps the sweep off. */
        sweepIntervalMs: z.number().int().min(0).max(86_400_000).default(0),
        /** A blob written more recently than this is never swept. */
        graceMs: z.number().int().min(60_000).max(2_592_000_000).default(3_600_000),
        /** Blobs one sweep pass examines. */
        batchSize: z.number().int().min(1).max(5_000).default(500),
      })
      .strict()
      .prefault({}),
    /** The sweep that finishes or fails installs a request left `pending`. */
    installRepair: z
      .object({
        /** A pending install this old has no request still working on it. */
        staleMs: z.number().int().min(10_000).max(86_400_000).default(120_000),
        /** Attempts before an install that never finishes is marked `failed`. */
        maxAttempts: z.number().int().min(1).max(50).default(5),
        /** How often each process looks for stale installs. */
        intervalMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
        /** Out-of-attempts installs failed per sweep; the rest wait for the next one. */
        exhaustedBatch: z.number().int().min(1).max(1_000).default(50),
        /** Compare-and-set rounds to reconcile a listing's install count. */
        recountAttempts: z.number().int().min(1).max(50).default(5),
        /** Listings whose install count is recounted per sweep; the rest wait for the next one. */
        recountBatch: z.number().int().min(1).max(1_000).default(100),
      })
      .strict()
      .prefault({}),
    skills: z
      .object({
        /** Largest text file a skill version may snapshot; one blob document must stay under MongoDB's 16 MiB limit. */
        maxFileBytes: z
          .number()
          .int()
          .min(1)
          .max(15 * 1024 * 1024)
          .default(1024 * 1024),
        /** Largest total of a skill version's files. */
        maxVersionBytes: z
          .number()
          .int()
          .min(1)
          .max(200 * 1024 * 1024)
          .default(5 * 1024 * 1024),
        /** Most bundled files a skill version may snapshot. */
        maxFiles: z.number().int().min(0).max(SKILL_FILES_CEILING).default(200),
        /** Most `allowedTools` entries a skill version may carry. */
        maxAllowedTools: z.number().int().min(0).max(SKILL_TOOLS_CEILING).default(100),
        /** Longest single `allowedTools` entry. */
        maxAllowedToolLength: z.number().int().min(1).max(SKILL_TOOL_LENGTH_CEILING).default(200),
        /** Names an install tries (`name`, `name-2`, ...) before it gives up on a name conflict. */
        maxNameAttempts: z.number().int().min(1).max(1000).default(50),
        /** Bundled files a publication reads from storage at once. */
        snapshotReads: z.number().int().min(1).max(32).default(4),
        /** Bundled files an install or update reads from the listing at once. */
        installReads: z.number().int().min(1).max(32).default(4),
      })
      .strict()
      .prefault({}),
    prompts: z
      .object({
        /** Longest prompt text a listing version may carry. */
        maxLength: z.number().int().min(1).max(PROMPT_LENGTH_CEILING).default(200_000),
      })
      .strict()
      .prefault({}),
    agents: z
      .object({
        /** Server or skill lookups an agent publication runs at once. */
        dependencyReads: z.number().int().min(1).max(32).default(4),
        /** Most tool keys an agent version may carry. */
        maxTools: z.number().int().min(0).max(AGENT_TOOLS_CEILING).default(500),
        /** Longest instructions text. */
        maxInstructionsLength: z
          .number()
          .int()
          .min(1)
          .max(AGENT_INSTRUCTIONS_CEILING)
          .default(200_000),
        /** Most actions an agent version may carry. */
        maxActions: z.number().int().min(0).max(AGENT_ACTIONS_CEILING).default(50),
        /** Largest OpenAPI spec of one action, in characters. */
        maxSpecLength: z.number().int().min(1).max(AGENT_SPEC_CEILING).default(1_000_000),
        /** Most MCP server and skill dependencies, each. */
        maxDependencies: z.number().int().min(0).max(AGENT_DEPENDENCIES_CEILING).default(100),
        /** Largest serialized agent payload, in bytes; it is stored inline in one version document. */
        maxPayloadBytes: z
          .number()
          .int()
          .min(1)
          .max(AGENT_PAYLOAD_CEILING)
          .default(5 * 1024 * 1024),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type TMarketplaceConfig = z.infer<typeof marketplaceConfigSchema>;
export type TMarketplaceConfigInput = z.input<typeof marketplaceConfigSchema>;

/** The resolved marketplace settings, with defaults, for a config that may omit the section. */
export function getMarketplaceConfig(config?: TMarketplaceConfigInput | null): TMarketplaceConfig {
  const parsed = marketplaceConfigSchema.safeParse(config ?? {});
  return parsed.success ? parsed.data : marketplaceConfigSchema.parse({});
}

/** Whether Marketplace v2 is on for a resolved app config. */
export function isMarketplaceEnabled(config?: { marketplace?: { enabled?: boolean } } | null) {
  return config?.marketplace?.enabled === true;
}

/** The card a listing shows in browse, copied from its latest approved version. */
export interface TListingCard {
  name: string;
  summary: string;
  iconFileId?: string;
  category: string;
  tags: string[];
}

/** Fields an author may set on a card; anything left out is derived from the source. The name is NFKC-normalized and loses invisible and control characters. */
const cardInputSchema = z
  .object({
    name: z
      .string()
      .transform((value) => value.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, ''))
      .pipe(z.string().trim().min(1).max(128))
      .optional(),
    summary: z.string().trim().max(512).optional(),
    category: z.string().trim().max(64).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
  })
  .strict();

const changelogSchema = z.string().max(4000).optional();

/** Stored with the version and applied by the server when it is approved; left out, nothing is shared. */
const audienceSchema = z.enum(LISTING_AUDIENCES).optional();

/** `POST /api/marketplace/listings`: the first publish of a source. */
export const publishListingRequestSchema = z
  .object({
    source: z.object({ type: z.string().min(1).max(64), id: z.string().min(1).max(64) }).strict(),
    card: cardInputSchema.optional(),
    changelog: changelogSchema,
    audience: audienceSchema,
    /** Confirms the scan warnings the previous attempt listed. */
    acknowledgeWarnings: z.boolean().optional(),
    /** The digest of the preview the author reviewed; required with `acknowledgeWarnings`. */
    previewDigest: z.string().max(64).optional(),
    /** Projects, filters and scans the source and answers with the preview; stores nothing. */
    dryRun: z.boolean().optional(),
  })
  .strict();

/** `POST /api/marketplace/listings/:id/versions`: the next version of a published source. */
export const publishVersionRequestSchema = z
  .object({
    card: cardInputSchema.optional(),
    changelog: changelogSchema,
    audience: audienceSchema,
    acknowledgeWarnings: z.boolean().optional(),
    previewDigest: z.string().max(64).optional(),
    /** See `publishListingRequestSchema`. */
    dryRun: z.boolean().optional(),
  })
  .strict();

export type TPublishListingRequest = z.infer<typeof publishListingRequestSchema>;
export type TPublishVersionRequest = z.infer<typeof publishVersionRequestSchema>;

/** A scan finding: where it is and which rule matched, never the matched value. */
export interface TListingScanFinding {
  path: string;
  rule: string;
}

export interface TPublishListingResponse {
  listingId: string;
  slug: string;
  versionId: string;
  version: number;
  /** `published` when the version was approved at once, `pending` when it awaits review. */
  reviewState: ListingReviewState;
  listingState: ListingState;
  capabilities: ListingCapability[];
  warnings: TListingScanFinding[];
  /** Set when the version was approved but its MCP server still runs the previous config; a queued job applies it. */
  activation?: 'pending';
  /** Whether the listing is now shared with all users; set when an approved version asked for that. */
  shared?: boolean;
}

/** The answer to a dry run: what would be published, nothing stored. */
export interface TPublishPreview {
  dryRun: true;
  /** Whether the listing already has an approved version; until then the author chooses its audience. */
  published: boolean;
  /** Binds a publish to this preview: the server rejects it when anything the digest covers changed. */
  digest: string;
  /** The card the version would carry: the author's fields over the stored or derived ones. */
  card: TListingCard;
  /** The projected payload, as the scan and the moderator will see it. */
  payload: Record<string, unknown>;
  capabilities: ListingCapability[];
  /** The files the version would carry: path and size in bytes, never their content. */
  files: Array<{ path: string; size: number }>;
  /** Findings the author must acknowledge to publish; hard blocks fail the request instead. */
  warnings: TListingScanFinding[];
}

/** The body of a failed marketplace request. */
export interface TMarketplaceError {
  code: ListingErrorCode;
  /** Scan findings behind `LISTING_SECRET_DETECTED` or `LISTING_WARNINGS_UNACKNOWLEDGED`. */
  findings?: TListingScanFinding[];
  /** The listing a duplicate publish collided with. */
  listingId?: string;
}
