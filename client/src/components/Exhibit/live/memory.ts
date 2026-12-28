import { QueryKeys } from 'librechat-data-provider';
import type { TLiveResult } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { LiveValue } from './desk';

/** Characters of all results together. The one that was not used for longest goes first. */
const MAX_TOTAL = 8 * 1024 * 1024;

interface Kept {
  result: TLiveResult;
  size: number;
  /** When it was read from the server. */
  at: number;
  usedAt: number;
}

/** One call with its values, of one person and one version. */
export type ResultKey = readonly [
  QueryKeys.artifactLive,
  userId: string,
  artifactId: string,
  version: number,
  name: string,
  params: string,
];

export const resultKey = (
  page: { userId: string; artifactId: string; version: number },
  name: string,
  params: Record<string, LiveValue>,
): ResultKey => [
  QueryKeys.artifactLive,
  page.userId,
  page.artifactId,
  page.version,
  name,
  JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))),
];

/**
 * Results of live artifacts, kept with what else LibreChat has loaded, which signing out empties. A
 * page never has them, only what it asked for. Nothing of this is written to disk.
 */
export function createMemory(client: QueryClient) {
  const cache = client.getQueryCache();
  const all = () => cache.findAll([QueryKeys.artifactLive]);

  return {
    /** The result, if it was read less than `maxAge` milliseconds ago. */
    read(key: ResultKey, maxAge: number): Kept | undefined {
      const kept = client.getQueryData<Kept>(key);
      const now = Date.now();
      if (!kept || now - kept.at >= maxAge) {
        return undefined;
      }
      client.setQueryData<Kept>(key, { ...kept, usedAt: now });
      return kept;
    },

    keep(key: ResultKey, result: TLiveResult, size: number): void {
      const now = Date.now();
      client.setQueryData<Kept>(key, { result, size, at: now, usedAt: now });
      const known = all().flatMap((query) => {
        const kept = client.getQueryData<Kept>(query.queryKey);
        return kept ? [{ query, kept }] : [];
      });
      let total = known.reduce((sum, { kept }) => sum + kept.size, 0);
      known.sort((a, b) => a.kept.usedAt - b.kept.usedAt);
      for (const { query, kept } of known) {
        if (total <= MAX_TOTAL) {
          break;
        }
        total -= kept.size;
        cache.remove(query);
      }
    },

    /** Of one artifact, or of all. Those read less than `spare` milliseconds ago can be left. */
    forget(artifactId?: string, spare = 0): number {
      const now = Date.now();
      const old = all().filter(({ queryKey }) => {
        const kept = client.getQueryData<Kept>(queryKey);
        const isMeant = artifactId === undefined || queryKey[2] === artifactId;
        return isMeant && (spare === 0 || !kept || now - kept.at >= spare);
      });
      old.forEach((query) => cache.remove(query));
      return old.length;
    },
  };
}

export type Memory = ReturnType<typeof createMemory>;
