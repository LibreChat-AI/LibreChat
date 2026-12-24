import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  PermissionBits,
  ListingErrorCodes,
} from 'librechat-data-provider';
import type {
  ListingAudience,
  ListingErrorCode,
  ListingVisibility,
  ListingCapability,
  ListingReviewState,
  ListingState,
  ListingKind,
  TMarketplaceConfig,
  TListingCard,
  TListingScanFinding,
  TPublishPreview,
  TPublishListingResponse,
  TPublishListingRequest,
  TPublishVersionRequest,
} from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';
import type { KindRegistry, MarketplaceKind, Projection } from '../kinds';
import type { Activation, BeforeApprove } from '../approval';
import type { ApplyAudience } from '../audience';
import type { ServerRequest } from '~/types';
import { scanListingContent, canonicalJson, payloadHash, sha256, SCANNER_VERSION } from '../scan';
import { extractPromptContent } from '~/protection/adapters/submissions';
import { runApprovalCommit, runBeforeApprove } from '../approval';
import { isReservedName, isReservedSlug, slugify } from './slug';
import { inspectContent } from '~/protection/runtime';
import { requiresReview } from '../kinds';

/** Anything that prints as an id, so a driver id type fits without being named here. */
interface Ref {
  toString(): string;
}

/** The listing fields the service reads. */
export interface PublishListing {
  _id: Ref;
  kind: ListingKind;
  slug: string;
  ownerId: Ref;
  source?: { id: Ref };
  state: ListingState;
  visibility?: ListingVisibility;
  latestVersionId?: Ref;
  promoted?: boolean;
  card: TListingCard;
}

export interface PublishVersionInput {
  listingId: string;
  kind: ListingKind;
  card: TListingCard;
  payload: Record<string, unknown>;
  files?: Array<{ path: string; size: number; sha256: string; storageKey: string }>;
  payloadHash: string;
  /** What was submitted; a pending version of the same submitter and digest is reused. */
  contentDigest: string;
  /** The user submitting it; the daily version cap counts by them. */
  submittedBy: string;
  /** Listings this version needs installed first. */
  requires: Array<{ listingId: string; minVersion: number }>;
  capabilities: ListingCapability[];
  changelog?: string;
  /** Who the author asked to share the listing with once this version is approved. */
  audience?: ListingAudience;
  scan: {
    blocked: boolean;
    warnings: TListingScanFinding[];
    scannerVersion: number;
  };
}

/** The database methods the service calls, in plain values. */
export interface PublishMethods {
  getListing: (id: string, options?: { primary?: boolean }) => Promise<PublishListing | null>;
  getListingBySource: (source: {
    type: ResourceType;
    id: string;
  }) => Promise<PublishListing | null>;
  createListing: (input: {
    kind: ListingKind;
    slug: string;
    slugAttempts?: number;
    randomSlugAttempts?: number;
    ownerId: string;
    source: { type: ResourceType; id: string };
    card: TListingCard;
  }) => Promise<
    | { ok: true; listing: PublishListing }
    | { ok: false; code: string; existing: PublishListing | null }
  >;
  getListingVersion: (
    listingId: string,
    versionId: string,
    options?: { primary?: boolean },
  ) => Promise<{
    capabilities: ListingCapability[];
    review?: { state: ListingReviewState };
  } | null>;
  createListingVersion: (
    input: PublishVersionInput,
    attempts?: number,
  ) => Promise<{ _id: Ref; version: number; reused?: boolean }>;
  /** Whether the submitter already has a pending version of the listing with this content. */
  hasPendingVersion: (params: {
    listingId: string;
    submittedBy: string;
    contentDigest: string;
  }) => Promise<boolean>;
  approveListingVersion: (params: {
    approvedTools?: string[];
    listingId: string;
    versionId: string;
    baseline?: string | null;
    graceMs?: number;
  }) => Promise<{ ok: true; listing: { state: ListingState } } | { ok: false; code: string }>;
  markListingPending: (id: string, attempts?: number) => Promise<void>;
  addListingVersionCapabilities: (versionId: string, capabilities: string[]) => Promise<void>;
  discardListingVersion: (versionId: string) => Promise<void>;
  countOwnerListings: (ownerId: string) => Promise<number>;
  /** Whether a version with this payload hash belongs to a removed listing. */
  hasRemovedVersionHash: (payloadHash: string) => Promise<boolean>;
  countUserVersionsSince: (userId: string, since: Date) => Promise<number>;
  saveListingBlobs: (blobs: Array<{ sha256: string; content: string }>) => Promise<void>;
}

