import express from 'express';
import { logger, SystemCapabilities } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
  ListingErrorCodes,
  ModerationErrorCodes,
  getMarketplaceConfig,
  reportListingRequestSchema,
  rejectVersionRequestSchema,
  approveVersionRequestSchema,
  promoteListingRequestSchema,
  takedownListingRequestSchema,
} from 'librechat-data-provider';
import type {
  ListingCapability,
  TReviewQueueItem,
  TReviewQueuePage,
  TReviewVersion,
  TApproveVersionResponse,
  TReviewFile,
  TReportedPage,
  TListingReportPage,
  TListingReview,
  TListingJob,
  TListingJobPage,
  ListingAudience,
} from 'librechat-data-provider';
import type { ModerationResult, IRole, IUser } from '@librechat/data-schemas';
import type { Request, Response, Router } from 'express';
import type { AdminAuditEvent, RecordAuditEntry } from '~/admin/audit';
import type { HasCapabilityFn } from '~/middleware/capabilities';
import type { Activation, BeforeApprove } from '../approval';
import type { PermissionParams } from '../publish/service';
import type { ApplyAudience } from '../audience';
import type { ServerRequest } from '~/types';
import type { ModerationDb } from './db';
import { runApprovalCommit, runBeforeApprove } from '../approval';
import { createAdminAuditEmitter } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { sendFailure } from '../http';

export interface MarketplaceModerationDeps {
  db: ModerationDb;
  hasCapability: HasCapabilityFn;
  /** Reads a role's permissions; relisting needs the role's `PUBLISH` for anyone but a moderator. */
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  recordAuditEntry?: RecordAuditEntry;
  /** Whether approve, reject, takedown and promotion refuse to run without their audit entry. */
  auditFailClosed?: boolean;
  /**
   * Runs before a version is approved, for kinds whose approval changes a live resource. A throw
   * with a string `code` refuses the approval with that code and changes nothing users reach; the
   * step it returns applies the change once the approval has landed.
   */
  beforeApprove?: BeforeApprove;
  /** Runs once a version is approved: shares its listing with the audience its author asked for. */
  applyAudience: ApplyAudience;
}

const STATE_CODE: Record<string, string> = {
  not_found: ListingErrorCodes.NOT_FOUND,
  not_pending: ModerationErrorCodes.NOT_PENDING,
  invalid_state: ModerationErrorCodes.INVALID_STATE,
  version_not_pending: ModerationErrorCodes.NOT_PENDING,
  listing_unavailable: ListingErrorCodes.NOT_FOUND,
  forbidden: ListingErrorCodes.FORBIDDEN,
};

function encodeCursor(next: object | null): string | null {
  return next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null;
}

function parseCursor(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) {
    return null;
  }
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function decodeCursor(raw: unknown): { at: string; id: string; stalled?: boolean } | null {
  const value = parseCursor(raw);
  if (
    typeof value?.at !== 'string' ||
    typeof value?.id !== 'string' ||
    Number.isNaN(Date.parse(value.at)) ||
    !/^[a-f0-9]{24}$/i.test(value.id)
  ) {
    return null;
  }
  return value.stalled === true
    ? { at: value.at, id: value.id, stalled: true }
    : { at: value.at, id: value.id };
}

function decodeReportsCursor(raw: unknown): { reports: number; id: string } | null {
  const value = parseCursor(raw);
  return typeof value?.reports === 'number' &&
    Number.isFinite(value.reports) &&
    typeof value?.id === 'string' &&
    /^[a-f0-9]{24}$/i.test(value.id)
    ? { reports: value.reports, id: value.id }
    : null;
}

function decodeJobsCursor(raw: unknown): string | null {
  const value = parseCursor(raw);
  return typeof value?.id === 'string' && /^[a-f0-9]{24}$/i.test(value.id) ? value.id : null;
}

const moderation = (req: Request) =>
  getMarketplaceConfig((req as ServerRequest).config?.config?.marketplace).moderation;
/** Whether `me` owns the listing or cut the version (co-maintainers submit versions too). */
const authored = (owner: string, submitter: string | undefined, me?: string): boolean =>
  me != null && (owner === me || submitter === me);

