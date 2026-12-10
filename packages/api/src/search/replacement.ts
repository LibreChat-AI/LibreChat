import type { DestinationEvidence } from 'librechat-data-provider';
import type { SearchCandidate, SearchProjection, SearchOwner } from './projection';
import { isSearchOwner, projectSearchCandidate } from './projection';

export type SearchKey = Readonly<Pick<SearchCandidate, 'conversationId' | 'messageId'>>;
export type SearchHit = SearchOwner & SearchKey & Readonly<{ writeId: string }>;
export type IndexedMessage = SearchProjection;

type Authorized = Readonly<{ candidate: SearchCandidate; evidence?: DestinationEvidence }>;

export interface SearchSource {
  /** Resolve current rows, owner access, liveness and fresh inspection evidence from the primary store. */
  read(owner: SearchOwner, keys: readonly SearchKey[]): Promise<readonly Authorized[]>;
  /** Stream an authoritative owner-scoped rebuild snapshot. Failure must reject, not signal EOF. */
  scan(owner: SearchOwner): AsyncIterable<Authorized>;
}

export interface SearchSink {
  /**
   * Serialize refresh and rebuild per owner, taking the fence before reading the source.
   * Publish only after the producer finishes; on failure leave the previous index intact.
   * A rebuild replaces the scope; a refresh replaces just the supplied keys. A missing
   * projection removes that key. Recheck expiry at publication and before ranking, and physically
   * remove expired projections under the source-lifetime retention contract.
   */
  replace(
    owner: SearchOwner,
    keys: readonly SearchKey[] | null,
    produce: () => AsyncIterable<IndexedMessage>,
  ): Promise<void>;
}

const keyOf = ({ conversationId, messageId }: SearchKey) =>
  JSON.stringify([conversationId, messageId]);

export interface ReplacementSearch {
  refresh(owner: SearchOwner, keys: readonly SearchKey[]): Promise<void>;
  rebuild(owner: SearchOwner): Promise<void>;
  hydrate(owner: SearchOwner, hits: readonly SearchHit[]): Promise<IndexedMessage[]>;
}

export function createReplacementSearch({
  source,
  sink,
  now = Date.now,
}: {
  source: SearchSource;
  sink: SearchSink;
  now?: () => number;
}): ReplacementSearch {
  const project = (owner: SearchOwner, { candidate, evidence }: Authorized) =>
    projectSearchCandidate(owner, candidate, evidence, now());

  return {
    async refresh(owner: SearchOwner, keys: readonly SearchKey[]): Promise<void> {
      if (!isSearchOwner(owner) || !keys.length) return;
      const wanted = new Set(keys.map(keyOf));
      await sink.replace(owner, keys, async function* () {
        for (const row of await source.read(owner, keys)) {
          if (!wanted.has(keyOf(row.candidate))) continue;
          const projected = project(owner, row);
          if (projected) yield projected;
        }
      });
    },
    async rebuild(owner: SearchOwner): Promise<void> {
      if (!isSearchOwner(owner)) return;
      await sink.replace(owner, null, async function* () {
        for await (const row of source.scan(owner)) {
          const projected = project(owner, row);
          if (projected) yield projected;
        }
      });
    },
    /** The index supplies only ordered candidates. Never return its text or trust its liveness. */
    async hydrate(owner: SearchOwner, hits: readonly SearchHit[]): Promise<IndexedMessage[]> {
      if (!isSearchOwner(owner)) return [];
      const keys = new Map<string, SearchKey>();
      for (const hit of hits) {
        if (hit.tenantId === owner.tenantId && hit.userId === owner.userId) {
          keys.set(keyOf(hit), { conversationId: hit.conversationId, messageId: hit.messageId });
        }
      }
      if (!keys.size) return [];
      const current = new Map<string, IndexedMessage>();
      for (const row of await source.read(owner, [...keys.values()])) {
        const key = keyOf(row.candidate);
        if (!keys.has(key)) continue;
        const projected = project(owner, row);
        if (projected) current.set(key, projected);
      }
      const results: IndexedMessage[] = [];
      for (const hit of hits) {
        if (hit.tenantId !== owner.tenantId || hit.userId !== owner.userId) continue;
        const key = keyOf(hit);
        const row = current.get(key);
        if (!row || row.writeId !== hit.writeId) continue;
        results.push(row);
        current.delete(key);
      }
      return results;
    },
  };
}
