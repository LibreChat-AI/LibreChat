import { Time, CacheKeys } from 'librechat-data-provider';
import { logger, getTenantId } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { DistributedLock } from '~/cache/lock';
import { sendOpenIDReauthResponse } from '~/utils/oidc';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sendVoiceSelectionError } from './speech';

interface PlaybackRequest extends Request {
  user?: { id?: string; tenantId?: string };
  body: { runId?: unknown };
}

/** Keep long streams exclusive while bounding recovery after a process crash. */
const lease = Time.ONE_MINUTE;

function maintainLock(lock: DistributedLock, key: string, token: string, res: Response) {
  let renewing = false;
  let released: Promise<boolean | void> | undefined;
  const timer = setInterval(async () => {
    // A renewal still pending at the next tick leaves one third of the lease to stop.
    if (renewing) {
      res.destroy();
      return;
    }
    renewing = true;
    try {
      if (!(await lock.extend(key, token, lease)) && !released) {
        res.destroy();
      }
    } catch (error) {
      logger.error('[TTS] Failed to renew playback lock', getSafeErrorMetadata(error));
      if (!released) {
        res.destroy();
      }
    } finally {
      renewing = false;
    }
  }, lease / 3);
  timer.unref();

  return () => {
    clearInterval(timer);
    released ??= lock.release(key, token).catch((error) => {
      logger.error('[TTS] Failed to release playback lock', getSafeErrorMetadata(error));
    });
    return released;
  };
}

export function createPlaybackHandler(
  lock: DistributedLock,
  stream: (req: PlaybackRequest, res: Response) => Promise<void>,
): (req: PlaybackRequest, res: Response) => Promise<void> {
  return async (req, res) => {
    const user = req.user;
    if (!user?.id) {
      res.sendStatus(401);
      return;
    }
    const run = req.body?.runId;
    if (run !== undefined && (typeof run !== 'string' || run.trim() === '')) {
      res.status(400).json({ error: 'runId must be a non-empty string' });
      return;
    }

    try {
      const tenant = user.tenantId ?? getTenantId();
      const key = `${CacheKeys.AUDIO_RUNS}:${JSON.stringify([tenant, user.id, run])}`;
      const token = await lock.acquire(key, lease);
      if (token == null) {
        res.status(401).json({ error: 'Audio stream already running' });
        return;
      }

      const release = maintainLock(lock, key, token, res);
      res.once('close', release);
      try {
        if (!res.destroyed) {
          await stream(req, res);
        }
      } finally {
        res.off('close', release);
        await release();
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) {
          logger.error('[TTS] Failed to stream audio', getSafeErrorMetadata(error));
          res.destroy();
          return;
        }
        if (sendVoiceSelectionError(error, res) || sendOpenIDReauthResponse(error, res)) {
          return;
        }
        logger.error('[TTS] Failed to stream audio', getSafeErrorMetadata(error));
        res.status(500).json({ error: 'Failed to stream audio' });
        return;
      }
      logger.error('[TTS] Failed to stream audio', getSafeErrorMetadata(error));
    }
  };
}
