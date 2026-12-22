import { unlink } from 'node:fs/promises';
import { conversationImportsSchema } from 'librechat-data-provider';
import type { NextFunction, RequestHandler, Response } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { DistributedLock } from '~/cache/lock';
import type { ImportWriter } from './save';
import type { ImportSlot, JobCache } from './jobs';
import { createImportJobs, importOwner } from './jobs';
import { createWriter } from './save';

interface UploadRequest {
  user: { id: string; role?: string; tenantId?: string };
  file?: { path: string };
  config: AppConfig;
  params: { id: string };
  body?: { action?: string };
}

interface Dependencies extends ImportWriter {
  cache: JobCache;
  lock: DistributedLock;
  upload: RequestHandler;
  logger: { error(message: string): void };
}

type Handler = (req: UploadRequest, res: Response) => Promise<Response>;

/** The archive reader detects content. Never stage a client-supplied path or extension. */
export function prepareConversationExport(
  _req: object,
  file: { originalname: string },
  accept: (error: null, allowed: boolean) => void,
): void {
  file.originalname = 'export';
  accept(null, true);
}

export function createConversationImportHandlers(deps: Dependencies): {
  upload: RequestHandler;
  inspect: Handler;
  status: Handler;
  update: Handler;
} {
  const jobs = createImportJobs(deps.cache, deps.lock);
  let active = 0;
  /** Confirmed imports waiting for a place; new uploads do not get ahead of them. */
  let waiting = 0;
  function reserve(max: number): ImportSlot {
    let held = true;
    let queued = false;
    active++;
    function leave() {
      if (queued) {
        queued = false;
        waiting--;
      }
    }
    return {
      take() {
        if (!held && active < max) {
          held = true;
          active++;
          leave();
        } else if (!held && !queued) {
          queued = true;
          waiting++;
        }
        return held;
      },
      free() {
        leave();
        if (held) {
          held = false;
          active--;
        }
      },
    };
  }
  const upload: RequestHandler = (req, res, next: NextFunction) => {
    deps.upload(req, res, (error) => {
      if (!error) {
        next();
        return;
      }
      if (error.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'limit' });
        return;
      }
      res.status(400).json({ error: 'invalid' });
    });
  };

  async function inspect({ user, config, file }: UploadRequest, res: Response) {
    if (!file) {
      return res.status(400).json({ error: 'invalid' });
    }
    let released = false;
    async function clean() {
      if (released) {
        return;
      }
      try {
        await unlink(path);
        released = true;
      } catch {
        deps.logger.error('[imports] Failed to remove staged upload');
      }
    }
    const path = file.path;
    let launched = false;
    try {
      const limits = conversationImportsSchema.parse(config.config?.conversationImports ?? {});
      if (active + waiting >= limits.maxConcurrent) {
        return res.status(409).json({ error: 'busy' });
      }
      const slot = reserve(limits.maxConcurrent);
      const key = importOwner(user);
      try {
        const job = await jobs.start(key, limits.leaseSeconds);
        if (!job) {
          return res.status(409).json({ error: 'busy' });
        }
        const save = createWriter(
          deps,
          config,
          user.id,
          limits.attachmentMimeTypes,
          user.role,
          user.tenantId,
        );
        launched = true;
        void jobs
          .run(key, job, { path, limits, release: clean, slot }, save)
          .catch(() => deps.logger.error('[imports] Failed to update job status'))
          .finally(() => {
            slot.free();
            return clean();
          });
        return res.status(202).json(job);
      } finally {
        if (!launched) {
          slot.free();
        }
      }
    } catch {
      return res.status(503).json({ error: 'failed' });
    } finally {
      if (!launched) {
        await clean();
      }
    }
  }

  async function status({ user }: UploadRequest, res: Response) {
    try {
      res.set('Cache-Control', 'no-store');
      return res.json({ job: (await jobs.get(importOwner(user))) ?? null });
    } catch {
      return res.status(503).json({ error: 'failed' });
    }
  }

  async function update({ user, params, body }: UploadRequest, res: Response) {
    const action = body?.action;
    if (action !== 'cancel' && action !== 'confirm' && action !== 'dismiss') {
      return res.status(400).json({ error: 'invalid' });
    }
    try {
      const job = await jobs.act(importOwner(user), params.id, action);
      if (job === undefined) {
        return res.status(409).json({ error: 'stale' });
      }
      return res.json({ job });
    } catch {
      return res.status(503).json({ error: 'failed' });
    }
  }
  return { upload, inspect, status, update };
}
