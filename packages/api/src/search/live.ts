import { createPostgresSearchStore, tenantStorage } from '@librechat/data-schemas';
import type { PostgresDatabase } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { IndexedMessage, SearchKey, SearchSource } from './replacement';
import type { SearchCandidate, SearchOwner } from './projection';
import type { SearchPolicy } from './evidence';
import { createReplacementSearch } from './replacement';
import { createSearchInspector } from './evidence';
import { isSearchOwner } from './projection';

/** The primary-store adapter must select owner-visible canonical text only, never sidecars or parts. */
export interface SearchCandidates {
  read(owner: SearchOwner, keys: readonly SearchKey[]): Promise<readonly SearchCandidate[]>;
  scan(owner: SearchOwner): AsyncIterable<SearchCandidate>;
}

export interface ProtectedSearch {
  refresh(owner: SearchOwner, keys: readonly SearchKey[]): Promise<void>;
  rebuild(owner: SearchOwner): Promise<void>;
  search(owner: SearchOwner, query: string, limit: number): Promise<IndexedMessage[]>;
  prune(owner: SearchOwner): Promise<void>;
}

function authorized(owner: SearchOwner): boolean {
  const context = tenantStorage.getStore();
  return (
    isSearchOwner(owner) &&
    (context?.tenantId == null || context.tenantId === owner.tenantId) &&
    (context?.userId == null || context.userId === owner.userId)
  );
}

/** Adapter only. Provisioning, scope discovery, reconciliation and scheduling belong to its host. */
export function createProtectedSearch({
  config,
  db,
  candidates,
  resolvePolicy,
}: {
  config?: Pick<NonNullable<TCustomConfig['protectedSearch']>, 'enabled'>;
  db: PostgresDatabase;
  candidates: SearchCandidates;
  /** Resolve current trusted owner policy; undefined means withheld, rejection is an outage. */
  resolvePolicy(owner: SearchOwner): Promise<SearchPolicy | undefined>;
}): ProtectedSearch | undefined {
  if (config?.enabled !== true) return;

  const sink = createPostgresSearchStore(db);
  async function authorize(owner: SearchOwner) {
    const inspect = createSearchInspector(await resolvePolicy(owner));
    if (!inspect) return;
    return (candidate: SearchCandidate) => {
      if (candidate.tenantId !== owner.tenantId || candidate.userId !== owner.userId) return;
      const evidence = inspect(candidate);
      if (evidence) return { candidate, evidence };
    };
  }

  const source: SearchSource = {
    async read(owner, keys) {
      const inspect = await authorize(owner);
      if (!inspect) return [];
      const rows = [];
      for (const candidate of await candidates.read(owner, keys)) {
        const row = inspect(candidate);
        if (row) rows.push(row);
      }
      return rows;
    },
    async *scan(owner) {
      const inspect = await authorize(owner);
      if (!inspect) return;
      for await (const candidate of candidates.scan(owner)) {
        const row = inspect(candidate);
        if (row) yield row;
      }
    },
  };
  const replacement = createReplacementSearch({ source, sink });
  return {
    async refresh(owner, keys) {
      if (authorized(owner)) await replacement.refresh(owner, keys);
    },
    async rebuild(owner) {
      if (authorized(owner)) await replacement.rebuild(owner);
    },
    async search(owner, query, limit) {
      if (!authorized(owner) || !query.trim() || !Number.isSafeInteger(limit) || limit <= 0) {
        return [];
      }
      const hits = await sink.rank(owner, query, limit);
      return replacement.hydrate(owner, hits);
    },
    async prune(owner) {
      if (authorized(owner)) await sink.prune(owner);
    },
  };
}
