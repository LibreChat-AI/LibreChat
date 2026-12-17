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
  >;
  store: Pick<ArtifactStore, 'remove'>;
  loadConfig: () => Promise<AppConfig | undefined>;
  /** The storage region this server can delete in. Content of other regions is left to theirs. */
  getRegion: () => string | undefined;
  runAsSystem: <T>(run: () => Promise<T>) => Promise<T>;
  logger: { error: (...args: unknown[]) => void };
}

export interface ArtifactSweep {
  stop: () => void;
  runOnce: () => Promise<void>;
}

/**
 * Deletes new artifacts that were left without an owner, finishes deleted ones and removes
 * content no version refers to. Any number of servers may run it: each blob is claimed, and
 * repeating a deletion changes nothing. With nothing to do, a pass is three indexed queries
 * that read no documents.
 */
export function createArtifactSweeper(
  deps: ArtifactSweepDeps,
): (config?: Pick<AppConfig, typeof EXHIBITS_CONFIG_KEY>) => ArtifactSweep {
  const { db, store, logger } = deps;

  const report = (what: string, error: unknown) =>
    logger.error(`[exhibit] ${what} failed`, getSafeErrorMetadata(error));

  /** Works through the queue. Handled rows leave it, so the loop ends once a page is not full. */
  async function drain<T>(
    list: (limit: number) => Promise<T[]>,
    handle: (row: T) => Promise<unknown>,
    what: string,
    { batchSize, concurrency }: TExhibitsConfig['sweep'],
  ): Promise<void> {
    const limit = createConcurrencyLimiter(concurrency);
    for (;;) {
      const rows = await list(batchSize);
      let failed = 0;
      await Promise.all(
        rows.map((row) =>
          limit(() => handle(row)).catch((error) => {
            failed += 1;
            report(what, error);
          }),
        ),
      );
      if (rows.length < batchSize || failed === rows.length) {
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
    let running = false;
    async function runOnce(): Promise<void> {
      if (running) {
        return;
      }
      running = true;
      try {
        await deps.runAsSystem(async () => {
          await drain(db.listUncheckedArtifacts, db.checkArtifact, 'Owner check', settings);
          await drain(
            db.listDeletedArtifacts,
            db.finishArtifactDeletion,
            'Artifact deletion',
            settings,
          );
          const region = deps.getRegion();
          await drain(
            (limit) => db.listDueArtifactBlobs(limit, region),
            collect,
            'Content cleanup',
            settings,
          );
        });
      } catch (error) {
        report('Sweep', error);
      } finally {
        running = false;
      }
    }

    /** A random first delay keeps servers that started together from sweeping together. */
    let timer = setTimeout(
      () => {
        void runOnce();
        timer = setInterval(() => void runOnce(), intervalMs);
        timer.unref();
      },
      Math.floor(Math.random() * intervalMs),
    );
    timer.unref();
    return { runOnce, stop: () => clearTimeout(timer) };
  };
}
