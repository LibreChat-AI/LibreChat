import { replaceEqualDeep } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { TModelsConfig, TStartupConfig, TEndpointsConfig } from 'librechat-data-provider';
import type { QueryKey, QueryClient } from '@tanstack/react-query';
import type { SettingsCheck } from './settings';
import { normalizeStartupConfigModelSpecs } from '~/utils';
import { startupConfigKey } from '~/data-provider';

/** Without what says nothing about the person's settings: a server-only update changes the build. */
function comparable({
  buildInfo: _buildInfo,
  showBirthdayIcon: _showBirthdayIcon,
  productTracking: _productTracking,
  rum: _rum,
  ...rest
}: TStartupConfig) {
  return rest;
}

/** By value; the first argument comes back unchanged only when nothing differs. */
const isSame = (loaded: unknown, current: unknown): boolean =>
  replaceEqualDeep(loaded, current) === loaded;

const loadedModels = (client: QueryClient): TModelsConfig =>
  Object.assign(
    {},
    ...client.getQueriesData<TModelsConfig>([QueryKeys.models]).map(([, data]) => data),
  );

/**
 * Says when the app itself replaces endpoints or models it had loaded, as opening an agent does
 * with its model lists. The startup config names its settings on its own reply.
 */
export function onLoadedChange(client: QueryClient, changed: () => void): () => void {
  const cache = client.getQueryCache();
  const isCompared = ([key]: QueryKey) => key === QueryKeys.endpoints || key === QueryKeys.models;
  const loaded = new Map(
    cache
      .findAll({ predicate: ({ queryKey }) => isCompared(queryKey) })
      .map(({ queryHash, state }) => [queryHash, state.data]),
  );
  return cache.subscribe(({ type, query }) => {
    if (type !== 'updated' || !isCompared(query.queryKey)) {
      return;
    }
    const before = loaded.get(query.queryHash);
    const { data } = query.state;
    if (data === undefined || data === before) {
      return;
    }
    loaded.set(query.queryHash, data);
    /** By value: a list that left the cache comes back as a new object. */
    if (before !== undefined && !isSame(before, data)) {
      changed();
    }
  });
}

/**
 * Compares the settings this tab loaded with the ones the server would send now, stopping at the
 * first difference. The loaded ones stay in use: nothing on the page moves before the reload.
 * Null when no answer is possible, also when the replies were made from different settings: servers
 * that are being updated in turns can each answer one of the requests.
 */
export async function compareSettings(client: QueryClient): Promise<SettingsCheck | null> {
  if (!client.getQueryData<TStartupConfig>(startupConfigKey(true))) {
    return null;
  }
  const { data: config, settings } = await dataService.peekStartupConfig();
  /** Read after each reply: the tab can load newer values of its own while it waits. */
  const loaded = client.getQueryData<TStartupConfig>(startupConfigKey(true));
  if (!settings || !loaded) {
    return null;
  }
  if (!isSame(comparable(loaded), comparable(normalizeStartupConfigModelSpecs(config)))) {
    return { settings, differs: true };
  }

  if (client.getQueryData<TEndpointsConfig>([QueryKeys.endpoints])) {
    const current = await dataService.peekEndpoints();
    if (current.settings !== settings) {
      return null;
    }
    if (!isSame(client.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]), current.data)) {
      return { settings, differs: true };
    }
  }

  if (Object.keys(loadedModels(client)).length === 0) {
    return { settings, differs: false };
  }
  const { data: current, settings: source } = await dataService.peekModels();
  if (source !== settings) {
    return null;
  }
  const models = loadedModels(client);
  return {
    settings,
    differs: Object.keys(models).some((name) => !isSame(models[name], current[name] ?? [])),
  };
}
