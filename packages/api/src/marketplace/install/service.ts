import { Types } from 'mongoose';
import { logger, COUNTED_INSTALL_STATES } from '@librechat/data-schemas';
import { ListingErrorCodes, PermissionBits, getMarketplaceConfig } from 'librechat-data-provider';
import type {
  ListingKind,
  UninstallCopy,
  ListingErrorCode,
  TListingInstall,
  TMarketplaceConfig,
  TListingRequirement,
} from 'librechat-data-provider';
import type {
  InstallOutcome,
  InstallContext,
  InstallerRegistry,
  DependencyResult,
  MarketplaceInstaller,
} from './types';
import type { InstallDb, InstallRow, InstallPrincipal, InstallableVersion } from './db';
import type { PermissionParams } from '../publish/service';
import type { DistributedLock } from '~/cache/lock';
import type { ListingReadDeps } from '../read';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { mapWithConcurrency } from '~/utils/promise';
import { resolveSkillActive } from '~/agents/skills';
import { InstallPendingError } from './types';

/** An install row with plain string ids. */
export type Row = InstallRow;

export interface InstallServiceDeps {
  db: InstallDb;
  installers: InstallerRegistry;
  lock: DistributedLock;
  /** Whether the user holds all of `requiredPermission` on a resource. */
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  /** Whether the user's role holds the kind's `USE` and `CREATE`. */
  canInstall: (req: ServerRequest, kind: string) => Promise<boolean>;
}

export interface InstallCaller {
  req: ServerRequest;
  user: { id: string; name?: string; tenantId?: string };
  principals: () => Promise<InstallPrincipal[]>;
  config: TMarketplaceConfig;
}

/** The caller's principals for the visibility of a listing, resolved when first needed. */
export const principalsOf =
  (
    getUserPrincipals: ListingReadDeps['getUserPrincipals'],
    user: { id: string; role?: string; idOnTheSource?: string | null },
  ): InstallCaller['principals'] =>
  async () =>
    (
      await getUserPrincipals({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      })
    ).map(({ principalType, principalId }) => ({
      principalType,
      principalId: principalId == null ? undefined : String(principalId),
    }));

export type InstallResult =
  | { ok: true; value: TListingInstall; joined?: boolean }
  | { ok: false; error: { code: ListingErrorCode; kind?: ListingKind } };

/** Default for `marketplace.install.lockMs`. */
export const INSTALL_LOCK_MS = 60_000;
/** The lock one user's install of one listing runs under, shared by requests and the repair sweep. */
export const installLockKey = (user: { id: string; tenantId?: string }, listingId: string) =>
  `marketplace:install:${user.tenantId ?? ''}:${user.id}:${listingId.toLowerCase()}`;
/**
 * Runs `work` under the (user, listing) lock; a second run in flight gets `busy`. Installs and
 * updates write files and can outlive the lock's expiry, so it is renewed while they run.
 */
export async function withInstallLock<T>(
  lock: DistributedLock,
  key: string,
  work: (held: () => boolean) => Promise<T>,
  busy: () => Promise<T>,
  lockMs: number = INSTALL_LOCK_MS,
): Promise<T> {
  const requested = Date.now();
  const token = await lock.acquire(key, lockMs);
  if (!token) {
    return busy();
  }
  /** Set once a renewal reports the lease gone: `work` stops writing, as the lock's new owner may be. */
  let lost = false;
  /** Until when a renewal confirmed the lock; a renewal still hanging past it cannot extend it. */
  let confirmed = requested + lockMs;
  const heartbeat = setInterval(
    () => {
      const started = Date.now();
      lock
        .extend(key, token, lockMs)
        .then((extended) => {
          lost ||= extended === false;
          if (extended !== false) {
            confirmed = Math.max(confirmed, started + lockMs);
          }
        })
        .catch((error) => {
          /** A renewal that could not be confirmed fails closed: the lease may be gone. */
          lost = true;
          logger.warn('[marketplace] install lock renewal failed', getSafeErrorMetadata(error));
        });
    },
    Math.floor(lockMs / 3),
  );
  heartbeat.unref?.();
  try {
    return await work(() => !lost && Date.now() <= confirmed);
  } finally {
    clearInterval(heartbeat);
    await lock.release(key, token).catch(() => false);
  }
}
const fail = (code: ListingErrorCode, kind?: ListingKind) =>
  ({ ok: false, error: { code, ...(kind && { kind }) } }) as const;
const counted = (state: string): boolean =>
  (COUNTED_INSTALL_STATES as readonly string[]).includes(state);
const KEPT_STATES = ['orphaned', 'disabled'];

/** What the client sees of an install row. */
export function toInstall(row: Row, version?: number, latest?: number): TListingInstall {
  const installed = row.state !== 'failed' && row.state !== 'pending';
  return {
    installed,
    state: row.state,
    targetId: row.targetId,
    ...(version !== undefined && { version }),
    ...(row.error && { error: { code: row.error.code, kind: row.error.kind } }),
    ...(row.updating && installed && { updateIncomplete: true }),
    ...(latest !== undefined && { latestVersion: latest }),
    updateAvailable:
      installed &&
      !KEPT_STATES.includes(row.state) &&
      version !== undefined &&
      latest !== undefined &&
      latest > version,
  };
}

