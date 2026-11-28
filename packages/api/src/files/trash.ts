import { logger, tenantStorage } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { TrashedFile } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { createExpiredFileSweepRequest, resolveExpiredFileSweepConfig } from './sweep';
import { getBasePath } from '~/utils/path';

type Scope = { userId: string; tenantId?: string | null };
type Target = Scope & { fileId: string };

interface TrashRequest extends Request {
  user?: { id?: string; tenantId?: string };
  config?: AppConfig;
}

type TrashRecord = {
  file_id: string;
  user: string;
  tenantId?: string;
  source?: string;
  purgeStartedAt: Date;
};

interface PurgeDependencies {
  retryTrashedFile: (file: TrashRecord) => Promise<void>;
  claimTrashedFile: (now: Date, target?: Target) => Promise<TrashRecord | null>;
  processDeleteRequest: (params: {
    req: ReturnType<typeof createExpiredFileSweepRequest>;
    files: TrashRecord[];
  }) => Promise<{ deletedFileIds: string[]; failedFileIds: string[] }>;
}

async function removeClaimedFile(
  deps: PurgeDependencies,
  file: TrashRecord,
  appConfig?: AppConfig,
  loadAppConfig?: () => Promise<AppConfig | undefined>,
) {
  try {
    const config = await resolveExpiredFileSweepConfig({ appConfig, file, loadAppConfig });
    const req = createExpiredFileSweepRequest({ appConfig: config, file, userId: file.user });
    const result = await deps.processDeleteRequest({ req, files: [file] });
    if (
      result.deletedFileIds.includes(file.file_id) &&
      !result.failedFileIds.includes(file.file_id)
    )
      return true;
  } catch (error) {
    await deps.retryTrashedFile(file);
    throw error;
  }
  await deps.retryTrashedFile(file);
  return false;
}

interface TrashDependencies extends PurgeDependencies {
  listTrashedFiles: (scope: Scope) => Promise<TrashedFile[]>;
  trashFile: (target: Target, now: Date, purgeAfter: Date) => Promise<boolean>;
  restoreFile: (target: Target, now: Date) => Promise<boolean>;
}

type Handler = (req: TrashRequest, res: Response) => Promise<Response>;
export function createTrashHandlers(
  deps: TrashDependencies,
): Record<'list' | 'trash' | 'restore' | 'purge', Handler> {
  function change(restore: boolean) {
    return async (req: TrashRequest, res: Response) => {
      if (!req.user?.id) {
        return res.sendStatus(401);
      }
      const fileId = req.params.fileId;
      if (typeof fileId !== 'string' || !fileId || fileId.length > 512) {
        return res.sendStatus(400);
      }
      const target = { userId: req.user.id, tenantId: req.user.tenantId, fileId };
      const now = new Date();
      try {
        const changed = restore
          ? await deps.restoreFile(target, now)
          : await deps.trashFile(
              target,
              now,
              new Date(now.getTime() + (req.config?.fileTrashRetentionDays ?? 30) * 86_400_000),
            );
        return res.sendStatus(changed ? 204 : 404);
      } catch {
        logger.error('[files/trash] Could not change file trash state');
        return res.sendStatus(500);
      }
    };
  }

  async function list(req: TrashRequest, res: Response) {
    if (!req.user?.id) {
      return res.sendStatus(401);
    }
    try {
      return res.json(
        await deps.listTrashedFiles({ userId: req.user.id, tenantId: req.user.tenantId }),
      );
    } catch {
      logger.error('[files/trash] Could not list trashed files');
      return res.sendStatus(500);
    }
  }

  async function purge(req: TrashRequest, res: Response) {
    if (!req.user?.id) {
      return res.sendStatus(401);
    }
    if (typeof req.params.fileId !== 'string' || !req.params.fileId) {
      return res.sendStatus(400);
    }
    try {
      const file = await deps.claimTrashedFile(new Date(), {
        userId: req.user.id,
        tenantId: req.user.tenantId,
        fileId: req.params.fileId,
      });
      if (!file) return res.sendStatus(404);
      return res.sendStatus((await removeClaimedFile(deps, file, req.config)) ? 204 : 503);
    } catch {
      logger.error('[files/trash] Could not purge file');
      return res.sendStatus(500);
    }
  }

  return { list, purge, trash: change(false), restore: change(true) };
}

export function startTrashPurge(
  options: { appConfig?: AppConfig; loadAppConfig?: () => Promise<AppConfig | undefined> },
  deps: PurgeDependencies & {
    isLeader: () => Promise<boolean>;
    runAsSystem: (work: () => Promise<void>) => Promise<void>;
  },
): NodeJS.Timeout {
  let running = false;
  async function run() {
    if (running) return;
    running = true;
    try {
      if (!(await deps.isLeader())) return;
      await deps.runAsSystem(async () => {
        const now = new Date();
        for (;;) {
          const file = await deps.claimTrashedFile(now);
          if (!file) return;
          try {
            const removed = await tenantStorage.run(
              { userId: file.user, tenantId: file.tenantId },
              () => removeClaimedFile(deps, file, options.appConfig, options.loadAppConfig),
            );
            if (!removed) {
              logger.warn('[files/trash] Provider cleanup incomplete; retry on next daily purge');
            }
          } catch {
            logger.error('[files/trash] Provider cleanup failed; retry on next daily purge');
          }
        }
      });
    } catch {
      logger.error('[files/trash] Daily purge failed');
    } finally {
      running = false;
    }
  }
  void run();
  const timer = setInterval(run, 24 * 60 * 60 * 1000);
  timer.unref();
  return timer;
}

/** Legacy code downloads can be served without a File record. Check the actual storage
 * route, not the public database file ID, before forwarding the user-scoped request. */
export function checkTrashedCodeOutput(
  isTrashedFilePath: (userId: string, paths: string[]) => Promise<boolean>,
): (req: TrashRequest, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    if (!req.user?.id) {
      res.sendStatus(401);
      return;
    }
    const { session_id, fileId } = req.params;
    if (
      ![session_id, fileId].every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id))
    ) {
      res.sendStatus(400);
      return;
    }
    const path = `/api/files/code/download/${session_id}/${fileId}`;
    const query = new URLSearchParams();
    if (req.query.execution_profile === 'stateful') {
      query.set('execution_profile', 'stateful');
      if (typeof req.query.execution_route_key === 'string') {
        query.set('execution_route_key', req.query.execution_route_key);
      }
    }
    const suffix = query.size ? '?' + query.toString() : '';
    try {
      if (await isTrashedFilePath(req.user.id, [path + suffix, getBasePath() + path + suffix])) {
        res.sendStatus(404);
        return;
      }
      next();
    } catch {
      logger.error('[files/trash] Could not verify code output availability');
      res.sendStatus(500);
    }
  };
}
