import type {
  AppConfig,
  AgentMethods,
  PluginMethods,
  PluginToPrune,
  PluginServerRecord,
  StoredPluginVersion,
} from '@librechat/data-schemas';
import type { ArtifactStore } from '~/exhibit/store';
import type { ClearSignIns } from './signins';
import { getSafeErrorMetadata } from '~/utils/errors';
import { pluginLimits } from './limits';

export interface PluginCleanerDeps {
  db: Pick<
    PluginMethods,
    | 'listRetiredPlugins'
    | 'listPluginVersions'
    | 'dropPluginVersion'
    | 'retirePlugin'
    | 'purgePlugin'
    | 'listPluginsToPrune'
    | 'listStoredPluginVersions'
    | 'listInstalledNumbers'
    | 'clearPluginVersion'
    | 'setPluginPruning'
  > &
    Pick<AgentMethods, 'listAgentPluginNumbers'>;
  store: Pick<ArtifactStore, 'remove'>;
  clearSignIns: ClearSignIns;
  loadConfig: () => Promise<AppConfig | undefined>;
  /** The storage region this server can delete in. */
  getRegion: () => string | undefined;
  logger: { error: (...args: unknown[]) => void };
}

/** Plugins one pass clears of each kind; the next pass goes on. */
const BATCH = 50;
/** After a failure, or while a file is left for a server of another region. */
const RETRY_MS = 3_600_000;
/** While somebody still has an earlier version. */
const RECHECK_MS = 86_400_000;

/**
 * The versions somebody gets: the current one, and for each number that was agreed to the last
 * version before something new came, as `getAgreedPluginVersion` finds it.
 */
function findNeeded(
  versions: readonly StoredPluginVersion[],
  current: number,
  agreed: readonly number[],
): { needed: Set<number>; chain: Set<number> } {
  const byNumber = new Map(versions.map((version) => [version.number, version]));
  const chain: StoredPluginVersion[] = [];
  for (let next = byNumber.get(current); next; next = byNumber.get(next.before)) {
    chain.push(next);
  }
  const given = agreed.flatMap((number) => chain.find(({ since }) => since <= number) ?? []);
  return {
    needed: new Set([current, ...given.map(({ number }) => number)]),
    chain: new Set(chain.map(({ number }) => number)),
  };
}

const nameOf = ({ name }: PluginServerRecord): string => name;

/** Whether only a server of another region can delete the file. */
const isElsewhere = (
  { storage: { storageRegion } }: Pick<StoredPluginVersion, 'storage'>,
  region?: string,
): boolean => Boolean(region && storageRegion && storageRegion !== region);

/**
 * Deletes the sign-ins to their servers, the stored packages and then the records of plugins that
 * were removed or never finished. Does the same for single versions that an update replaced, once
 * nobody gets them any more.
 * Any number of servers may run it, as repeating a deletion changes nothing. With nothing to do it
 * is two indexed queries.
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
      if (version.clearedAt) {
        continue;
      }
      if (isElsewhere(version, region)) {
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

  /** Clears the versions of a plugin that nobody gets, and answers when to look again. */
  async function prune({ pluginId, currentVersion }: PluginToPrune): Promise<Date | null> {
    const [versions, installed, inAgents, config] = await Promise.all([
      db.listStoredPluginVersions(pluginId),
      db.listInstalledNumbers(pluginId),
      db.listAgentPluginNumbers(pluginId),
      deps.loadConfig(),
    ]);
    const now = Date.now();
    const region = deps.getRegion();
    const { keepReplacedMs } = pluginLimits(config);
    const { needed, chain } = findNeeded(versions, currentVersion, [...installed, ...inAgents]);
    const left = new Map(
      versions.filter(({ clearedAt }) => !clearedAt).map((version) => [version.number, version]),
    );
    const again: number[] = needed.size > 1 ? [now + RECHECK_MS] : [];
    for (const [index, version] of versions.entries()) {
      const { number, tenantId } = version;
      /** A higher number than the current one is an update that is being stored. */
      if (number >= currentVersion || !left.has(number) || needed.has(number)) {
        continue;
      }
      /** Runs that started before the update may still use it. */
      const due = versions[index + 1].createdAt.getTime() + keepReplacedMs;
      if (due > now || isElsewhere(version, region)) {
        again.push(Math.max(due, now + (due > now ? 0 : RETRY_MS)));
        continue;
      }
      left.delete(number);
      const kept = new Set([...left.values()].flatMap(({ servers = [] }) => servers.map(nameOf)));
      await deps.clearSignIns(
        (version.servers ?? []).filter(({ name }) => !kept.has(name)),
        { tenantId },
      );
      await store.remove(version, config);
      await (chain.has(number)
        ? db.clearPluginVersion(pluginId, number)
        : db.dropPluginVersion(pluginId, number));
    }
    return again.length > 0 ? new Date(Math.min(...again)) : null;
  }

  async function clearVersions(): Promise<void> {
    for (const plugin of await db.listPluginsToPrune(BATCH)) {
      try {
        await db.setPluginPruning(plugin, await prune(plugin));
      } catch (error) {
        logger.error('[plugins] Old versions were not cleared', getSafeErrorMetadata(error));
        await db.setPluginPruning(plugin, new Date(Date.now() + RETRY_MS));
      }
    }
  }

  return async () => {
    await clearVersions();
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