export interface PermissionParams {
  userId: string;
  role?: string;
  resourceType: string;
  resourceId: string;
  requiredPermission: number;
}

export interface PublishDeps {
  kinds: KindRegistry;
  /** See `MarketplaceModerationDeps.beforeApprove`; auto-approval runs it too. */
  beforeApprove?: BeforeApprove;
  db: PublishMethods;
  /** Applies an approved version's audience; auto-approval runs it as a moderator's approval does. */
  applyAudience: ApplyAudience;
  /** Whether the user holds all of `requiredPermission` on the resource. */
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  grantPermission: (params: {
    principalType: string;
    principalId: string;
    resourceType: string;
    resourceId: string;
    accessRoleId: string;
    grantedBy: string;
  }) => Promise<unknown>;
}

export interface PublishFailure {
  code: ListingErrorCode;
  findings?: TListingScanFinding[];
  listingId?: string;
}

export type PublishResult =
  | { ok: true; value: TPublishListingResponse }
  | { ok: false; error: PublishFailure };

/** A stored version, with the listing it landed on for the audit entry. */
export type PublishOutcome =
  | { ok: true; value: TPublishListingResponse; listing: { id: string; name: string } }
  /** A dry run: nothing was stored, so there is no listing to audit. */
  | { ok: true; preview: TPublishPreview }
  | { ok: false; error: PublishFailure };