/** The caller's side of an install context: the request, the user, the listing and its kind. */
export type SettleContext = Omit<InstallContext, 'targetId' | 'version' | 'installDependency'> & {
  kind: string;
  /** The user's principals, for the visibility of a dependency; none means tenant-visible only. */
  principals?: InstallCaller['principals'];
  /** The version id each dependency was reviewed at, by listing id; one missing here resolves to the latest. */
  dependencies?: Record<string, string>;
};

export interface InstallService {
  /** `reviewed` is the version id the user saw; any other resolved version fails and changes nothing. */
  install: (
    caller: InstallCaller,
    listingId: string,
    key: string,
    reviewed?: string,
    dependencies?: Record<string, string>,
  ) => Promise<InstallResult>;
  update: (
    caller: InstallCaller,
    listingId: string,
    reviewed?: string,
    dependencies?: Record<string, string>,
  ) => Promise<InstallResult>;
  status: (caller: InstallCaller, listingId: string) => Promise<TListingInstall>;
  uninstall: (
    caller: InstallCaller,
    listingId: string,
    options: { deleteCopy: boolean; targetId?: string },
  ) => Promise<
    { ok: true; copy: UninstallCopy } | { ok: false; error: { code: ListingErrorCode } }
  >;
  /** The right missing from an otherwise installable dependency of this approved version. */
  refusedDependency: (
    caller: InstallCaller,
    version: InstallableVersion,
  ) => Promise<ListingKind | undefined>;
  /** Runs one stored install row through the state machine; the repair sweep calls it. */
  settle: (
    context: SettleContext,
    row: Row,
    version: InstallContext['version'],
    /** Whether the caller still holds the install lock; a lost lease stops the writes. */
    held?: () => boolean,
  ) => Promise<Row['state']>;
  /** Repeats an update that stopped part way, for the repair sweep; the row moves to `version` when it lands. */
  resume: (
    context: SettleContext,
    row: Row,
    version: InstallContext['version'],
    held: () => boolean,
  ) => Promise<{ ok: true } | { ok: false; code: ListingErrorCode }>;
}

/** Dependency failures that pass on their own, so the agent waits for the repair sweep instead of going without. */
const RETRYABLE = new Set<string>([
  ListingErrorCodes.INSTALL_CONFLICT,
  ListingErrorCodes.SERVER_UNAVAILABLE,
]);

