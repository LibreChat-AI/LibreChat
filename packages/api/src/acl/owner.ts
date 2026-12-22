import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';

interface PrincipalEntry {
  type?: string;
  id?: unknown;
  accessRoleId?: string;
}

interface OwnerRefusal {
  error: string;
  code?: string;
  message: string;
}

/** The user whose own row a resource keeps, and the reply to a request that changes it. */
export interface FixedOwner {
  id: string;
  /** An update that keeps the owner on this role changes nothing. */
  keepRole?: string;
  refusal: OwnerRefusal;
}

const SHARED_LINK_OWNER_REFUSAL: OwnerRefusal = {
  error: 'Bad Request',
  message: 'Shared link owner permissions cannot be changed',
};

/** Whether an entry names the owner. An id is the same user in either letter case. */
export function changesOwner(
  entries: ReadonlyArray<PrincipalEntry | null | undefined>,
  owner: string,
  keepRole?: string,
): boolean {
  const id = owner.toLowerCase();
  return entries.some(
    (entry) =>
      entry?.type === PrincipalType.USER &&
      String(entry.id ?? '').toLowerCase() === id &&
      !(keepRole != null && entry.accessRoleId === keepRole),
  );
}

/**
 * The owner check on resolved principals, which answers the request when it refuses. An entry can
 * arrive without an id, so the check on the request body cannot tell whom it names.
 */
export function refuseOwnerChange(
  res: Response,
  owner: FixedOwner | undefined,
  updated: ReadonlyArray<PrincipalEntry>,
): boolean {
  if (!owner || !changesOwner(updated, owner.id, owner.keepRole)) {
    return false;
  }
  res.status(400).json(owner.refusal);
  return true;
}

type OwnerGuardRequest = Request & { fixedOwner?: FixedOwner };

export interface SharedLinkOwnerDeps {
  findSharedLinkById: (id: string) => Promise<{ user?: { toString(): string } | string } | null>;
}

/** Keeps a shared link's owner row, and passes the owner on for the check on resolved principals. */
export function createSharedLinkOwnerGuard({
  findSharedLinkById,
}: SharedLinkOwnerDeps): (
  req: OwnerGuardRequest,
  res: Response,
  next: NextFunction,
) => Promise<void> {
  return async (req, res, next) => {
    if (req.params.resourceType !== ResourceType.SHARED_LINK) {
      return next();
    }

    const updated: PrincipalEntry[] = Array.isArray(req.body?.updated) ? req.body.updated : [];
    const removed: PrincipalEntry[] = Array.isArray(req.body?.removed) ? req.body.removed : [];
    const grantsOwner = updated.some(
      (entry) => entry?.accessRoleId === AccessRoleIds.SHARED_LINK_OWNER,
    );
    const grantsPublicOwner = req.body?.publicAccessRoleId === AccessRoleIds.SHARED_LINK_OWNER;
    if (grantsOwner || grantsPublicOwner) {
      res.status(400).json(SHARED_LINK_OWNER_REFUSAL);
      return;
    }

    const entries = [...updated, ...removed];
    if (!entries.some((entry) => entry?.type === PrincipalType.USER)) {
      return next();
    }

    try {
      const link = await findSharedLinkById(String(req.params.resourceId));
      const owner = link?.user?.toString();
      if (owner) {
        if (changesOwner(entries, owner)) {
          res.status(400).json(SHARED_LINK_OWNER_REFUSAL);
          return;
        }
        req.fixedOwner = { id: owner, refusal: SHARED_LINK_OWNER_REFUSAL };
      }
    } catch (_error) {
      res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to validate shared link owner permissions',
      });
      return;
    }
    next();
  };
}