const pageSize = (req: Request): number => moderation(req).queuePageSize;
const grace = (req: Request): number => moderation(req).landingGraceMs;

/**
 * Moderation and listing lifecycle routes. The queue, approve, reject, promotion, takedown and job
 * routes need `manage:marketplace`; unlist and relist are the listing owner's (EDIT on the
 * listing) or a moderator's; reporting needs only that the caller can see the listing.
 * `createMarketplaceRouter` mounts it behind the enabled gate and `MARKETPLACE.USE`.
 */
export function createMarketplaceModerationRouter(deps: MarketplaceModerationDeps): Router {
  const router = express.Router();
  const emitIntent = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    failClosed: deps.auditFailClosed ?? true,
    logPrefix: '[marketplaceModeration]',
  });
  const emit = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    logPrefix: '[marketplaceModeration]',
  });

  const caller = (req: Request) => (req as ServerRequest).user;
  const isModerator = async (req: Request): Promise<boolean> => {
    const user = caller(req);
    if (!user?.id || !user.role) {
      return false;
    }
    try {
      return await deps.hasCapability(
        { id: user.id, role: user.role, tenantId: user.tenantId },
        SystemCapabilities.MANAGE_MARKETPLACE,
      );
    } catch (error) {
      logger.warn('[marketplaceModeration] capability check failed', getSafeErrorMetadata(error));
      return false;
    }
  };

  /** Wraps a handler: authentication, an optional moderator gate, and a safe 500. */
  const route =
    (moderatorOnly: boolean, handler: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        if (!caller(req)?.id) {
          res.status(401).json({ message: 'Authentication required' });
          return;
        }
        if (moderatorOnly && !(await isModerator(req))) {
          sendFailure(res, ListingErrorCodes.FORBIDDEN);
          return;
        }
        await handler(req, res);
      } catch (error) {
        logger.error('[marketplaceModeration] request failed', getSafeErrorMetadata(error));
        if (!res.headersSent) {
          res.status(500).json({ code: 'LISTING_INTERNAL' });
        }
      }
    };

  /**
   * Records the intent (fail-closed), runs the change, records its outcome. Nothing changes when
   * the intent cannot be recorded.
   */
  async function audited<T>(
    req: Request,
    res: Response,
    event: Omit<AdminAuditEvent, 'outcome'>,
    run: () => Promise<ModerationResult<T> | { ok: false; code: string }>,
  ): Promise<{ ok: true; value: T } | null> {
    const request = req as ServerRequest;
    try {
      await emitIntent(request, { ...event, outcome: 'pending' });
    } catch {
      sendFailure(res, ModerationErrorCodes.AUDIT_FAILED);
      return null;
    }
    const result = await run();
    await emit(request, { ...event, outcome: result.ok ? 'success' : 'failure' });
    if (!result.ok) {
      const code = result.code.startsWith('LISTING_') ? result.code : STATE_CODE[result.code];
      sendFailure(res, code ?? ListingErrorCodes.INVALID);
      return null;
    }
    return result as { ok: true; value: T };
  }

  /** The listing, when the caller owns it (EDIT on its ACL) or moderates. */
  async function manageable(req: Request) {
    const user = caller(req);
    const listing = await deps.db.getListing(req.params.id);
    if (!listing || !user?.id) {
      return null;
    }
    if (await isModerator(req)) {
      return listing;
    }
    const editable = await deps.checkPermission({
      userId: user.id,
      role: user.role,
      resourceType: ResourceType.LISTING,
      resourceId: listing._id.toString(),
      requiredPermission: PermissionBits.EDIT,
    });
    return editable ? listing : null;
  }

  const target = (id: string, name?: string) => ({ type: 'listing', id, name });

  router.get(
    '/review',
    route(true, async (req, res) => {
      const raw = req.query.cursor;
      const after = raw === undefined ? null : decodeCursor(raw);
      if (raw !== undefined && !after) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const page = await deps.db.listReviewQueue({
        limit: pageSize(req),
        after,
        graceMs: grace(req),
      });
      const authors = await deps.db.getListingAuthors(
        page.items.map((item) => item.listing.ownerId),
      );
      const me = caller(req)?.id;
      const { allowSelfApproval } = moderation(req);
      const items: TReviewQueueItem[] = page.items.map((item) => {
        const selfReview = authored(item.listing.ownerId, item.submittedBy, me);
        const approved = new Set<ListingCapability>(item.approvedCapabilities);
        const author = authors.get(item.listing.ownerId);
        return {
          versionId: item.versionId,
          version: item.version,
          createdAt: item.createdAt?.toISOString(),
          changelog: item.changelog,
          card: item.card,
          capabilities: item.capabilities,
          added: item.capabilities.filter((capability) => !approved.has(capability)),
          audience: item.audience,
          scanWarnings: item.scanWarnings,
          listing: {
            id: item.listing.id,
            kind: item.listing.kind,
            slug: item.listing.slug,
            state: item.listing.state as TReviewQueueItem['listing']['state'],
            reports: item.listing.reports,
            visibility: item.listing.visibility,
            promoted: item.listing.promoted,
          },
          author: author ? { id: item.listing.ownerId, name: author.name } : null,
          selfReview,
          ...(selfReview && !allowSelfApproval && { selfApprovalDisabled: true }),
        };
      });
      const body: TReviewQueuePage = { items, nextCursor: encodeCursor(page.next) };
      return res.json(body);
    }),
  );

  /** One version in full, so a reviewer reads what they approve; any review state. */
  router.get(
    '/versions/:versionId',
    route(true, async (req, res) => {
      const version = await deps.db.getVersionForReview(req.params.versionId);
      if (!version) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const body: TReviewVersion = {
        versionId: version.versionId,
        version: version.version,
        state: version.state as TReviewVersion['state'],
        createdAt: version.createdAt?.toISOString(),
        changelog: version.changelog,
        card: version.card,
        payload: version.payload,
        files: version.files.map(({ path, size }) => ({ path, size })),
        capabilities: version.capabilities,
        audience: version.audience,
        scanWarnings: version.scanWarnings,
        listing: {
          id: version.listing.id,
          kind: version.listing.kind,
          slug: version.listing.slug,
          state: version.listing.state as TReviewVersion['listing']['state'],
        },
      };
      return res.json(body);
    }),
  );

  /** One bundled file of a version, by its path in the version. */
  router.get(
    '/versions/:versionId/file',
    route(true, async (req, res) => {
      const path = req.query.path;
      if (typeof path !== 'string' || path.length === 0) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const version = await deps.db.getVersionForReview(req.params.versionId);
      const file = version?.files.find((entry) => entry.path === path);
      const content = file ? await deps.db.getListingBlob(file.sha256) : null;
      if (!file || content == null) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const body: TReviewFile = { path: file.path, content };
      return res.json(body);
    }),
  );

  /** Live listings users reported, most reported first. */
  router.get(
    '/reported',
    route(true, async (req, res) => {
      const raw = req.query.cursor;
      const after = raw === undefined ? null : decodeReportsCursor(raw);
      if (raw !== undefined && !after) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const page = await deps.db.listReportedListings({ limit: pageSize(req), after });
      const body: TReportedPage = {
        items: page.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          slug: item.slug,
          state: item.state as TReportedPage['items'][number]['state'],
          card: item.card,
          reports: item.reports,
          visibility: item.visibility,
          promoted: item.promoted,
        })),
        nextCursor: encodeCursor(page.next),
      };
      return res.json(body);
    }),
  );

  /** A listing's review history for its author (EDIT on the listing) or a moderator. */
  router.get(
    '/listings/:id/reviews',
    route(false, async (req, res) => {
      const listing = await manageable(req);
      if (!listing) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const rows = await deps.db.listListingReviews(listing._id.toString(), pageSize(req));
      /** An approval's optional notes are for moderators; the author reads the reasons for rejections. */
      const moderates = await isModerator(req);
      const body: TListingReview[] = rows.map((row) => ({
        versionId: row.versionId,
        version: row.version,
        state: row.state as TListingReview['state'],
        notes: moderates || row.state === 'rejected' ? row.notes : undefined,
        unshared: row.unshared,
        reviewedAt: row.reviewedAt?.toISOString(),
        createdAt: row.createdAt?.toISOString(),
      }));
      return res.json(body);
    }),
  );

  /** What reporters wrote about one listing, newest first. */
  router.get(
    '/listings/:id/reports',
    route(true, async (req, res) => {
      const raw = req.query.cursor;
      const after = raw === undefined ? null : decodeCursor(raw);
      if (raw !== undefined && !after) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const page = await deps.db.listListingReports({
        listingId: req.params.id,
        limit: pageSize(req),
        after,
      });
      const body: TListingReportPage = {
        items: page.items.map((row) => ({
          reason: row.reason as TListingReportPage['items'][number]['reason'],
          note: row.note,
          versionId: row.versionId,
          reportedAt: (row.updatedAt ?? row.createdAt)?.toISOString(),
        })),
        nextCursor: encodeCursor(page.next),
      };
      return res.json(body);
    }),
  );

  router.post(
    '/versions/:versionId/approve',
    route(true, async (req, res) => {
      const parsed = approveVersionRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const pending = await deps.db.getPendingVersion(req.params.versionId);
      if (!pending.ok) {
        return sendFailure(res, STATE_CODE[pending.code]);
      }
      const reviewerId = caller(req)?.id as string;
      const self = authored(pending.value.ownerId, pending.value.submittedBy, reviewerId);
      const config = getMarketplaceConfig((req as ServerRequest).config?.config?.marketplace);
      if (self && !config.moderation.allowSelfApproval) {
        return sendFailure(res, ModerationErrorCodes.SELF_APPROVAL_DISABLED);
      }
      const prepared = await runBeforeApprove(deps.beforeApprove, {
        listingId: pending.value.listingId,
        versionId: pending.value.versionId,
        kind: pending.value.kind,
      });
      if ('refused' in prepared) {
        return sendFailure(res, prepared.refused);
      }
      /** Inspection found capabilities the reviewer was not shown: record them for a fresh review. */
      const unreviewed = prepared.commit?.unreviewed ?? [];
      if (unreviewed.length > 0) {
        await deps.db.addListingVersionCapabilities(pending.value.versionId, [...unreviewed]);
        return sendFailure(res, ModerationErrorCodes.CAPABILITIES_CHANGED);
      }
      const { audience } = pending.value;
      const metadata: {
        versionId: string;
        activation?: Activation;
        audience?: ListingAudience;
        shared?: boolean;
      } = {
        versionId: pending.value.versionId,
        ...(audience && { audience }),
      };
      const done = await audited(
        req,
        res,
        {
          action: self ? 'marketplace.self_approve' : 'marketplace.approve',
          target: target(pending.value.listingId, pending.value.name),
          metadata,
        },
        async () => {
          const result = await deps.db.approveListingVersion({
            approvedTools: prepared.commit?.approvedTools,
            listingId: pending.value.listingId,
            versionId: pending.value.versionId,
            reviewerId,
            selfApproved: self,
            notes: parsed.data.notes,
            graceMs: grace(req),
          });
          if (!result.ok) {
            return { ok: false, code: result.code };
          }
          /** The approval stands either way; a failed commit leaves its activation to a queued job. */
          const activation = await runApprovalCommit(prepared.commit);
          if (activation === 'pending') {
            metadata.activation = activation;
          }
          if (audience === 'tenant') {
            metadata.shared = await deps.applyAudience(
              req as ServerRequest,
              pending.value.versionId,
            );
          }
          return { ok: true, value: activation };
        },
      );
      if (!done) {
        return undefined;
      }
      const activation = done.value;
      const { shared } = metadata;
      const body: TApproveVersionResponse = {
        ok: true,
        ...(activation === 'pending' && { activation }),
        ...(shared !== undefined && { shared }),
      };
      return res.json(body);
    }),
  );

  router.post(
    '/versions/:versionId/reject',
    route(true, async (req, res) => {
      const parsed = rejectVersionRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const pending = await deps.db.getPendingVersion(req.params.versionId);
      if (!pending.ok) {
        return sendFailure(res, STATE_CODE[pending.code]);
      }
      const done = await audited(
        req,
        res,
        {
          action: 'marketplace.reject',
          target: target(pending.value.listingId, pending.value.name),
          metadata: { versionId: pending.value.versionId },
        },
        () =>
          deps.db.rejectListingVersion({
            versionId: pending.value.versionId,
            reviewerId: caller(req)?.id as string,
            notes: parsed.data.notes,
            graceMs: grace(req),
            settleAttempts: moderation(req).settleAttempts,
          }),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  /** Whether the caller's role carries the Marketplace `PUBLISH` permission. */
  const canPublish = async (req: Request): Promise<boolean> => {
    const user = caller(req);
    return user
      ? checkAccess({
          req,
          user: user as unknown as IUser,
          permissionType: PermissionTypes.MARKETPLACE,
          permissions: [Permissions.PUBLISH],
          getRoleByName: deps.getRoleByName,
        })
      : false;
  };

  router.post(
    '/listings/:id/unlist',
    route(false, async (req, res) => {
      const listing = await manageable(req);
      if (!listing) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const result = await deps.db.setListingListed(listing._id.toString(), false, {
        userId: caller(req)?.id as string,
        moderator: await isModerator(req),
      });
      if (!result.ok) {
        return sendFailure(res, STATE_CODE[result.code]);
      }
      await emit(req as ServerRequest, {
        action: 'marketplace.unlist',
        target: target(listing._id.toString(), listing.card?.name),
        outcome: 'success',
      });
      return res.json({ ok: true });
    }),
  );

  /** Relisting publishes again: it needs `PUBLISH` (a moderator is exempt) and cannot undo a moderator's unlist. */
  router.post(
    '/listings/:id/relist',
    route(false, async (req, res) => {
      const listing = await manageable(req);
      if (!listing) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const moderator = await isModerator(req);
      if (!moderator && !(await canPublish(req))) {
        return sendFailure(res, ListingErrorCodes.FORBIDDEN);
      }
      const result = await deps.db.setListingListed(listing._id.toString(), true, {
        userId: caller(req)?.id as string,
        moderator,
      });
      if (!result.ok) {
        return sendFailure(res, STATE_CODE[result.code]);
      }
      await emit(req as ServerRequest, {
        action: 'marketplace.relist',
        target: target(listing._id.toString(), listing.card?.name),
        outcome: 'success',
      });
      return res.json({ ok: true });
    }),
  );

  router.post(
    '/listings/:id/restore',
    route(true, async (req, res) => {
      const id = req.params.id;
      const done = await audited(
        req,
        res,
        { action: 'marketplace.restore', target: target(id), severity: 'warning' },
        () => deps.db.restoreListing(id),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  /** Closes a listing's open reports without acting on the listing. */
  router.post(
    '/listings/:id/reports/dismiss',
    route(true, async (req, res) => {
      const id = req.params.id;
      const done = await audited(
        req,
        res,
        { action: 'marketplace.dismiss', target: target(id) },
        () => deps.db.dismissListingReports(id, moderation(req).reportRecountAttempts),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  router.post(
    '/listings/:id/promote',
    route(true, async (req, res) => {
      const parsed = promoteListingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const id = req.params.id;
      const done = await audited(
        req,
        res,
        {
          action: 'marketplace.promote',
          target: target(id),
          metadata: {
            rank: parsed.data.rank ?? 0,
            ...(parsed.data.versionId !== undefined && { versionId: parsed.data.versionId }),
          },
        },
        () =>
          deps.db.setListingPromotion(id, {
            promoted: true,
            rank: parsed.data.rank ?? 0,
            ...(parsed.data.versionId !== undefined && { versionId: parsed.data.versionId }),
          }),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  router.post(
    '/listings/:id/demote',
    route(true, async (req, res) => {
      const id = req.params.id;
      const done = await audited(
        req,
        res,
        { action: 'marketplace.demote', target: target(id) },
        () => deps.db.setListingPromotion(id, { promoted: false }),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  router.post(
    '/listings/:id/report',
    route(false, async (req, res) => {
      const parsed = reportListingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const user = caller(req);
      const listing = await deps.db.getListing(req.params.id);
      const visible =
        listing != null &&
        (listing.visibility === 'tenant' ||
          (await deps.checkPermission({
            userId: user?.id as string,
            role: user?.role,
            resourceType: ResourceType.LISTING,
            resourceId: listing._id.toString(),
            requiredPermission: PermissionBits.VIEW,
          })));
      if (!listing || !visible) {
        return sendFailure(res, ListingErrorCodes.NOT_FOUND);
      }
      const result = await deps.db.reportListing({
        listingId: listing._id.toString(),
        reporterId: user?.id as string,
        recountAttempts: moderation(req).reportRecountAttempts,
        reason: parsed.data.reason,
        note: parsed.data.note,
        ...(parsed.data.versionId !== undefined && { versionId: parsed.data.versionId }),
      });
      if (!result.ok) {
        return sendFailure(res, STATE_CODE[result.code]);
      }
      if (result.value.created) {
        await emit(req as ServerRequest, {
          action: 'marketplace.report',
          target: target(listing._id.toString(), listing.card?.name),
          metadata: { reason: parsed.data.reason },
        });
      }
      return res.json({ ok: true });
    }),
  );

  router.post(
    '/listings/:id/takedown',
    route(true, async (req, res) => {
      const parsed = takedownListingRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const id = req.params.id;
      const done = await audited(
        req,
        res,
        {
          action: 'marketplace.takedown',
          target: target(id),
          severity: 'warning',
          metadata: { disableCopies: parsed.data.disableCopies },
        },
        () =>
          deps.db.takedownListing({
            listingId: id,
            writeAttempts: getMarketplaceConfig((req as ServerRequest).config?.config?.marketplace)
              .takedown.writeAttempts,
            reason: parsed.data.reason,
            disableCopies: parsed.data.disableCopies,
          }),
      );
      return done ? res.json({ ok: true }) : undefined;
    }),
  );

  /** Takedowns still running or failed, most recent first. */
  router.get(
    '/jobs',
    route(true, async (req, res) => {
      const raw = req.query.cursor;
      const after = raw === undefined ? null : decodeJobsCursor(raw);
      if (raw !== undefined && !after) {
        return sendFailure(res, ListingErrorCodes.INVALID);
      }
      const page = await deps.db.listIncompleteJobs({ limit: pageSize(req), after });
      const body: TListingJobPage = {
        items: page.items.map((job) => ({
          id: job.id,
          type: job.type,
          state: job.state,
          disableCopies: job.disableCopies === true,
          steps: job.steps ?? [],
          attempts: job.attempts ?? 0,
          ...(job.lastError ? { lastError: job.lastError } : {}),
          ...(job.updatedAt ? { updatedAt: job.updatedAt.toISOString() } : {}),
          listing: job.listing,
        })),
        nextCursor: encodeCursor(page.next ? { id: page.next } : null),
      };
      return res.json(body);
    }),
  );

  router.get(
    '/listings/:id/jobs',
    route(true, async (req, res) => {
      const jobs = await deps.db.getListingJobs(req.params.id);
      const body: TListingJob[] = jobs.map((job) => ({
        type: job.type,
        state: job.state,
        disableCopies: job.disableCopies === true,
        steps: job.steps ?? [],
        attempts: job.attempts ?? 0,
        ...(job.lastError ? { lastError: job.lastError } : {}),
        ...(job.updatedAt ? { updatedAt: job.updatedAt.toISOString() } : {}),
      }));
      return res.json(body);
    }),
  );

  router.post(
    '/listings/:id/jobs/retry',
    route(true, async (req, res) => {
      const result = await deps.db.retryListingJob(req.params.id);
      return result.ok ? res.json({ ok: true }) : sendFailure(res, STATE_CODE[result.code]);
    }),
  );

  return router;
}
