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
 */
export async function compareSettings(client: QueryClient): Promise<SettingsCheck | null> {
  const loaded = client.getQueryData<TStartupConfig>(startupConfigKey(true));
  if (!loaded) {
    return null;
  }
  const { config, settings } = await dataService.peekStartupConfig();
  if (!settings) {
    return null;
  }
  if (!isSame(comparable(loaded), comparable(normalizeStartupConfigModelSpecs(config)))) {
    return { settings, differs: true };
  }

  const endpoints = client.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
  if (endpoints && !isSame(endpoints, await dataService.getAIEndpoints())) {
    return { settings, differs: true };
  }

  const models: TModelsConfig = Object.assign(
    {},
    ...client.getQueriesData<TModelsConfig>([QueryKeys.models]).map(([, data]) => data),
  );
  const names = Object.keys(models);
  if (names.length === 0) {
    return { settings, differs: false };
  }
  const current = await dataService.getModels();
  return { settings, differs: names.some((name) => !isSame(models[name], current[name] ?? [])) };
}
