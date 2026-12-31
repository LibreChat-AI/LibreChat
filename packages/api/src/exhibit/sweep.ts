import { EXHIBITS_CONFIG_KEY, exhibitsConfigSchema } from 'librechat-data-provider';
import type { AppConfig, ExhibitMethods, LeanArtifactBlob } from '@librechat/data-schemas';
import type { TExhibitsConfig } from 'librechat-data-provider';
import type { ArtifactStore } from './store';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface ArtifactSweepDeps {
  db: Pick<
    ExhibitMethods,
    | 'listDueArtifactBlobs'
    | 'condemnArtifactBlob'
    | 'removeArtifactBlob'
    | 'deferArtifactBlob'
    | 'checkArtifact'
    | 'listDeletedArtifacts'
    | 'listUncheckedArtifacts'
    | 'finishArtifactDeletion'
    | 'listDueArtifactMarkup'
    | 'checkArtifactMarkup'
  >;
  store: Pick<ArtifactStore, 'remove'>;
  loadConfig: () => Promise<AppConfig | undefined>;
  /** The storage region this server can delete in. Content of other regions is left to theirs. */
  getRegion: () => string | undefined;
  runAsSystem: <T>(run: () => Promise<T>) => Promise<T>;
  logger: { error: (...args: unknown[]) => void };
  isShuttingDown?: () => boolean;
  /** Another clean-up of stored files that runs with each pass, so that it needs no timer. */
  clearPlugins?: () => Promise<void>;
}

export interface ArtifactSweep {
  stop: () => Promise<void>;
  runOnce: () => Promise<void>;
}

/**
 * Deletes new artifacts that were left without an owner, finishes deleted ones, and removes
 * content no version refers to and drawings whose chats have ended. Any number of servers may run
 * it: each blob is claimed, and repeating a deletion changes nothing. With nothing to do, a pass is
 * four indexed queries that read no documents.
 */
export function createArtifactSweeper(
  deps: ArtifactSweepDeps,
): (config?: Pick<AppConfig, typeof EXHIBITS_CONFIG_KEY>) => ArtifactSweep {
  const { db, store, logger } = deps;
  const isShuttingDown = deps.isShuttingDown ?? (() => false);

  const report = (what: string, error: unknown) =>
    logger.error(`[exhibit] ${what} failed`, getSafeErrorMetadata(error));

  /** Works through the queue. Handled rows leave it, so the loop ends once a page is not full. */
  function drain<T>(
    list: (limit: number) => Promise<T[]>,
    handle: (row: T) => Promise<unknown>,
    what: string,
    settings: TExhibitsConfig['sweep'],
  ): Promise<void> {
    return drainGroups(list, (rows) => rows, handle, what, settings);
  }

  async function drainGroups<T, Group>(
    list: (limit: number) => Promise<T[]>,
    group: (rows: T[]) => Group[],
    handle: (row: Group) => Promise<unknown>,
    what: string,
    { batchSize, concurrency }: TExhibitsConfig['sweep'],
  ): Promise<void> {
    const limit = createConcurrencyLimiter(concurrency);
    for (;;) {
      if (isShuttingDown()) {
        return;
      }
      const rows = await list(batchSize);
      const groups = group(rows);
      let failed = 0;
      await Promise.all(
        groups.map((row) =>
          limit(() => handle(row)).catch((error) => {
            failed += 1;
            report(what, error);
          }),
        ),
      );
      if (rows.length < batchSize || failed === groups.length) {
        return;
      }
    }
  }

  async function collect(due: LeanArtifactBlob): Promise<void> {
    const blob = await db.condemnArtifactBlob(due);
    if (!blob) {
      return;
    }
    if (blob.storage) {
      try {
        const { storage, tenantId } = blob;
        await store.remove({ storage, tenantId }, await deps.loadConfig());
      } catch (error) {
        await db.deferArtifactBlob(blob);
        throw error;
      }
    }
    await db.removeArtifactBlob(blob);
  }

  return (config) => {
    const settings = (config?.[EXHIBITS_CONFIG_KEY] ?? exhibitsConfigSchema.parse({})).sweep;
    const { intervalMs } = settings;
    let stopped = false;
    let active: Promise<void> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let interval: NodeJS.Timeout | undefined;

    function runOnce(): Promise<void> {
      if (active != null || isShuttingDown()) {
        return Promise.resolve();
      }
      const pass = (async () => {
        try {
          await deps.runAsSystem(async () => {
            await drain(db.listUncheckedArtifacts, db.checkArtifact, 'Owner check', settings);
            if (isShuttingDown()) {
              return;
            }
            await drain(
              db.listDeletedArtifacts,
              db.finishArtifactDeletion,
              'Artifact deletion',
              settings,
            );
            if (isShuttingDown()) {
              return;
            }
            await drainGroups(
              db.listDueArtifactMarkup,
              (rows) => {
                const groups = new Map<string, typeof rows>();
                for (const row of rows) {
                  const key = JSON.stringify([row.tenantId, row.user]);
                  const group = groups.get(key);
                  if (group) group.push(row);
                  else groups.set(key, [row]);
                }
                return [...groups.values()];
              },
              db.checkArtifactMarkup,
              'Drawing check',
              settings,
            );
            if (isShuttingDown()) {
              return;
            }
            const region = deps.getRegion();
            await drain(
              (limit) => db.listDueArtifactBlobs(limit, region),
              collect,
              'Content cleanup',
              settings,
            );
            if (!isShuttingDown()) {
              await deps.clearPlugins?.();
            }
          });
        } catch (error) {
          report('Sweep', error);
        } finally {
          active = undefined;
        }
      })();
      active = pass;
      return pass;
    }

    if (isShuttingDown()) {
      stopped = true;
    } else {
      /** A random first delay keeps servers that started together from sweeping together. */
      timer = setTimeout(
        () => {
          timer = undefined;
          if (stopped || isShuttingDown()) {
            return;
          }
          void runOnce();
          interval = setInterval(() => {
            if (stopped || isShuttingDown()) {
              return;
            }
            void runOnce();
          }, intervalMs);
          interval.unref();
        },
        Math.floor(Math.random() * intervalMs),
      );
      timer.unref();
    }

    const stop = async (): Promise<void> => {
      stopped = true;
      if (timer != null) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (interval != null) {
        clearInterval(interval);
        interval = undefined;
      }
      await active;
    };

    return { runOnce, stop };
  };
}
