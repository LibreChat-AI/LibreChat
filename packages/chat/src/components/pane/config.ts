import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, resolveLocalizedString } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import type { ChatBackend } from '../../core/transport/backend';
import { backendId } from './backend';

/** The deployment's `interface` settings, as the startup config reports them. */
export type ChatInterface = NonNullable<TStartupConfig['interface']>;

type Config = Awaited<ReturnType<ChatBackend['getStartupConfig']>>;
type ConfigBackend = Pick<ChatBackend, 'getStartupConfig'>;

/** The startup config, read once per backend and shared by every reader. */
function useStartupConfig<T>(
  backend: ConfigBackend | undefined,
  enabled: boolean,
  select: (config: Config | null) => T,
): T | undefined {
  const { data } = useQuery({
    queryKey: [QueryKeys.startupConfig, backendId(backend)],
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
