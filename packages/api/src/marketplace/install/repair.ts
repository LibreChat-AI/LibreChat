import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  ListingErrorCodes,
  getMarketplaceConfig,
  isMarketplaceEnabled,
  LISTING_KIND_PERMISSION,
} from 'librechat-data-provider';
import type { ListingKind, TMarketplaceConfigInput } from 'librechat-data-provider';
import type { AppConfig, IRole, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { InstallServiceDeps, SettleContext, InstallCaller } from './service';
import type { DistributedLock } from '~/cache/lock';
import type { RepairRow, RepairDb } from './db';
import type { ListingReadDeps } from '../read';
import type { ServerRequest } from '~/types';
import { principalsOf, withInstallLock, installLockKey, createInstallService } from './service';
import { createInstallPermission } from './permission';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';

type Row = RepairRow;

export interface InstallRepairDeps {
  db: RepairDb & InstallServiceDeps['db'];
  installers: InstallServiceDeps['installers'];
  lock: DistributedLock;
  /** The live ACL check a dependency update makes on the user's copy, as the install route does. */
  checkPermission: InstallServiceDeps['checkPermission'];
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  /** The request an installer needs to write files for this user: their identity and config. `null` when the user no longer exists. */
  buildRequest: (row: Row) => Promise<ServerRequest | null>;
  /** Whether the row's user may still install this kind: the `MARKETPLACE.USE` and kind checks the routes make. */
  canInstall: (req: ServerRequest, kind: string) => Promise<boolean>;
  /** Whether the row's user is banned now, as the `checkBan` middleware the routes mount decides. */
  isBanned: (req: ServerRequest) => Promise<boolean>;
  /** Resolves the user's principals, so a listing or dependency shared with a group or role stays visible to the repair. */
  getUserPrincipals?: ListingReadDeps['getUserPrincipals'];
  /** A pending row this old has no request still working on it. */
  staleMs?: number;
  /** Attempts before a row that never finishes is marked `failed`. */
  maxAttempts?: number;
  intervalMs?: number;
  /** Exhausted rows handled per sweep; the rest wait for the next one. */
  exhaustedBatch?: number;
  /** Listings whose install count is recounted per sweep. */
  recountBatch?: number;
  recountAttempts?: number;
  visibilitySyncAttempts?: number;
  /** How long the repair holds a row's install lock; `marketplace.install.lockMs`. */
  lockMs?: number;
  /** Returns true once process shutdown has started, refusing new starts. */
  isShuttingDown?: () => boolean;
}

export interface InstallRepair {
  /** Repairs every stale pending install. Returns how many it ran. */
  runOnce: () => Promise<number>;
  start: () => void;
  stop: () => Promise<void>;
}

/**
 * The repair sweep. A `pending` row older than the bound either finishes (its copy exists) or
 * retries creation; after `maxAttempts` it is marked `failed`. Because the target id is
 * allocated before the copy, an interrupted install never leaves an untracked copy.
 */
export function createInstallRepair(deps: InstallRepairDeps): InstallRepair {
  /** Each dependency the repair installs is checked against the user's role, as the install route does. */
  const permission = createInstallPermission(deps.getRoleByName);
  const service = createInstallService({ ...deps, canInstall: permission });
  const defaults = getMarketplaceConfig().installRepair;
  const staleMs = deps.staleMs ?? defaults.staleMs;
  const maxAttempts = deps.maxAttempts ?? defaults.maxAttempts;
  const exhaustedBatch = deps.exhaustedBatch ?? defaults.exhaustedBatch;
  const recountBatch = deps.recountBatch ?? defaults.recountBatch;
  let timer: NodeJS.Timeout | undefined;
  const inFlight = new Set<Promise<unknown>>();
  let stopped = false;

  function track<T>(work: () => Promise<T>): Promise<T> {
    const promise = work();
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
    return promise;
  }

  /** The user, principals and reviewed dependency versions a repair or a resumed update acts with. */
  const settleBaseOf = (
    row: Row,
    req: ServerRequest,
    kind: ListingKind,
  ): SettleContext & InstallCaller => ({
    config: getMarketplaceConfig(req.config?.config?.marketplace),
    req,
    kind,
    listingId: row.listingId,
    user: { id: row.userId, name: req.user?.name, tenantId: row.tenantId },
    principals: deps.getUserPrincipals
      ? principalsOf(deps.getUserPrincipals, {
          id: row.userId,
          role: req.user?.role,
          idOnTheSource: (req.user as { idOnTheSource?: string } | undefined)?.idOnTheSource,
        })
      : async () => [],
    /** The dependency versions the user was shown, so a repair never installs a later one. */
    ...(row.dependencies && {
      dependencies: Object.fromEntries(
        row.dependencies.map(({ listingId, versionId }) => [listingId, versionId]),
      ),
    }),
  });

  async function repair(row: Row, held: () => boolean): Promise<void> {
    const [listing, version] = await Promise.all([
      deps.db.getListing(row.listingId),
      deps.db.getListingVersion(row.listingId, row.versionId),
    ]);
    if (!listing || !version) {
      return;
    }
    /** A taken-down listing never finishes: the copy an in-flight install made goes, and the row fails now. */
    if (listing.state === 'removed') {
      await exhaust(row, ListingErrorCodes.REMOVED, held);
      return;
    }
    const req = await deps.buildRequest(row);
    /** A deleted account gets no copy: the row fails instead of building a request for it. */
    if (!req) {
      await exhaust(row, ListingErrorCodes.FORBIDDEN, held);
      return;
    }
    /** The routes' gates, read for the row's user now: the marketplace switch, bans, and the listing's published state and visibility. */
    if (!isMarketplaceEnabled(req.config?.config) || (await deps.isBanned(req))) {
      return;
    }
    /** An account being erased writes nothing: ordinary requests are refused for it the same way. */
    if (req.user?.agentTriggerDeletionStartedAt != null) {
      return;
    }
    const visible = await deps.db.getInstallableListing(row.listingId, {
      userId: row.userId,
      principals: deps.getUserPrincipals
        ? principalsOf(deps.getUserPrincipals, {
            id: row.userId,
            role: req.user?.role,
            idOnTheSource: (req.user as { idOnTheSource?: string } | undefined)?.idOnTheSource,
          })
        : async () => [],
    });
    if (!visible.ok) {
      return;
    }
    /** The kinds switch is read from the config the row's user resolves to, as the install route reads it; a row of a kind turned off meanwhile runs out its attempts and fails. */
    const base = settleBaseOf(row, req, listing.kind);
    if (!base.config.kinds.includes(listing.kind)) {
      return;
    }
    /** Marketplace access or the kind may have been lost since the request began: the copy is not made, and the row fails. */
    if (!(await deps.canInstall(req, listing.kind))) {
      /** The row says which was lost, the kind right or the marketplace, so the dialog can too. */
      const kind = await permission(req, listing.kind);
      await exhaust(
        row,
        kind ? ListingErrorCodes.FORBIDDEN : ListingErrorCodes.KIND_FORBIDDEN,
        held,
      );
      return;
    }
    const denied = await service.refusedDependency(base, version);
    if (denied) {
      await exhaust(row, ListingErrorCodes.KIND_FORBIDDEN, held, denied);
      return;
    }
    await service.settle(
      base,
      row,
      {
        id: version._id.toString(),
        version: version.version,
        payload: version.payload,
        files: (version.files ?? []).map(({ path, sha256 }) => ({ path, sha256 })),
      },
      held,
    );
  }

  /** Finishes an update whose worker stopped part way: the same gates as a repair, then the version it recorded. */
  async function resume(row: Row, held: () => boolean): Promise<void> {
    const versionId = row.updating?.versionId;
    if (!versionId || (row.state !== 'active' && row.state !== 'needs_auth')) {
      return;
    }
    const [listing, version, req] = await Promise.all([
      deps.db.getListing(row.listingId),
      deps.db.getListingVersion(row.listingId, versionId),
      deps.buildRequest(row),
    ]);
    if (!listing || listing.state === 'removed' || !version || !req) {
      return;
    }
    if (
      !isMarketplaceEnabled(req.config?.config) ||
      req.user?.agentTriggerDeletionStartedAt != null ||
      (await deps.isBanned(req))
    ) {
      return;
    }
    /** The update route's gates: the kinds switch and a listing the user may still install from. */
    const base = settleBaseOf(row, req, listing.kind);
    if (!base.config.kinds.includes(listing.kind)) {
      return;
    }
    const visible = await deps.db.getInstallableListing(
      row.listingId,
      {
        userId: row.userId,
        principals: deps.getUserPrincipals
          ? principalsOf(deps.getUserPrincipals, {
              id: row.userId,
              role: req.user?.role,
              idOnTheSource: (req.user as { idOnTheSource?: string } | undefined)?.idOnTheSource,
            })
          : async () => [],
      },
      { metadata: true },
    );
    if (!visible.ok || !(await deps.canInstall(req, listing.kind))) {
      return;
    }
    /** Preserve the incomplete update until its dependencies can be installed again. */
    if (await service.refusedDependency(base, version)) {
      return;
    }
    const outcome = await service.resume(
      base,
      row,
      {
        id: version._id.toString(),
        version: version.version,
        payload: version.payload,
        files: (version.files ?? []).map(({ path, sha256 }) => ({ path, sha256 })),
      },
      held,
    );
    if (!outcome.ok) {
      logger.warn('[marketplace] install update resume incomplete', { code: outcome.code });
    }
  }

  /** Runs `work` under the install's lock; a row someone else is working on is skipped, and `busy` runs. */
  const exclusive = (
    row: Row,
    work: (held: () => boolean) => Promise<void>,
    busy: () => Promise<void> = async () => undefined,
  ): Promise<void> =>
    withInstallLock(
      deps.lock,
      installLockKey({ id: row.userId, tenantId: row.tenantId }, row.listingId),
      work,
      busy,
      deps.lockMs,
    );

  /** A row out of attempts fails, and the copy an attempt may have left goes first. */
  /**
   * Fails a stale row and removes its partial copy. A worker whose install lease lapsed writes
   * nothing more, and the state write only applies while the row still points at this copy.
   */
  async function exhaust(
    row: Row,
    code: string = 'install_attempts_exhausted',
    held: () => boolean = () => true,
    kind?: ListingKind,
  ): Promise<void> {
    const listing = await deps.db.getListing(row.listingId);
    const installer = listing && deps.installers.get(listing.kind);
    if (!held()) {
      return;
    }
    const target = { targetId: row.targetId, userId: row.userId, listingId: row.listingId };
    /** A shared target's grant is revoked even when already gone: a retry after a failed fence still runs it. */
    const present = installer && !installer.sharedTarget && (await installer.exists(target));
    const permitted = (requiredPermission: number) =>
      deps.checkPermission({
        userId: row.userId,
        resourceId: row.targetId,
        resourceType: row.targetType,
        requiredPermission,
      });
    const removable =
      present &&
      ((!row.grantVersion && !(await permitted(PermissionBits.VIEW))) ||
        (await permitted(PermissionBits.DELETE)));
    if (
      installer &&
      (installer.sharedTarget || removable || (!present && installer.removeWhenMissing))
    ) {
      /** The lease can lapse during the existence check: a successor's finished copy is not ours to remove. */
      if (!held()) {
        return;
      }
      await installer.remove(target);
    }
    /** The abandoned install lets go of the skills it switched on, as an uninstall does. */
    if (installer?.release) {
      const removed = !(await installer.exists(target));
      if (!held()) {
        return;
      }
      await installer.release({ ...target, installId: row._id }, removed);
    }
    if (!held()) {
      return;
    }
    await deps.db.setInstallState({
      id: row._id,
      state: 'failed',
      from: ['pending'],
      fromTargetId: row.targetId,
      error: { code, kind },
    });
  }

  /** Updates that stopped between their first write and the version move, a bounded batch per sweep. */
  async function resumeUpdates(): Promise<number> {
    let resumed = 0;
    for (; resumed < exhaustedBatch; resumed += 1) {
      if (stopped) {
        break;
      }
      const row = await runAsSystem(() =>
        deps.db.claimStaleUpdate({ before: new Date(Date.now() - staleMs) }),
      );
      if (!row) {
        break;
      }
      try {
        await tenantStorage.run({ tenantId: row.tenantId }, () =>
          exclusive(row, async (held) => {
            const current = await deps.db.getInstall(row.userId, row.listingId);
            if (current?.updating) {
              await resume(current, held);
            }
          }),
        );
      } catch (error) {
        logger.warn('[marketplace] install update resume failed', getSafeErrorMetadata(error));
      }
    }
    return resumed;
  }

  function runOnce(): Promise<number> {
    if (stopped) {
      return Promise.resolve(0);
    }
    return track(async () => {
      let handled = 0;
      /** Install counts marked by request-path transitions are settled here, a bounded page per sweep. */
      /** A marker younger than the install lock may belong to a transition whose row write is still to come. */
      const settled = new Date(Date.now() - (deps.lockMs ?? getMarketplaceConfig().install.lockMs));
      await runAsSystem(() =>
        deps.db.recountDirtyInstalls(
          recountBatch,
          settled,
          deps.recountAttempts ?? defaults.recountAttempts,
        ),
      ).catch((error) =>
        logger.warn('[marketplace] install recount failed', getSafeErrorMetadata(error)),
      );
      if (stopped) {
        return handled;
      }
      await runAsSystem(() =>
        deps.db.repairListingVisibility(recountBatch, deps.visibilitySyncAttempts),
      ).catch((error) =>
        logger.warn('[marketplace] listing visibility repair failed', getSafeErrorMetadata(error)),
      );
      if (stopped) {
        return handled;
      }
      const exhausted = await runAsSystem(() =>
        deps.db.listExhaustedInstalls({
          before: new Date(Date.now() - staleMs),
          maxAttempts,
          limit: exhaustedBatch,
        }),
      );
      for (const row of exhausted) {
        if (stopped) {
          return handled;
        }
        try {
          await tenantStorage.run({ tenantId: row.tenantId }, () =>
            exclusive(row, async (held) => {
              const current = await deps.db.getInstall(row.userId, row.listingId);
              if (current?.state === 'pending' && (current.attempts ?? 0) >= maxAttempts) {
                await exhaust(current, undefined, held);
              }
            }),
          );
        } catch (error) {
          logger.warn('[marketplace] install repair failed', getSafeErrorMetadata(error));
          /** The row keeps its old `updatedAt` otherwise, and the oldest-first sweep would pick it again forever. */
          await runAsSystem(() => deps.db.touchInstall(row._id)).catch(() => undefined);
        }
      }
      for (;;) {
        if (stopped) {
          return handled;
        }
        const row = await runAsSystem(() =>
          deps.db.claimStaleInstall({ before: new Date(Date.now() - staleMs), maxAttempts }),
        );
        if (!row) {
          return handled + (await resumeUpdates());
        }
        handled += 1;
        try {
          await tenantStorage.run({ tenantId: row.tenantId }, () =>
            exclusive(
              row,
              async (held) => {
                const current = await deps.db.getInstall(row.userId, row.listingId);
                if (current?.state === 'pending') {
                  await repair(current, held);
                }
              },
              () =>
                /** Nothing ran, so the claim must not use up one of the row's attempts. */
                deps.db.releaseInstallAttempt(row._id),
            ),
          );
        } catch (error) {
          logger.warn('[marketplace] install repair failed', getSafeErrorMetadata(error));
        }
      }
    });
  }

  function tick(): void {
    if (stopped || inFlight.size > 0) {
      return;
    }
    void runOnce().catch((error: unknown) => {
      logger.error('[marketplace] install repair sweep failed', getSafeErrorMetadata(error));
    });
  }

  return {
    runOnce,
    start() {
      if (stopped || timer != null || deps.isShuttingDown?.()) {
        return;
      }
      timer = setInterval(tick, deps.intervalMs ?? defaults.intervalMs);
      timer.unref?.();
      tick();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer != null) {
        clearInterval(timer);
        timer = undefined;
      }
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };
}

/** Starts the repair sweep when Marketplace v2 is on, and nothing otherwise. */
export function startInstallRepair(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: InstallRepairDeps,
): InstallRepair | null {
  if (!isMarketplaceEnabled(config) || deps.isShuttingDown?.()) {
    return null;
  }
  const marketplace = getMarketplaceConfig(config?.marketplace);
  const { staleMs, maxAttempts, intervalMs, exhaustedBatch, recountBatch } =
    marketplace.installRepair;
  const repair = createInstallRepair({
    staleMs,
    maxAttempts,
    intervalMs,
    exhaustedBatch,
    recountBatch,
    recountAttempts: marketplace.installRepair.recountAttempts,
    visibilitySyncAttempts: marketplace.visibilitySyncAttempts,
    lockMs: marketplace.install.lockMs,
    ...deps,
  });
  repair.start();
  return repair;
}

/** Runs the ban middleware the routes mount against a request built from a stored row. */
export function createInstallBanCheck(
  checkBan: (req: Request, res: Response, next: (error?: unknown) => void) => unknown,
): InstallRepairDeps['isBanned'] {
  return (req) =>
    new Promise<boolean>((resolve, reject) => {
      const res = { status: () => res, json: () => resolve(true) } as unknown as Response;
      const request = { ...req, headers: {}, method: 'POST' } as unknown as Request;
      Promise.resolve(
        checkBan(request, res, (error) => (error ? reject(error) : resolve(false))),
      ).catch(reject);
    });
}

/** The install routes' access checks, for a request built from a stored row. */
export function createInstallAccessCheck(
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>,
): InstallRepairDeps['canInstall'] {
  return async (req, kind) => {
    const params = { req: req as unknown as Request, user: req.user as IUser, getRoleByName };
    const [marketplace, copy] = await Promise.all([
      checkAccess({
        ...params,
        permissionType: PermissionTypes.MARKETPLACE,
        permissions: [Permissions.USE],
      }),
      checkAccess({
        ...params,
        permissionType: LISTING_KIND_PERMISSION[kind as keyof typeof LISTING_KIND_PERMISSION],
        permissions: [Permissions.USE, Permissions.CREATE],
      }),
    ]);
    return marketplace && copy;
  };
}

/**
 * Builds the request an installer writes files under for a stored row: the user's identity and
 * the config their role resolves to, as a request would have carried them.
 */
export function createInstallRequestBuilder(deps: {
  getAppConfig: (options: {
    role?: string;
    userId?: string;
    tenantId?: string;
  }) => Promise<AppConfig>;
  getUserById: (
    id: string,
    select: string,
  ) => Promise<{
    role?: string;
    name?: string;
    username?: string;
    idOnTheSource?: string;
    agentTriggerDeletionStartedAt?: Date;
  } | null>;
}): InstallRepairDeps['buildRequest'] {
  return async (row) => {
    const id = row.userId.toString();
    const user = await deps.getUserById(
      id,
      'role name username idOnTheSource +agentTriggerDeletionStartedAt',
    );
    if (!user) {
      return null;
    }
    const config = await deps.getAppConfig({
      role: user.role,
      userId: id,
      tenantId: row.tenantId,
    });
    return {
      user: {
        id,
        _id: id,
        role: user?.role,
        idOnTheSource: user.idOnTheSource,
        name: user.name ?? user.username,
        tenantId: row.tenantId,
        agentTriggerDeletionStartedAt: user.agentTriggerDeletionStartedAt,
      },
      config,
    } as unknown as ServerRequest;
  };
}
