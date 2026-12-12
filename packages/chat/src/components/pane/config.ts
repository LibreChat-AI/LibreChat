import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import type { ChatBackend } from '../../core/transport/backend';
import { backendId } from './backend';

/** The deployment's `interface` settings, as the startup config reports them. */
export type ChatInterface = NonNullable<TStartupConfig['interface']>;

/**
 * The deployment's `interface` settings, read once per backend and shared by every reader: `null`
 * when the server reports none, `undefined` until they load or while `enabled` is off.
 */
export function useChatInterface(
  backend: Pick<ChatBackend, 'getStartupConfig'> | undefined,
  enabled = true,
): ChatInterface | null | undefined {
  const { data } = useQuery({
    queryKey: [QueryKeys.startupConfig, backendId(backend)],
    enabled: backend != null && enabled,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      if (!backend) return null;
      const config = await backend.getStartupConfig(signal);
      return config?.interface ?? null;
    },
  });
  return data;
}
