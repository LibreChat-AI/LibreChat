import type { TMemoryConfig } from 'librechat-data-provider';
import type { MemoryProvider } from './mem0';
import { createMem0Provider } from './mem0';

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export type MemorySelection =
  | { kind: 'mongo' }
  | { kind: 'mem0'; provider: MemoryProvider }
  | { kind: 'unavailable' };

/**
 * `mongo` keeps the built-in store. `unavailable` means Mem0 was selected but
 * its URL cannot be called, so callers must not fall through to Mongo.
 */
export function selectMemoryProvider(
  config: TMemoryConfig | undefined,
  deps: { fetch?: FetchImpl } = {},
): MemorySelection {
  if (config?.provider !== 'mem0') {
    return { kind: 'mongo' };
  }
  const provider = createMem0Provider({
    apiUrl: config.mem0?.apiUrl ?? '',
    apiKey: config.mem0?.apiKey,
    timeoutMs: config.mem0?.timeoutMs,
    retries: config.mem0?.retries,
    limit: config.mem0?.maxRetrievedMemories,
    threshold: config.mem0?.scoreThreshold,
    fetch: deps.fetch,
  });
  return provider ? { kind: 'mem0', provider } : { kind: 'unavailable' };
}

export type {
  MemoryMessage,
  MemoryProvider,
  MemoryQuery,
  MemoryRecord,
  MemoryResult,
} from './mem0';
