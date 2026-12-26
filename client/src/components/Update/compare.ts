import { replaceEqualDeep } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { TModelsConfig, TStartupConfig, TEndpointsConfig } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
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

/**
 * Compares the settings this tab loaded with the ones the server would send now, stopping at the
 * first difference. The loaded ones stay in use: nothing on the page moves before the reload.
 * Null when no answer is possible, also when the replies were made from different settings: servers
 * that are being updated in turns can each answer one of the requests.
 */
export async function compareSettings(client: QueryClient): Promise<SettingsCheck | null> {
  const loaded = client.getQueryData<TStartupConfig>(startupConfigKey(true));
  if (!loaded) {
    return null;
  }
  const { data: config, settings } = await dataService.peekStartupConfig();
  if (!settings) {
    return null;
  }
  if (!isSame(comparable(loaded), comparable(normalizeStartupConfigModelSpecs(config)))) {
    return { settings, differs: true };
  }

  const endpoints = client.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
  if (endpoints) {
    const current = await dataService.peekEndpoints();
    if (current.settings !== settings) {
      return null;
    }
    if (!isSame(endpoints, current.data)) {
      return { settings, differs: true };
    }
  }

  const models: TModelsConfig = Object.assign(
    {},
    ...client.getQueriesData<TModelsConfig>([QueryKeys.models]).map(([, data]) => data),
  );
  const names = Object.keys(models);
  if (names.length === 0) {
    return { settings, differs: false };
  }
  const { data: current, settings: source } = await dataService.peekModels();
  if (source !== settings) {
    return null;
  }
  return { settings, differs: names.some((name) => !isSame(models[name], current[name] ?? [])) };
}
