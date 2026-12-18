import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, resolveLocalizedString } from 'librechat-data-provider';
import type { TModelSpec, TStartupConfig } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { ChatBackend } from '../../core/transport/backend';
import { backendId } from './backend';

/** The deployment's `interface` settings, as the startup config reports them. */
export type ChatInterface = NonNullable<TStartupConfig['interface']>;

type Config = Awaited<ReturnType<ChatBackend['getStartupConfig']>>;
type ConfigBackend = Pick<ChatBackend, 'getStartupConfig'>;

const startupKey = (backend: ConfigBackend | undefined) => [
  QueryKeys.startupConfig,
  backendId(backend),
];

/** The startup config, read once per backend and shared by every reader. */
function useStartupConfig<T>(
  backend: ConfigBackend | undefined,
  enabled: boolean,
  select: (config: Config | null) => T,
): T | undefined {
  const { data } = useQuery({
    queryKey: startupKey(backend),
    enabled: backend != null && enabled,
    staleTime: Infinity,
    queryFn: async ({ signal }) => (await backend?.getStartupConfig(signal)) ?? null,
    select,
  });
  return data;
}

const readInterface = (config: Config | null): ChatInterface | null => config?.interface ?? null;

/**
 * The deployment's `interface` settings: `null` when the server reports none, `undefined` until
 * they load or while `enabled` is off.
 */
export function useChatInterface(
  backend: ConfigBackend | undefined,
  enabled = true,
): ChatInterface | null | undefined {
  return useStartupConfig(backend, enabled, readInterface);
}

/** The label the deployment gives a model spec, which the server also stores on its replies:
 *  `undefined` until it loads, `null` for a spec the startup config leaves out, as it does those
 *  kept out of the model menu. */
export function useSpecLabel(
  backend: ConfigBackend,
  spec: string | undefined,
): string | null | undefined {
  const { language } = useTranslation().i18n;
  const select = useCallback(
    (config: Config | null) => {
      const label = config?.modelSpecs?.list?.find(({ name }) => name === spec)?.label;
      return label ? resolveLocalizedString(label, language, spec) : null;
    },
    [spec, language],
  );
  return useStartupConfig(backend, spec != null, select);
}

/** What a model spec sets besides where its turns go. */
export type SpecPreset = Omit<TModelSpec['preset'], 'endpoint' | 'codeApprovalMode'>;

/**
 * Reads what a model spec presets, such as an output limit, which the server leaves to the client to
 * send. Nothing for a spec the startup config leaves out, or when the config cannot be read. A turn
 * waits for this, so a config that has not loaded is asked for once, without the retries.
 */
export async function readSpecPreset(
  client: QueryClient,
  backend: ConfigBackend,
  spec: string,
): Promise<SpecPreset | undefined> {
  const config =
    client.getQueryData<Config | null>(startupKey(backend)) ??
    (await backend.getStartupConfig().catch(() => null));
  const preset = config?.modelSpecs?.list?.find(({ name }) => name === spec)?.preset;
  if (!preset) return undefined;
  // Code approval comes from the conversation or host, independently of model selection.
  const { endpoint: _endpoint, codeApprovalMode: _codeApprovalMode, ...settings } = preset;
  return settings;
}
