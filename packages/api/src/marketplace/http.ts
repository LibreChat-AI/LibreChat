import { logger } from '@librechat/data-schemas';
import {
  isMarketplaceEnabled,
  ListingErrorCodes,
  ModerationErrorCodes,
  ListingCursorErrorCodes,
} from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import { getSafeErrorMetadata } from '~/utils/errors';

/** The caller as the marketplace routes read it from `req.user`. */
export interface MarketplaceUser {
  id: string;
  role: string;
  tenantId?: string;
  idOnTheSource?: string | null;
}

/** A request after authentication and the app config middleware. */
export type MarketplaceRequest = Request & {
  user?: MarketplaceUser;
  config?: { filters?: unknown; config?: { marketplace?: TMarketplaceConfigInput } };
};

/** The status each stable marketplace code answers with. Unlisted codes answer 400. */
const STATUS: Record<string, number> = {
  [ListingErrorCodes.NOT_FOUND]: 404,
  [ListingErrorCodes.DISABLED]: 404,
  [ListingErrorCodes.FORBIDDEN]: 403,
  [ListingErrorCodes.KIND_DISABLED]: 403,
  [ListingErrorCodes.KIND_FORBIDDEN]: 403,
  [ListingErrorCodes.INVALID]: 400,
  [ListingErrorCodes.NAME_RESERVED]: 400,
  [ListingErrorCodes.FIELD_UNSUPPORTED]: 400,
  [ListingErrorCodes.ALREADY_LISTED]: 409,
  [ListingErrorCodes.INSTALL_CONFLICT]: 409,
  [ListingErrorCodes.VERSION_CHANGED]: 409,
  [ListingErrorCodes.REMOVED]: 409,
  [ListingErrorCodes.SOURCE_UNAVAILABLE]: 409,
  [ListingErrorCodes.WARNINGS_UNACKNOWLEDGED]: 409,
  [ListingErrorCodes.PREVIEW_CHANGED]: 409,
  [ListingErrorCodes.SECRET_DETECTED]: 422,
  [ListingErrorCodes.CONTENT_BLOCKED]: 422,
  [ListingErrorCodes.BINARY_FILE]: 422,
  [ListingErrorCodes.FILE_TOO_LARGE]: 422,
  [ListingErrorCodes.VERSION_TOO_LARGE]: 422,
  [ListingErrorCodes.LIMIT_REACHED]: 429,
  [ListingErrorCodes.BASELINE_MISSING]: 500,
  [ListingErrorCodes.SERVER_UNAVAILABLE]: 409,
  [ListingErrorCodes.CATALOG_REQUIRED]: 409,
  [ListingErrorCodes.HOST_UNRESOLVED]: 422,
  [ListingErrorCodes.TRANSPORT_UNSUPPORTED]: 422,
  [ModerationErrorCodes.NOT_PENDING]: 409,
  [ModerationErrorCodes.INVALID_STATE]: 409,
  [ModerationErrorCodes.SELF_APPROVAL_DISABLED]: 403,
  [ModerationErrorCodes.AUDIT_FAILED]: 500,
  [ModerationErrorCodes.CAPABILITIES_CHANGED]: 409,
  [ListingCursorErrorCodes.ORDERING_MISMATCH]: 409,
  [ListingCursorErrorCodes.INVALID]: 400,
};

/** Sends a failure as its status and `{ code }` plus any extra fields; never an error message. */
export function sendFailure(
  res: Response,
  code: string,
  extra: Record<string, unknown> = {},
): Response {
  return res.status(STATUS[code] ?? 400).json({ code, ...extra });
}

/**
 * Every marketplace route answers 404 `LISTING_DISABLED` unless `marketplace.enabled` is true in
 * the resolved config. Mount it before any other check so a disabled marketplace reveals nothing.
 */
export function requireMarketplaceEnabled(req: Request, res: Response, next: NextFunction): void {
  if (isMarketplaceEnabled((req as MarketplaceRequest).config?.config)) {
    return next();
  }
  sendFailure(res, ListingErrorCodes.DISABLED);
}

/**
 * Wraps a role lookup for `generateCheckAccess`, which echoes `error.message` to the client: a
 * failure is logged with safe metadata and rethrown as a fixed message.
 */
export function safeRoleLookup<T>(
  getRoleByName: (name: string) => Promise<T>,
): (name: string) => Promise<T> {
  return async (name: string): Promise<T> => {
    try {
      return await getRoleByName(name);
    } catch (error) {
      logger.error('[marketplace] Role lookup failed', { ...getSafeErrorMetadata(error) });
      throw new Error('Role lookup failed');
    }
  };
}