export function createInstallService(deps: InstallServiceDeps): InstallService {
  const { db } = deps;

  /**
   * The state machine: make the copy under the row's pre-allocated id (the installer finishes
   * whatever an earlier attempt left), then `active`. A coded failure marks the row `failed` and
   * removes the copy when this attempt was the one that started it.
   */
  async function settle(
    base: SettleContext,
    row: Row,
    version: InstallContext['version'],
    held: () => boolean = () => true,
  ): Promise<Row['state']> {
    const installer = deps.installers.get(base.kind) as MarketplaceInstaller;
    let targetId = row.targetId;
    if (KEPT_STATES.includes(row.state)) {
      return row.state;
    }
    const target = { targetId, userId: base.user.id, listingId: row.listingId.toString() };
    const present = await installer.exists(target);
    if (present && row.state !== 'pending') {
      return row.state;
    }
    let current = row.state;
    if (!present && current !== 'pending') {
      /**
       * A deleted copy is rebuilt as a pending install, so a stop part way is retried or repaired
       * whole. It gets a new copy id: a soft-deleted skill still holds the old one.
       */
      /** The existence lookup can outlast the lease: a successor's finished copy is not ours to replace. */
      if (!held()) {
        return current;
      }
      const fresh = new Types.ObjectId().toString();
      /** The count is marked before the row leaves the counted states; the repair sweep settles it. */
      if (counted(current)) {
        await db.markInstallsDirty(row.listingId);
      }
      const moved = await db.setInstallState({
        id: row._id,
        state: 'pending',
        from: [current],
        fromTargetId: row.targetId,
        targetId: fresh,
        attempts: 1,
        /** The durable record names what this rebuild installs, so a repair finishes the same copy. */
        versionId: version.id,
        dependencies: base.dependencies ?? null,
      });
      /** A successor that already rebuilt or finished this row owns it now: report its state. */
      if (!moved) {
        return (await db.getInstall(row.userId, row.listingId))?.state ?? current;
      }
      current = 'pending';
      targetId = fresh;
      /** Everything below, the failure cleanup included, works on the copy made under the new id. */
      target.targetId = fresh;
    }
    const copy = present && !installer.sharedTarget;
    const permitted = (requiredPermission: number) =>
      deps.checkPermission({
        userId: base.user.id,
        role: base.req.user?.role,
        resourceType: row.targetType,
        resourceId: targetId,
        requiredPermission,
      });
    const visible = copy && (await permitted(PermissionBits.VIEW));
    const recorded = targetId === row.targetId && row.grantVersion != null;
    let granted = recorded || visible;
    // A grant can be downgraded or removed between copy creation and settlement.
    // Prompt ownership is the final write, so a viewer can keep the finished version.
    const finished = visible && installer.kind === 'prompt' && row.grantVersion === version.id;
    if (granted && !finished && (!visible || !(await permitted(PermissionBits.EDIT)))) {
      if (!held()) {
        return current;
      }
      await db.setInstallState({
        id: row._id,
        state: 'failed',
        from: ['pending'],
        fromTargetId: targetId,
        error: { code: ListingErrorCodes.FORBIDDEN },
      });
      return 'failed';
    }
    const context: InstallContext = {
      ...base,
      // Only a recorded grant or an explicit ACL change covers both agent owner roles.
      granted: installer.kind === 'agent' ? recorded : granted,
      withGrant: (write) =>
        db.withInstallGrant(targetId, async (fence) => {
          // Dependency resolution can outlast an explicit permission change.
          const latest = await db.getInstall(row.userId, row.listingId);
          if (
            latest?._id !== row._id ||
            latest.targetId !== targetId ||
            latest.versionId !== version.id ||
            latest.state !== 'pending' ||
            latest.grantVersion != null
          ) {
            throw new InstallPendingError('install changed before grant');
          }
          await fence();
          await write();
        }),
      recordGrant: async () => {
        granted = true;
        if (!(await db.recordInstallGrant(row._id, targetId, version.id))) {
          throw new InstallPendingError('install moved during grant');
        }
      },
      targetId,
      version,
      /** Dependencies are claimed for the copy this attempt makes, a rebuild's new id included. */
      installDependency: (listingId, minVersion) =>
        dependency(base, { ...row, targetId }, listingId, minVersion),
      held,
    };
    /**
     * The lease is checked before and after the installer runs. Its writes land on this row's own
     * target id, so a worker that loses the lease mid-create only repeats work the new owner redoes.
     */
    if (!held()) {
      return current;
    }
    let created: Awaited<ReturnType<typeof installer.create>>;
    try {
      created = finished ? { ok: true } : await installer.create(context);
    } catch (error) {
      /** Not an outcome: the row stays as it is and the repair sweep tries again. */
      if (error instanceof InstallPendingError) {
        return current;
      }
      throw error;
    }
    /** A worker whose lease lapsed stops here: the lock's new owner settles the row. */
    if (!held()) {
      return current;
    }
    /** A takedown that landed while the copy was being made must not leave a usable copy. */
    const outcome: InstallOutcome =
      created.ok && (await db.getListing(row.listingId, { primary: true }))?.state === 'removed'
        ? ({ ok: false, code: ListingErrorCodes.REMOVED } as const)
        : created;
    const from = [current];
    if (!outcome.ok) {
      if (!present || current === 'pending') {
        /** A copy that cannot be removed leaves the row `pending`, so the repair sweep retries the cleanup. */
        const cleaned = await Promise.resolve()
          .then(async () => {
            /** A worker whose lease lapsed removes nothing: the copy may be a successor's now. */
            if (!held()) {
              return false;
            }
            /**
             * The abandoned install lets go of the skills it switched on, as an uninstall does. It
             * runs before the copy goes, so a failure leaves the copy and its install row for the retry.
             */
            if (granted && !(await permitted(PermissionBits.DELETE))) {
              return true;
            }
            if (installer.release) {
              await installer.release({ ...target, installId: row._id }, true);
              if (!held()) {
                return false;
              }
            }
            /** A shared grant is revoked even when already gone: revoking also fences caches and connections. */
            if (
              installer.sharedTarget ||
              installer.removeWhenMissing ||
              (await installer.exists(target))
            ) {
              /** The lease can lapse during the existence read, so it is checked again here. */
              if (!held()) {
                return false;
              }
              await installer.remove(target);
            }
            return true;
          })
          .catch((error) => {
            logger.warn('[marketplace] install cleanup failed', getSafeErrorMetadata(error));
            return false;
          });
        if (!cleaned) {
          return current;
        }
      }
      /** The cleanup can outlast the lease; the write then also applies only to this attempt's copy. */
      if (!held()) {
        return current;
      }
      if (counted(current)) {
        await db.markInstallsDirty(row.listingId);
      }
      await db.setInstallState({
        id: row._id,
        state: 'failed',
        from,
        fromTargetId: targetId,
        error: { code: outcome.code, kind: outcome.kind },
      });
      return 'failed';
    }
    /** The row is settled only while this worker still holds the lease; its successor settles it otherwise. */
    if (!held()) {
      return current;
    }
    const state = outcome.needsAuth ? 'needs_auth' : 'active';
    /** Marked before the row enters the counted states, so a stop after the write still settles the count. */
    if (!counted(current)) {
      await db.markInstallsDirty(row.listingId);
    }
    await db.setInstallState({
      id: row._id,
      state,
      from,
      fromTargetId: targetId,
      versionId: version.id,
    });
    return state;
  }

  const locked = <T>(
    key: string,
    lockMs: number,
    work: (held: () => boolean) => Promise<T>,
    busy: () => Promise<T>,
  ): Promise<T> => withInstallLock(deps.lock, key, work, busy, lockMs);

  /** The id is lowercased so the two spellings of one listing id share a lock. */
  const lockKey = (caller: InstallCaller, listingId: string) =>
    installLockKey(caller.user, listingId);

  /** Install rows say who made the copy, not what the user may still do to it: the ACL is read live. */
  const can = (caller: InstallCaller, row: Row, requiredPermission: number) =>
    deps.checkPermission({
      userId: caller.user.id,
      role: caller.req.user?.role,
      resourceType: row.targetType,
      resourceId: row.targetId,
      requiredPermission,
    });

  const base = (
    caller: InstallCaller,
    listingId: string,
    kind: string,
    dependencies?: Record<string, string>,
  ): SettleContext => ({
    req: caller.req,
    user: caller.user,
    principals: caller.principals,
    listingId,
    kind,
    ...(dependencies && { dependencies }),
  });

  /** The install as the client sees it, with any fields its kind adds. */
  async function describe(row: Row, version?: number, latest?: number): Promise<TListingInstall> {
    const base = toInstall(row, version, latest);
    const installer = deps.installers.forResource(row.targetType);
    if (!base.installed || !installer) {
      return base;
    }
    const target = {
      targetId: row.targetId,
      userId: row.userId,
      listingId: row.listingId,
    };
    const extra = (await installer.describe?.(target)) ?? {};
    /** The user's own credentials decide `needs_auth`, not what the install recorded. */
    let state = base.state;
    if (installer.auth && (state === 'active' || state === 'needs_auth')) {
      try {
        const { pending, agentSetup } = await installer.auth(target);
        if (agentSetup && (pending ?? state === 'needs_auth')) {
          extra.agentSetup = agentSetup;
        }
        if (pending !== undefined) {
          state = pending ? 'needs_auth' : 'active';
        }
      } catch (error) {
        logger.warn('[marketplace] install auth state unavailable', getSafeErrorMetadata(error));
      }
    }
    return { ...base, ...extra, state };
  }

  /**
   * One dependency of a copy, installed for the same user through this service: an installed
   * dependency at or above `minVersion` is left alone, an older one is updated, a missing one is
   * installed under a key derived from the parent row, so a retry makes no second install. A
   * dependency that is hidden, too old, itself an agent (no nesting) or that fails is
   * `unavailable`, and the parent installs without it; one another request is still installing
   * is `pending`, and the parent waits for it.
   */
  async function dependency(
    parent: SettleContext,
    row: Row,
    listingId: string,
    minVersion: number,
  ): Promise<DependencyResult> {
    const caller: InstallCaller = {
      req: parent.req,
      user: parent.user,
      principals: parent.principals ?? (async () => []),
      config: getMarketplaceConfig(parent.req.config?.config?.marketplace),
    };
    const [found, before] = await Promise.all([
      db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      }),
      db.getInstallStatus(caller.user.id, listingId, { dependency: true }),
    ]);
    let live = before.install?.state === 'active' || before.install?.state === 'needs_auth';
    let kind = found.ok ? found.value.listing.kind : undefined;
    if (live && before.install) {
      /** A row whose copy the user deleted is not installed: it falls through to install it again. */
      kind ??= (await db.getListing(listingId))?.kind;
      const installer = kind ? deps.installers.get(kind) : undefined;
      live =
        !installer ||
        (await installer.exists({
          targetId: before.install.targetId,
          userId: caller.user.id,
          listingId,
        }));
    }
    const old = live && (before.version ?? 0) < minVersion;
    const key = `dep:${row._id.toString()}:${listingId}`;
    /**
     * A skill dependency records this parent's copy among the agents that need it on, before anything
     * switches it on, so an uninstall can always find it. A skill the parent's own dependency
     * install made (its key), or one other parents hold the activation of, is switched on (idempotent,
     * so a first owner still pending cannot leave this parent without it); one the user installed
     * keeps the user's state.
     */
    const claim = async (outcome: DependencyResult): Promise<DependencyResult> => {
      /** An unavailable dependency is not bound by the parent, so the parent does not hold it on. */
      if (kind !== 'skill' || outcome.targetId == null || outcome.state === 'unavailable') {
        return outcome;
      }
      const owned = await db.claimSkillActivation({
        userId: caller.user.id,
        listingId,
        targetId: outcome.targetId,
        agentId: row.targetId.toString(),
        key,
      });
      return owned != null ? { ...outcome, fresh: true } : outcome;
    };
    /** The version the user was shown for this dependency; without one, the latest applies. */
    const reviewed = parent.dependencies?.[listingId];
    if (live && !old) {
      /** Installed since the user reviewed another version (by another request): they review again. */
      if (reviewed !== undefined && before.versionId !== reviewed) {
        return { state: 'changed' };
      }
      return claim(outcomeOf(toInstall(before.install as Row, before.version)));
    }
    const usable =
      found.ok && found.value.listing.kind !== 'agent' && found.value.version.version >= minVersion;
    /** A skill or prompt below the version asked for holds the user's content: it updates only through the reviewed update. */
    if (!usable || (old && found.value.listing.kind !== 'mcpServer')) {
      return { state: 'unavailable' };
    }
    const result = old
      ? await service.update(caller, listingId, reviewed)
      : await service.install(caller, listingId, key, reviewed);
    if (!result.ok) {
      /** A fresh request or the repair sweep may no longer hold a right the original request had. */
      if (result.error.code === ListingErrorCodes.KIND_FORBIDDEN) {
        return { state: 'forbidden', kind: found.value.listing.kind };
      }
      /** The user reviewed another version: the parent fails with it, so they review again. */
      if (result.error.code === ListingErrorCodes.VERSION_CHANGED) {
        return { state: 'changed' };
      }
      /** A temporary failure (a busy lock, a server not reachable): the parent stays pending for repair. */
      return { state: RETRYABLE.has(result.error.code) ? 'pending' : 'unavailable' };
    }
    /** A retry holding the lock may not yet have reset the previous attempt's failed row. */
    if (
      result.value.state === 'failed' &&
      (result.joined || RETRYABLE.has(result.value.error?.code ?? ''))
    ) {
      return { state: 'pending' };
    }
    /** The returned install is what counts, not the row read before the call. */
    if (result.value.version !== undefined && result.value.version < minVersion) {
      return { state: 'unavailable' };
    }
    /** A row another request is installing was made under its key, so it is not claimed as created. */
    return claim(outcomeOf(result.value));
  }

  const DEPENDENCY_STATES: Record<string, DependencyResult['state']> = {
    active: 'ready',
    needs_auth: 'needs_auth',
    pending: 'pending',
  };
  const outcomeOf = (install: TListingInstall): DependencyResult => ({
    state: DEPENDENCY_STATES[install.state ?? ''] ?? 'unavailable',
    ...(install.targetId && { targetId: install.targetId }),
  });

  /** Where each dependency of a version stands for the caller, for the install dialog. */
  async function requirements(
    caller: InstallCaller,
    requires: NonNullable<InstallableVersion['requires']>,
    context: { actionable?: boolean; parentTargetId?: string } = {},
  ): Promise<Array<TListingRequirement & { kind?: ListingKind }>> {
    const { actionable = false, parentTargetId } = context;
    const viewer = { userId: caller.user.id, principals: caller.principals };
    let states: Promise<Record<string, boolean>> | undefined;
    const skillStates = () => (states ??= db.getSkillStates(caller.user.id));
    /** Bounded: an agent may name many dependencies, and the detail view polls this. */
    return mapWithConcurrency(
      requires,
      caller.config.install.statusConcurrency,
      async ({ listingId, minVersion }) => {
        const id = listingId.toString();
        const [found, status] = await Promise.all([
          db.getInstallableListing(id, viewer, { metadata: true }),
          db.getInstallStatus(caller.user.id, id, { dependency: true }),
        ]);
        const installer = status.install && deps.installers.forResource(status.install.targetType);
        const seen = found.ok
          ? { kind: found.value.listing.kind, name: found.value.listing.card.name }
          : {};
        let live = status.install?.state === 'active' || status.install?.state === 'needs_auth';
        if (live && status.install) {
          /** A row whose copy the user deleted is not installed. */
          live =
            !installer ||
            (await installer.exists({
              targetId: status.install.targetId,
              userId: caller.user.id,
              listingId: id,
            }));
        }
        let state: TListingRequirement['state'] = 'unavailable';
        let forbidden = false;
        const behind = live && (status.version ?? 0) < minVersion;
        if (live && !behind) {
          state = 'installed';
        } else if (
          found.ok &&
          found.value.listing.kind !== 'agent' &&
          !(behind && found.value.listing.kind !== 'mcpServer') &&
          found.value.version.version >= minVersion &&
          deps.installers.get(found.value.listing.kind) &&
          caller.config.kinds.includes(found.value.listing.kind)
        ) {
          /** The same gates `install` applies, so the label matches what an install would allow. */
          forbidden = !(await deps.canInstall(caller.req, found.value.listing.kind));
          if (!forbidden) {
            state = 'installable';
          }
        }
        const kind = found.ok ? found.value.listing.kind : installer?.kind;
        let activates = false;
        if (kind === 'skill' && actionable) {
          if (state === 'installable') {
            activates = true;
          } else if (
            state === 'installed' &&
            status.install?.activatedBy !== undefined &&
            (parentTargetId == null || !status.install.activatedBy.includes(parentTargetId))
          ) {
            const active = resolveSkillActive({
              skill: { _id: status.install.targetId, author: caller.user.id },
              userId: caller.user.id,
              skillStates: await skillStates(),
            });
            activates = !active;
          }
        }
        return {
          listingId: id,
          minVersion,
          state,
          ...seen,
          ...(state === 'unavailable' && { forbidden }),
          ...(state === 'installed'
            ? { kind, capabilities: status.capabilities ?? [] }
            : found.ok && { capabilities: found.value.version.capabilities ?? [] }),
          /** Only a skill the install will actually switch on says so; one already on or user-owned keeps its state. */
          ...(activates && { activates: true }),
          ...(state === 'installable' &&
            found.ok && { versionId: found.value.version._id.toString() }),
          ...(state === 'installed' && { versionId: status.versionId }),
        };
      },
    );
  }

  /** Check the approved version under the parent lock, even when the request omitted its version map. */
  async function refusedDependency(caller: InstallCaller, version: InstallableVersion) {
    if (!version.requires?.length) {
      return;
    }
    const items = await requirements(caller, version.requires);
    return items.find((item) => item.forbidden)?.kind;
  }

  async function view(row: Row): Promise<TListingInstall> {
    const status = await db.getInstallStatus(row.userId, row.listingId);
    return describe(status.install ?? row, status.version, status.latest?.version);
  }

  /**
   * Writes `version` onto the row's copy and moves the row to it. A `resumable` installer records
   * the update before its first write, so a stop part way leaves a marker instead of a silent mix.
   * The version is recorded only once every write has landed, so a retry or the repair sweep applies it again.
   */
  async function applyUpdate(
    settleBase: SettleContext,
    installer: MarketplaceInstaller,
    row: Row,
    version: InstallContext['version'],
    held: () => boolean,
  ): Promise<{ ok: true } | { ok: false; code: ListingErrorCode; kind?: ListingKind }> {
    const outcome = await installer
      .update({
        ...settleBase,
        targetId: row.targetId,
        installDependency: (id, min) => dependency(settleBase, row, id, min),
        held,
        version,
        ...(installer.resumable && {
          begin: async () => {
            const marked = await db.markInstallUpdating({
              id: row._id,
              versionId: version.id,
              /** The repair sweep resumes with the dependency versions this update was reviewed against. */
              dependencies: settleBase.dependencies ?? null,
            });
            if (!marked) {
              throw new InstallPendingError('install row moved');
            }
          },
        }),
      })
      .catch((error): InstallOutcome => {
        if (error instanceof InstallPendingError) {
          return { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
        }
        throw error;
      });
    if (!outcome.ok) {
      return { ok: false, code: outcome.code as ListingErrorCode, kind: outcome.kind };
    }
    if (!held()) {
      return { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
    }
    /** A takedown that landed meanwhile is the takedown's to finish: the row is not moved to the removed version. */
    if ((await db.getListing(row.listingId, { primary: true }))?.state === 'removed') {
      return { ok: false, code: ListingErrorCodes.REMOVED };
    }
    /** An update moves an active copy to `needs_auth` when it needs credentials, and back when it no longer does. */
    let state = row.state;
    if (row.state === 'active' && outcome.needsAuth) {
      state = 'needs_auth';
    } else if (row.state === 'needs_auth' && !outcome.needsAuth) {
      state = 'active';
    }
    /** Recorded only while this worker holds the lease: a successor's update is not overwritten. */
    if (!held()) {
      return { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
    }
    const moved = await db.setInstallState({
      id: row._id,
      state,
      from: [row.state],
      versionId: version.id,
    });
    return moved ? { ok: true } : { ok: false, code: ListingErrorCodes.INSTALL_CONFLICT };
  }

  const service: InstallService = {
    refusedDependency,
    settle,
    async resume(base, row, version, held) {
      const installer = deps.installers.get(base.kind) as MarketplaceInstaller;
      /** The same rule as a user's update: a copy the user can no longer edit is left as it is. */
      if (
        !installer.sharedTarget &&
        !(await deps.checkPermission({
          userId: base.user.id,
          role: base.req.user?.role,
          resourceType: row.targetType,
          resourceId: row.targetId,
          requiredPermission: PermissionBits.EDIT,
        }))
      ) {
        return { ok: false, code: ListingErrorCodes.FORBIDDEN };
      }
      return applyUpdate(base, installer, row, version, held);
    },

    async install(caller, listingId, key, reviewed, dependencies) {
      const found = await db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      });
      if (!found.ok) {
        return fail(ListingErrorCodes.NOT_FOUND);
      }
      const { listing, version } = found.value;
      const installer = deps.installers.get(listing.kind);
      if (!installer || !caller.config.kinds.includes(listing.kind)) {
        return fail(ListingErrorCodes.KIND_DISABLED);
      }
      if (!(await deps.canInstall(caller.req, listing.kind))) {
        return fail(ListingErrorCodes.KIND_FORBIDDEN);
      }
      if (reviewed !== undefined && reviewed !== version._id.toString()) {
        return fail(ListingErrorCodes.VERSION_CHANGED);
      }
      const run = async (held: () => boolean): Promise<InstallResult> => {
        /**
         * The version was resolved before the lock: one approved meanwhile is read here, so it is
         * neither missed (the user reviewed another) nor rolled back by rebuilding at the old one.
         */
        const latest = await db.getInstallableListing(
          listingId,
          { userId: caller.user.id, principals: caller.principals },
          { primary: true },
        );
        if (!latest.ok) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        if (reviewed !== undefined && reviewed !== latest.value.version._id.toString()) {
          return fail(ListingErrorCodes.VERSION_CHANGED);
        }
        const denied = await refusedDependency(caller, latest.value.version);
        if (denied) {
          /** Repeating an install of a live copy does not apply the latest version's new dependencies. */
          const existing = await db.getInstall(caller.user.id, listingId);
          if (
            existing &&
            (existing.state === 'active' || existing.state === 'needs_auth') &&
            (await installer.exists({
              targetId: existing.targetId,
              userId: caller.user.id,
              listingId,
            }))
          ) {
            return { ok: true, value: await view(existing) };
          }
          return fail(ListingErrorCodes.KIND_FORBIDDEN, denied);
        }
        /** The version read can outlast the lease: a worker that lost it writes no row. */
        if (!held()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        /** The row is read or created under the lock, so no other install of it is mid-flight. */
        const row = await db.beginInstall({
          userId: caller.user.id,
          listingId,
          versionId: latest.value.version._id.toString(),
          targetType: installer.resourceType,
          idempotencyKey: key,
          /** Kept on the row, so a repair of an interrupted install applies the versions the user saw. */
          ...(dependencies && { dependencies }),
        });
        const settled = latest.value.version;
        const files = (settled.files ?? []).map(({ path, sha256 }) => ({ path, sha256 }));
        await settle(
          base(caller, listingId, listing.kind, dependencies),
          row,
          {
            id: settled._id.toString(),
            version: settled.version,
            payload: settled.payload,
            files,
          },
          held,
        );
        const value = await view(row);
        if (value.error?.code === ListingErrorCodes.KIND_FORBIDDEN) {
          return fail(ListingErrorCodes.KIND_FORBIDDEN, value.error.kind);
        }
        return { ok: true, value };
      };
      /**
       * Another request holds the lock: report the row it is working on. With no row yet there is
       * nothing to follow, so the caller gets a retryable conflict instead of a pending it would poll.
       */
      const busy = async (): Promise<InstallResult> => {
        const row = await db.getInstall(caller.user.id, listingId);
        if (!row) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        /** The row is another request's work: callers must not treat it as created by them. */
        return { ok: true, joined: true, value: await view(row) };
      };
      return locked(lockKey(caller, listingId), caller.config.install.lockMs, run, busy);
    },

    async update(caller, listingId, reviewed, dependencies) {
      const found = await db.getInstallableListing(listingId, {
        userId: caller.user.id,
        principals: caller.principals,
      });
      if (!found.ok) {
        return fail(ListingErrorCodes.NOT_FOUND);
      }
      const { listing, version: seen } = found.value;
      const installer = deps.installers.get(listing.kind);
      if (!installer || !caller.config.kinds.includes(listing.kind)) {
        return fail(ListingErrorCodes.KIND_DISABLED);
      }
      if (!(await deps.canInstall(caller.req, listing.kind))) {
        return fail(ListingErrorCodes.KIND_FORBIDDEN);
      }
      if (reviewed !== undefined && reviewed !== seen._id.toString()) {
        return fail(ListingErrorCodes.VERSION_CHANGED);
      }
      const run = async (held: () => boolean): Promise<InstallResult> => {
        /** Read again under the lock: a version approved since the check above is not the one the user saw. */
        const latest = await db.getInstallableListing(
          listingId,
          { userId: caller.user.id, principals: caller.principals },
          { primary: true },
        );
        if (!latest.ok) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        const { version } = latest.value;
        if (reviewed !== undefined && reviewed !== version._id.toString()) {
          return fail(ListingErrorCodes.VERSION_CHANGED);
        }
        const row = await db.getInstall(caller.user.id, listingId);
        if (!row) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        if (row.state !== 'active' && row.state !== 'needs_auth') {
          return fail(ListingErrorCodes.INVALID);
        }
        if (row.versionId === version._id.toString()) {
          return { ok: true, value: await view(row) };
        }
        /** The version was resolved before the lock: a newer update that landed meanwhile is not rolled back. */
        const current = (await db.getInstallStatus(row.userId, row.listingId)).version;
        if (current !== undefined && current >= version.version) {
          return { ok: true, value: await view(row) };
        }
        const target = row.targetId;
        if (
          !(await installer.exists({
            targetId: target,
            userId: caller.user.id,
            listingId: row.listingId,
          }))
        ) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        /** Copies are the user's own: editing them needs EDIT now. A shared target has no copy. */
        if (!installer.sharedTarget && !(await can(caller, row, PermissionBits.EDIT))) {
          return fail(ListingErrorCodes.FORBIDDEN);
        }
        const denied = await refusedDependency(caller, version);
        if (denied) {
          return fail(ListingErrorCodes.KIND_FORBIDDEN, denied);
        }
        const files = (version.files ?? []).map(({ path, sha256 }) => ({ path, sha256 }));
        if (!held()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        const applied = await applyUpdate(
          base(caller, listingId, listing.kind, dependencies),
          installer,
          row,
          { id: version._id.toString(), version: version.version, payload: version.payload, files },
          held,
        );
        return applied.ok ? { ok: true, value: await view(row) } : fail(applied.code, applied.kind);
      };
      return locked(lockKey(caller, listingId), caller.config.install.lockMs, run, async () =>
        fail(ListingErrorCodes.INSTALL_CONFLICT),
      );
    },

    async status(caller, listingId) {
      const [status, found] = await Promise.all([
        db.getInstallStatus(caller.user.id, listingId),
        db.getInstallableListing(
          listingId,
          { userId: caller.user.id, principals: caller.principals },
          { metadata: true },
        ),
      ]);
      const needs = found.ok ? (found.value.version.requires ?? []) : [];
      if (!status.install) {
        const listed =
          needs.length > 0
            ? { requirements: await requirements(caller, needs, { actionable: true }) }
            : {};
        return { installed: false, updateAvailable: false, ...listed };
      }
      const install = await describe(status.install, status.version, status.latest?.version);
      const installer = deps.installers.forResource(status.install.targetType);
      const target = { targetId: status.install.targetId, userId: caller.user.id, listingId };
      /** A deleted copy is reported as not installed, so the client offers a reinstall; the row is left as is. */
      const gone = install.installed && installer != null && !(await installer.exists(target));
      const installed = install.installed && !gone;
      const updateAvailable = installed && install.updateAvailable;
      /** While the install itself is pending its own result is what the dialog waits for. */
      const listed =
        needs.length > 0 && status.install.state !== 'pending'
          ? {
              requirements: await requirements(caller, needs, {
                actionable: !installed || updateAvailable,
                parentTargetId: installed ? status.install.targetId : undefined,
              }),
            }
          : {};
      return gone
        ? { ...install, installed: false, updateAvailable: false, ...listed }
        : { ...install, ...listed };
    },

    async uninstall(caller, listingId, options) {
      const run = async (held: () => boolean) => {
        const row = await db.getInstall(caller.user.id, listingId);
        if (!row) {
          return fail(ListingErrorCodes.NOT_FOUND);
        }
        /** A request from a stale view names a copy a reinstall has since replaced: it must not remove the new one. */
        if (options.targetId != null && options.targetId !== row.targetId.toString()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        if (!held()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        const installer = deps.installers.forResource(row.targetType);
        const target = {
          targetId: row.targetId,
          userId: caller.user.id,
          listingId: row.listingId,
        };
        /**
         * A shared target (an MCP grant) is always revoked. A copy is deleted only while the user
         * can still delete it; otherwise the install is untracked and the copy stays. A pending
         * row's copy with no grant yet is unfinished and always goes; one already granted needs
         * DELETE like any other.
         */
        const pending = row.state === 'pending';
        const removes =
          installer?.sharedTarget === true ||
          (installer?.removeWhenMissing && !(await installer.exists(target))) ||
          (pending && !row.grantVersion && !(await can(caller, row, PermissionBits.VIEW))) ||
          ((options.deleteCopy || pending) && (await can(caller, row, PermissionBits.DELETE)));
        if (removes && installer) {
          /** Deleting a copy needs the same role capability as the ordinary delete route. */
          if (
            options.deleteCopy &&
            !installer.sharedTarget &&
            !(await deps.canInstall(caller.req, installer.kind))
          ) {
            return fail(ListingErrorCodes.KIND_FORBIDDEN);
          }
          if (!held()) {
            return fail(ListingErrorCodes.INSTALL_CONFLICT);
          }
        }
        /**
         * Runs whether or not a copy is removed, and before the copy and the row go, so a failure
         * leaves both for the retry. A copy about to be removed no longer binds its skills.
         */
        if (installer?.release) {
          if (!held()) {
            return fail(ListingErrorCodes.INSTALL_CONFLICT);
          }
          await installer.release({ ...target, installId: row._id }, removes);
        }
        if (removes && installer) {
          /** A grant is revoked even when it is already gone: revoking also fences caches and connections. */
          if (
            installer.sharedTarget ||
            installer.removeWhenMissing ||
            (await installer.exists(target))
          ) {
            /** The lease can lapse during the existence read, so it is checked again here. */
            if (!held()) {
              return fail(ListingErrorCodes.INSTALL_CONFLICT);
            }
            await installer.remove(target);
          }
        }
        if (!held()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        /** Marked before the row goes, so a stop in between still leaves the recount to the repair sweep. */
        if (counted(row.state)) {
          await db.markInstallsDirty(row.listingId);
        }
        if (!held()) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        /** Removing the copy can already have untracked it. Never delete a replacement. */
        if (
          !(await db.deleteInstall(row._id, row.targetId)) &&
          (await db.getInstall(caller.user.id, listingId))
        ) {
          return fail(ListingErrorCodes.INSTALL_CONFLICT);
        }
        let copy: UninstallCopy = 'none';
        if (installer != null && !installer.sharedTarget) {
          copy = removes ? 'deleted' : 'kept';
        }
        return { ok: true, copy } as const;
      };
      return locked(lockKey(caller, listingId), caller.config.install.lockMs, run, async () =>
        fail(ListingErrorCodes.INSTALL_CONFLICT),
      );
    },
  };
  return service;
}
