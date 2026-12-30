import type { AppConfig, PluginMethods } from '@librechat/data-schemas';
import type { ArtifactStore } from '~/exhibit/store';
import type { ClearSignIns } from './signins';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface PluginCleanerDeps {
  db: Pick<
    PluginMethods,
    | 'listRetiredPlugins'
    | 'listPluginVersions'
    | 'dropPluginVersion'
    | 'retirePlugin'
    | 'purgePlugin'
  >;
  store: Pick<ArtifactStore, 'remove'>;
  clearSignIns: ClearSignIns;
  loadConfig: () => Promise<AppConfig | undefined>;
  /** The storage region this server can delete in. */
  getRegion: () => string | undefined;
  logger: { error: (...args: unknown[]) => void };
}

/** Removed plugins one pass clears; the next pass goes on. */
const BATCH = 50;

/**
 * Deletes the sign-ins to their servers, the stored packages and then the records of plugins that
 * were removed or never finished.
 * Any number of servers may run it, as repeating a deletion changes nothing. With nothing to do it
 * is one indexed query.
 */
export function createPluginCleaner(deps: PluginCleanerDeps): () => Promise<void> {
  const { db, store, logger } = deps;

  /** False while a file is left that only a server of another region can delete. */
  async function clearFiles(pluginId: string): Promise<boolean> {
    const [versions, config] = await Promise.all([
      db.listPluginVersions(pluginId),
      deps.loadConfig(),
    ]);
    const region = deps.getRegion();
    let isEmpty = true;
    for (const version of versions) {
      const { storageRegion } = version.storage;
      if (region && storageRegion && storageRegion !== region) {
        isEmpty = false;
        continue;
      }
      /** First, because the record is what names them. The names are only this plugin's. */
      await deps.clearSignIns(version.servers ?? [], { tenantId: version.tenantId });
      await store.remove(version, config);
      await db.dropPluginVersion(pluginId, version.number);
    }
    return isEmpty;
  }

  return async () => {
    for (const { pluginId } of await db.listRetiredPlugins(BATCH)) {
      try {
        if (await clearFiles(pluginId)) {
          await db.purgePlugin(pluginId);
          continue;
        }
      } catch (error) {
        logger.error('[plugins] A removed plugin was not cleared', getSafeErrorMetadata(error));
      }
      /** To the back of the queue, so that it does not keep others from their turn. */
      await db.retirePlugin(pluginId);
    }
  };
}
