import type {
  ResourceType,
  ListingKind,
  TListingCard,
  ListingErrorCode,
  ListingCapability,
} from 'librechat-data-provider';
import type { ZodType } from 'zod';
import type { TextContentFragment } from '~/protection/types';
import type { ServerRequest } from '~/types';

/** A text file a version snapshots. */
export interface KindFile {
  path: string;
  text: string;
}

/** What a kind projects a source into: the allowlisted payload and its text files. */
export interface Projection {
  requirePreview?: boolean;
  payload: Record<string, unknown>;
  files: KindFile[];
  /** Who authored the source and which listing it was installed from; never part of the stored version. */
  origin?: SourceOrigin;
}

/** The provenance fields of a source document. */
export interface SourceOrigin {
  author?: string;
  /** Set on a copy installed from a listing. */
  listingId?: string;
}

/** Fields a source document carries for provenance. */
export interface OriginFields {
  author?: { toString(): string } | null;
  marketplace?: { listingId?: { toString(): string } | null } | null;
  /** Where an MCP server records the listing it was materialized from. */
  listingId?: { toString(): string } | null;
}

/** Attaches the source's provenance to a successful projection. */
export function withOrigin(
  result: KindResult<Projection>,
  source: OriginFields,
): KindResult<Projection> {
  if (!result.ok) {
    return result;
  }
  const author = source.author?.toString();
  const listingId = (source.marketplace?.listingId ?? source.listingId)?.toString();
  return {
    ok: true,
    value: {
      ...result.value,
      origin: {
        ...(author ? { author } : {}),
        ...(listingId ? { listingId } : {}),
      },
    },
  };
}

export interface KindLimits {
  maxFileBytes: number;
  maxVersionBytes: number;
  maxFiles: number;
  snapshotReads?: number;
  /** Longest prompt text; the configured `marketplace.prompts.maxLength`. */
  maxPromptLength?: number;
  /** Most `allowedTools` entries on a skill; `marketplace.skills.maxAllowedTools`. */
  maxAllowedTools?: number;
  /** Longest `allowedTools` entry; `marketplace.skills.maxAllowedToolLength`. */
  maxAllowedToolLength?: number;
  /** The agent payload bounds; `marketplace.agents`. */
  agents?: AgentBounds;
}

/** The configurable bounds of an agent payload. */
export interface AgentBounds {
  dependencyReads?: number;
  maxTools: number;
  maxInstructionsLength: number;
  maxActions: number;
  maxSpecLength: number;
  maxDependencies: number;
  maxPayloadBytes: number;
}

export interface KindFailure {
  code: ListingErrorCode;
  /** The field or file that caused it; never a value. */
  path?: string;
}

export type KindResult<T> = { ok: true; value: T } | { ok: false; error: KindFailure };

/** What the author may set on a card; the rest comes from the base card or the payload. */
export interface CardInput {
  name?: string;
  summary?: string;
  category?: string;
  /** Trimmed and de-duplicated; only the first 10 are kept, extras are dropped. */
  tags?: string[];
}

/**
 * One publishable kind. A kind joins the marketplace by adding a module that implements this and
 * listing it in the registry; the publish service knows nothing else about a kind.
 */
export interface MarketplaceKind {
  kind: ListingKind;
  /** The resource type a listing of this kind is published from. */
  resourceType: ResourceType;
  /** The payload shape a stored version must satisfy, bounded by the configurable ceilings; `load` enforces the configured limits. */
  schema: ZodType<Record<string, unknown>>;
  /** Reads the source and projects it through the allowlist. */
  load(
    context: { req: ServerRequest; limits: KindLimits },
    id: string,
  ): Promise<KindResult<Projection>>;
  /** What the payload lets its copy do; any new entry against the approved version widens it. */
  capabilities(projection: Projection): ListingCapability[];
  /** Listings the copy depends on; the version stores them as `requires`. */
  requires?(projection: Projection): Array<{ listingId: string; minVersion: number }>;
  /** The card to show: author input first, then the base card, then what the payload offers. */
  card(projection: Projection, input?: CardInput, base?: TListingCard): TListingCard;
  /** The same text as tenant content filters see it. */
  fragments(projection: Projection): readonly TextContentFragment[];
  /** The card text as tenant content filters see it. */
  cardFragments(card: TListingCard): readonly TextContentFragment[];
}

export interface KindRegistry {
  get(kind: string): MarketplaceKind | undefined;
  /** The kind published from a resource type, if any. */
  forResource(type: string): MarketplaceKind | undefined;
}

export function createKindRegistry(kinds: readonly MarketplaceKind[]): KindRegistry {
  const byKind = new Map(kinds.map((entry) => [entry.kind as string, entry]));
  const byResource = new Map(kinds.map((entry) => [entry.resourceType as string, entry]));
  return { get: (kind) => byKind.get(kind), forResource: (type) => byResource.get(type) };
}

const NAME_MAX = 128;
const SUMMARY_MAX = 512;
const CATEGORY_MAX = 64;
/** Card display bound, like NAME_MAX: a card shows a handful of tags, so extras are not kept. */
const TAGS_MAX = 10;

/** As the card input schema treats the name: NFKC, without invisible and control characters. */
const clean = (value: string): string => value.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '');

/** Merges card input over a base and derived defaults, within the stored limits. */
export function buildCard(
  derived: { name: string; summary?: string; category?: string },
  input: CardInput = {},
  base?: TListingCard,
): TListingCard {
  const tags = (input.tags ?? base?.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  return {
    name: clean(input.name ?? base?.name ?? derived.name).slice(0, NAME_MAX),
    summary: (
      input.summary ??
      base?.summary ??
      clean((derived.summary ?? '').replace(/[\r\n]+/g, ' '))
    ).slice(0, SUMMARY_MAX),
    category: clean(input.category ?? base?.category ?? derived.category ?? '').slice(
      0,
      CATEGORY_MAX,
    ),
    tags: [...new Set(tags)].slice(0, TAGS_MAX),
    ...(base?.iconFileId ? { iconFileId: base.iconFileId } : {}),
  };
}

/** A new capability against the approved version's means the new version needs a reviewer. */
export function widensCapabilities(
  next: readonly ListingCapability[],
  approved: readonly string[],
): boolean {
  return next.some((capability) => !approved.includes(capability));
}

/** Capabilities a moderator always sees first, even on a kind set to approve automatically. */
const HIGH_RISK = /^(?:executableFiles|needsCredentials|actions:|network:|oauth)/;

/**
 * Whether a version needs a moderator's decision: it widens the approved capabilities, or it
 * carries an OAuth host on another registrable domain that no approved version already had.
 * A first version (`approved` null) needs one when it asks for any high-risk capability.
 */
export function requiresReview(
  next: readonly ListingCapability[],
  approved: readonly string[] | null,
): boolean {
  if (approved && widensCapabilities(next, approved)) {
    return true;
  }
  if (!approved && next.some((capability) => HIGH_RISK.test(capability))) {
    return true;
  }
  return next.some(
    (capability) => capability.startsWith('oauthMismatch:') && !approved?.includes(capability),
  );
}