export interface PublishContext {
  req: ServerRequest;
  user: { id: string; role?: string };
  config: TMarketplaceConfig;
  filters?: FiltersConfig;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const fail = (code: ListingErrorCode, extra: Omit<PublishFailure, 'code'> = {}) =>
  ({ ok: false, error: { code, ...extra } }) as const;

/** What the author reviews: the stored bytes, the card, the changelog and the findings acknowledged. */
const digestOf = (
  prepared: { hash: string; card: TListingCard; scan: { warnings: TListingScanFinding[] } },
  changelog?: string,
): string =>
  sha256(
    canonicalJson({
      hash: prepared.hash,
      card: prepared.card,
      changelog: changelog ?? '',
      warnings: prepared.scan.warnings.map(({ path, rule }) => `${path}:${rule}`).sort(),
    }),
  );

/**
 * What a submission stores: identical bytes, card, changelog and audience are the same submission.
 * Another audience is another version, so the one a moderator read never changes under them. No
 * choice and `private` share nothing alike, so they are one submission.
 */
const contentOf = (
  prepared: { hash: string; card: TListingCard },
  { changelog, audience }: Pick<TPublishVersionRequest, 'changelog' | 'audience'>,
): string =>
  sha256(
    canonicalJson({
      hash: prepared.hash,
      card: prepared.card,
      changelog: changelog ?? '',
      ...(audience === 'tenant' && { audience }),
    }),
  );

/** A publish must carry the digest of the preview it reviewed, and always does when it acknowledges warnings. */
const changed = (
  prepared: Prepared,
  request: { previewDigest?: string; acknowledgeWarnings?: boolean; changelog?: string },
): boolean =>
  request.previewDigest != null
    ? request.previewDigest !== digestOf(prepared, request.changelog)
    : request.acknowledgeWarnings === true || prepared.projection.requirePreview === true;

const previewOf = (
  prepared: {
    hash: string;
    card: TListingCard;
    projection: { payload: Record<string, unknown> };
    capabilities: ListingCapability[];
    files: Array<{ path: string; size: number }>;
    scan: { warnings: TListingScanFinding[] };
  },
  changelog: string | undefined,
  published: boolean,
): TPublishPreview => ({
  dryRun: true,
  published,
  digest: digestOf(prepared, changelog),
  card: prepared.card,
  payload: prepared.projection.payload,
  capabilities: prepared.capabilities,
  files: prepared.files.map(({ path, size }) => ({ path, size })),
  warnings: prepared.scan.warnings,
});

const isObjectId = (value: string) => /^[a-f0-9]{24}$/i.test(value);

/** The scanned, hashed form of a version, ready to store. */
interface Prepared {
  projection: Projection;
  card: TListingCard;
  capabilities: ListingCapability[];
  scan: PublishVersionInput['scan'];
  files: NonNullable<PublishVersionInput['files']>;
  blobs: Array<{ sha256: string; content: string }>;
  hash: string;
}

export interface PublishService {
  first: (context: PublishContext, request: TPublishListingRequest) => Promise<PublishOutcome>;
  next: (
    context: PublishContext,
    listingId: string,
    request: TPublishVersionRequest,
  ) => Promise<PublishOutcome>;
}

export function createPublishService(deps: PublishDeps): PublishService {
  const { db } = deps;

  /** Loads, projects, filters and scans a source; stores nothing. */
  async function prepare(
    context: PublishContext,
    kind: MarketplaceKind,
    sourceId: string,
    request: Pick<TPublishVersionRequest, 'card' | 'changelog' | 'acknowledgeWarnings'>,
    base?: TListingCard,
    preview = false,
  ): Promise<{ ok: true; value: Prepared } | { ok: false; error: PublishFailure }> {
    const loaded = await kind.load(
      {
        req: context.req,
        limits: {
          ...context.config.skills,
          maxPromptLength: context.config.prompts.maxLength,
          agents: context.config.agents,
        },
      },
      sourceId,
    );
    if (!loaded.ok) {
      return fail(loaded.error.code);
    }
    const projection = loaded.value;
    if (!kind.schema.safeParse(projection.payload).success) {
      return fail(ListingErrorCodes.INVALID);
    }
    const card = kind.card(projection, request.card, base);
    /** The final name of every version, not only the first slug, may not claim a reserved word. */
    if (isReservedName(card.name)) {
      return fail(ListingErrorCodes.NAME_RESERVED);
    }
    try {
      const finding = inspectContent(
        [
          ...kind.fragments(projection),
          ...kind.cardFragments(card),
          ...(request.changelog ? extractPromptContent({ oneliner: request.changelog }) : []),
        ],
        { filters: context.filters },
      );
      if (finding != null) {
        return fail(ListingErrorCodes.CONTENT_BLOCKED);
      }
    } catch {
      return fail(ListingErrorCodes.CONTENT_BLOCKED);
    }
    const scanned = scanListingContent(
      projection.payload,
      projection.files,
      card,
      request.changelog,
    );
    if (scanned.blocked.length > 0) {
      return fail(ListingErrorCodes.SECRET_DETECTED, { findings: scanned.blocked });
    }
    if (scanned.warnings.length > 0 && request.acknowledgeWarnings !== true && !preview) {
      return fail(ListingErrorCodes.WARNINGS_UNACKNOWLEDGED, { findings: scanned.warnings });
    }
    const blobs = projection.files.map((file) => ({
      sha256: sha256(file.text),
      content: file.text,
    }));
    const files = projection.files.map((file, index) => ({
      path: file.path,
      size: Buffer.byteLength(file.text, 'utf8'),
      sha256: blobs[index].sha256,
      storageKey: `listingblob:${blobs[index].sha256}`,
    }));
    return {
      ok: true,
      value: {
        projection,
        card,
        capabilities: kind.capabilities(projection),
        scan: {
          blocked: false,
          warnings: scanned.warnings,
          ...(scanned.warnings.length > 0 ? { acknowledgedAt: new Date() } : {}),
          scannerVersion: SCANNER_VERSION,
        },
        files,
        blobs,
        hash: payloadHash(projection.payload, files),
      },
    };
  }

  /** The listing's approved version, or null when it names one that cannot be read. */
  async function baseline(
    listingId: string,
  ): Promise<{ id: string | null; capabilities: ListingCapability[] | null } | null> {
    const latest = (await db.getListing(listingId, { primary: true }))?.latestVersionId;
    if (!latest) {
      return { id: null, capabilities: null };
    }
    const version = await db.getListingVersion(listingId, latest.toString(), { primary: true });
    return version ? { id: latest.toString(), capabilities: version.capabilities } : null;
  }

  /** Stores the version, then approves it at once when policy allows or queues it. */
  async function cut(
    context: PublishContext,
    kind: MarketplaceKind,
    listing: Pick<PublishListing, '_id' | 'card'>,
    prepared: Prepared,
    input: Pick<TPublishVersionRequest, 'changelog' | 'audience'>,
    /** Skips auto-approval, so a moderator decides. */
    review = false,
  ): Promise<PublishResult> {
    const listingId = listing._id.toString();
    /* The baseline gates auto-approval, so it comes from the primary, and before anything is stored. */
    let base = await baseline(listingId);
    if (!base) {
      return fail(ListingErrorCodes.BASELINE_MISSING);
    }
    await db.saveListingBlobs(prepared.blobs);
    const { card } = prepared;
    /** Without a choice a first publish shares nothing and an update leaves the sharing alone. */
    const audience = input.audience ?? (base.id ? undefined : 'private');
    const version = await db.createListingVersion(
      {
        listingId,
        kind: kind.kind,
        submittedBy: context.user.id,
        card,
        payload: prepared.projection.payload,
        ...(prepared.files.length > 0 ? { files: prepared.files } : {}),
        payloadHash: prepared.hash,
        contentDigest: contentOf(prepared, input),
        requires: (kind.requires?.(prepared.projection) ?? []).map((entry) => ({
          listingId: entry.listingId,
          minVersion: entry.minVersion,
        })),
        capabilities: prepared.capabilities,
        ...(input.changelog ? { changelog: input.changelog } : {}),
        ...(audience ? { audience } : {}),
        scan: prepared.scan,
      },
      context.config.publish.versionAttempts,
    );
    /** A takedown that landed while the version was stored: the version goes, nothing is queued. */
    const stored = await db.getListing(listingId, { primary: true });
    if (stored?.state === 'removed') {
      await db.discardListingVersion(version._id.toString());
      return fail(ListingErrorCodes.REMOVED);
    }
    /** Content a removed listing carried goes back to a moderator, whoever republishes it. */
    const held =
      review ||
      (context.config.moderation.autoApprove.includes(kind.kind) &&
        (await db.hasRemovedVersionHash(prepared.hash)));
    /** A promoted listing is an endorsement: its card and content change only through a moderator. */
    const allowed =
      !held &&
      stored?.promoted !== true &&
      context.config.moderation.autoApprove.includes(kind.kind);
    let auto = false;
    /** Another worker decided on this version first; its outcome stands and is reported. */
    let decided: ListingReviewState | undefined;
    let listingState: TPublishListingResponse['listingState'] | undefined;
    let gate: Awaited<ReturnType<typeof runBeforeApprove>> | null = null;
    /** What inspection revealed beyond the payload: it counts toward the decision like the declared ones. */
    let revealed: readonly string[] = [];
    let activation: Activation = 'live';
    let shared: boolean | undefined;
    /** Approval is bound to the baseline compared here; another approval landing first forces a recheck. */
    for (
      let attempt = 0;
      allowed && base && attempt < context.config.moderation.approveAttempts;
      attempt++
    ) {
      const { id, capabilities } = base;
      const wide = () =>
        requiresReview(
          [...prepared.capabilities, ...revealed] as ListingCapability[],
          capabilities,
        );
      if (wide()) {
        /** Revealed by an earlier pass against a baseline that has since moved. */
        if (revealed.length > 0) {
          await db.addListingVersionCapabilities(version._id.toString(), [...revealed]);
        }
        break;
      }
      gate ??= await runBeforeApprove(deps.beforeApprove, {
        listingId,
        versionId: version._id.toString(),
        kind: kind.kind,
      });
      if ('refused' in gate) {
        return fail(gate.refused as ListingErrorCode);
      }
      revealed = gate.commit?.capabilities ?? [];
      if (revealed.length > 0 && wide()) {
        /** A moderator decides, and sees what inspection found. */
        await db.addListingVersionCapabilities(version._id.toString(), [...revealed]);
        break;
      }
      const result = await db.approveListingVersion({
        approvedTools: gate.commit?.approvedTools,
        listingId,
        versionId: version._id.toString(),
        baseline: id,
        graceMs: context.config.moderation.landingGraceMs,
      });
      if (result.ok) {
        /** The approval stands either way; a failed commit leaves its activation to a queued job. */
        activation = await runApprovalCommit(gate.commit);
        if (input.audience === 'tenant') {
          shared = await deps.applyAudience(context.req, version._id.toString());
        }
        auto = true;
        listingState = result.listing.state;
        break;
      }
      if (result.code === 'version_not_pending') {
        /** Another approval (a moderator from the queue) took this version first. */
        const now = await db.getListing(listingId, { primary: true });
        if (now?.state === 'removed') {
          return fail(ListingErrorCodes.REMOVED);
        }
        auto = now?.latestVersionId?.toString() === version._id.toString();
        const row = await db.getListingVersion(listingId, version._id.toString(), {
          primary: true,
        });
        decided = row?.review?.state ?? 'pending';
        /** Its approver may still be sharing it, so only a grant already made is reported. */
        if (input.audience === 'tenant' && now?.visibility === 'tenant') {
          shared = true;
        }
        listingState = now?.state;
        break;
      }
      if (result.code !== 'baseline_changed') {
        return fail(ListingErrorCodes.REMOVED);
      }
      base = await baseline(listingId);
    }
    if (!auto && decided == null) {
      await db.markListingPending(listingId, context.config.moderation.settleAttempts);
      /** From the primary: a secondary may not have the state just written. */
      listingState = (await db.getListing(listingId, { primary: true }))?.state ?? 'pending';
    }
    return {
      ok: true,
      value: {
        listingId,
        slug: '',
        versionId: version._id.toString(),
        version: version.version,
        reviewState: auto ? 'approved' : (decided ?? 'pending'),
        listingState: listingState ?? 'pending',
        capabilities: [...new Set([...prepared.capabilities, ...revealed])] as ListingCapability[],
        warnings: prepared.scan.warnings,
        ...(activation === 'pending' ? { activation } : {}),
        ...(shared !== undefined ? { shared } : {}),
      },
    };
  }

  /** Both caps are soft: counted, not locked, so a burst can overshoot by the burst limiter. */
  async function overVersionCap(context: PublishContext, userId: string): Promise<boolean> {
    const since = new Date(Date.now() - DAY_MS);
    const used = await db.countUserVersionsSince(userId, since);
    return used >= context.config.publish.maxVersionsPerDay;
  }

  /** Names the existing listing only to a caller who can edit it. */
  async function alreadyListed(
    context: PublishContext,
    existing?: PublishListing | null,
  ): Promise<PublishFailure> {
    const editable =
      existing != null &&
      (await deps.checkPermission({
        userId: context.user.id,
        role: context.user.role,
        resourceType: ResourceType.LISTING,
        resourceId: existing._id.toString(),
        requiredPermission: PermissionBits.EDIT,
      }));
    return {
      code: ListingErrorCodes.ALREADY_LISTED,
      ...(editable ? { listingId: existing._id.toString() } : {}),
    };
  }

  async function first(
    context: PublishContext,
    request: TPublishListingRequest,
  ): Promise<PublishOutcome> {
    const kind = deps.kinds.forResource(request.source.type);
    if (!kind) {
      return fail(ListingErrorCodes.FIELD_UNSUPPORTED);
    }
    if (!context.config.kinds.includes(kind.kind)) {
      return fail(ListingErrorCodes.KIND_DISABLED);
    }
    if (!isObjectId(request.source.id)) {
      return fail(ListingErrorCodes.INVALID);
    }
    const sourceId = request.source.id;
    const shareable = await deps.checkPermission({
      userId: context.user.id,
      role: context.user.role,
      resourceType: kind.resourceType,
      resourceId: sourceId,
      requiredPermission: PermissionBits.SHARE,
    });
    if (!shareable) {
      return fail(ListingErrorCodes.FORBIDDEN);
    }
    const existing = await db.getListingBySource({ type: kind.resourceType, id: sourceId });
    /** The caller's own draft: a retry after a failed owner grant resumes it instead of failing. */
    const resume =
      existing != null &&
      existing.state === 'draft' &&
      existing.ownerId.toString() === context.user.id
        ? existing
        : null;
    if (existing && !resume) {
      return { ok: false, error: await alreadyListed(context, existing) };
    }
    const dryRun = request.dryRun === true;
    if (!dryRun) {
      /** A resumed draft already counts as a listing; the daily version cap still applies. */
      const owned = resume ? 0 : await db.countOwnerListings(context.user.id);
      if (
        owned >= context.config.publish.maxListingsPerUser ||
        (await overVersionCap(context, context.user.id))
      ) {
        return fail(ListingErrorCodes.LIMIT_REACHED);
      }
    }
    const prepared = await prepare(context, kind, sourceId, request, undefined, dryRun);
    if (!prepared.ok) {
      return prepared;
    }
    /** Only the source's author publishes it, and an installed copy is not a source of its own. */
    const origin = prepared.value.projection.origin;
    if (!origin?.author || origin.author !== context.user.id) {
      return fail(ListingErrorCodes.FORBIDDEN);
    }
    if (origin.listingId) {
      return fail(ListingErrorCodes.FIELD_UNSUPPORTED);
    }
    if (!dryRun && changed(prepared.value, request)) {
      return fail(ListingErrorCodes.PREVIEW_CHANGED);
    }
    const { card } = prepared.value;
    let listing = resume;
    if (!listing) {
      const slug = slugify(card.name, kind.kind);
      if (isReservedSlug(slug)) {
        return fail(ListingErrorCodes.NAME_RESERVED);
      }
      if (dryRun) {
        return { ok: true, preview: previewOf(prepared.value, request.changelog, false) };
      }
      const created = await db.createListing({
        kind: kind.kind,
        slug,
        slugAttempts: context.config.publish.slugAttempts,
        randomSlugAttempts: context.config.publish.randomSlugAttempts,
        ownerId: context.user.id,
        source: { type: kind.resourceType, id: sourceId },
        card,
      });
      if (!created.ok) {
        return { ok: false, error: await alreadyListed(context, created.existing) };
      }
      listing = created.listing;
    } else if (dryRun) {
      return { ok: true, preview: previewOf(prepared.value, request.changelog, false) };
    }
    await deps.grantPermission({
      principalType: PrincipalType.USER,
      principalId: context.user.id,
      resourceType: ResourceType.LISTING,
      resourceId: listing._id.toString(),
      accessRoleId: AccessRoleIds.LISTING_OWNER,
      grantedBy: context.user.id,
    });
    const result = await cut(context, kind, listing, prepared.value, request);
    return result.ok
      ? {
          ok: true,
          value: { ...result.value, slug: listing.slug },
          listing: { id: listing._id.toString(), name: card.name },
        }
      : result;
  }

  async function next(
    context: PublishContext,
    listingId: string,
    request: TPublishVersionRequest,
  ): Promise<PublishOutcome> {
    if (!isObjectId(listingId)) {
      return fail(ListingErrorCodes.NOT_FOUND);
    }
    const listing = await db.getListing(listingId, { primary: true });
    if (!listing) {
      return fail(ListingErrorCodes.NOT_FOUND);
    }
    const editable = await deps.checkPermission({
      userId: context.user.id,
      role: context.user.role,
      resourceType: ResourceType.LISTING,
      resourceId: listingId,
      requiredPermission: PermissionBits.EDIT,
    });
    /** A listing the caller cannot edit is not revealed to them. */
    if (!editable) {
      return fail(ListingErrorCodes.NOT_FOUND);
    }
    if (listing.state === 'removed') {
      return fail(ListingErrorCodes.REMOVED);
    }
    const kind = deps.kinds.get(listing.kind);
    if (!listing.source || !kind) {
      return fail(ListingErrorCodes.SOURCE_UNAVAILABLE);
    }
    if (!context.config.kinds.includes(kind.kind)) {
      return fail(ListingErrorCodes.KIND_DISABLED);
    }
    const sourceId = listing.source.id.toString();
    const shareable = await deps.checkPermission({
      userId: context.user.id,
      role: context.user.role,
      resourceType: kind.resourceType,
      resourceId: sourceId,
      requiredPermission: PermissionBits.SHARE,
    });
    if (!shareable) {
      return fail(ListingErrorCodes.FORBIDDEN);
    }
    const dryRun = request.dryRun === true;
    const prepared = await prepare(context, kind, sourceId, request, listing.card, dryRun);
    if (!prepared.ok) {
      return prepared;
    }
    if (dryRun) {
      const published = listing.latestVersionId != null;
      return { ok: true, preview: previewOf(prepared.value, request.changelog, published) };
    }
    if (changed(prepared.value, request)) {
      return fail(ListingErrorCodes.PREVIEW_CHANGED);
    }
    /** A repeat of a submission still pending reuses it, so it is not charged to the daily cap again. */
    if (
      (await overVersionCap(context, context.user.id)) &&
      !(await db.hasPendingVersion({
        listingId,
        submittedBy: context.user.id,
        contentDigest: contentOf(prepared.value, request),
      }))
    ) {
      return fail(ListingErrorCodes.LIMIT_REACHED);
    }
    const result = await cut(context, kind, listing, prepared.value, request);
    return result.ok
      ? {
          ok: true,
          value: { ...result.value, slug: listing.slug },
          listing: { id: listingId, name: listing.card.name },
        }
      : result;
  }

  return { first, next };
}
