import type { DestinationEvidence, DestinationWrite } from 'librechat-data-provider';
import type { SearchSourceRow, SearchSourceStorage } from '@librechat/data-schemas';
import type { SearchCandidate, SearchOwner } from './projection';
import type { SearchSource } from './replacement';
import type { SearchCandidates } from './live';
import { isSearchOwner, searchDestination } from './projection';

type Evidence = (write: DestinationWrite) => Promise<DestinationEvidence | undefined>;
type Row = Awaited<ReturnType<SearchSource['read']>>[number];

/** Canonical candidates are not authorized until the current search policy inspects them. */
export function createMongoSearchCandidates(
  storage: SearchSourceStorage,
  now: () => number = Date.now,
): SearchCandidates {
  function candidate(owner: SearchOwner, row: SearchSourceRow): SearchCandidate | undefined {
    if (
      typeof row.text !== 'string' ||
      !row.text ||
      typeof row.isCreatedByUser !== 'boolean' ||
      !row.conversationId ||
      !row.messageId
    ) {
      return;
    }
    let expiresAt: number | null = null;
    for (const date of [row.expiredAt, row.conversationExpiredAt, row.retentionDeadline]) {
      if (date == null) continue;
      if (!(date instanceof Date)) return;
      const deadline = date.getTime();
      if (!Number.isFinite(deadline)) return;
      if (expiresAt === null || deadline < expiresAt) expiresAt = deadline;
    }
    const time = now();
    if (!Number.isFinite(time) || (expiresAt !== null && expiresAt <= time)) return;
    return {
      tenantId: owner.tenantId,
      userId: owner.userId,
      conversationId: row.conversationId,
      messageId: row.messageId,
      source: row.isCreatedByUser ? 'user_message' : 'assistant_reply',
      revision: JSON.stringify([row.id, row.updatedAt, row.privacyRevision]),
      text: row.text,
      expiresAt,
    };
  }

  return {
    async read(owner, keys) {
      if (!isSearchOwner(owner) || !keys.length) return [];
      return (await storage.read(owner, keys))
        .map((row) => candidate(owner, row))
        .filter((row) => row != null);
    },
    async *scan(owner) {
      if (!isSearchOwner(owner)) return;
      for await (const row of storage.scan(owner)) {
        const current = candidate(owner, row);
        if (current) yield current;
      }
    },
  };
}

/** The evidence reader resolves prior inspection of this exact write, not a storage or redaction flag. */
export function createMongoSearchSource({
  storage,
  evidence,
  now = Date.now,
}: {
  storage: SearchSourceStorage;
  evidence?: Evidence;
  now?: () => number;
}): SearchSource {
  const candidates = createMongoSearchCandidates(storage, now);
  async function authorize(candidate: SearchCandidate): Promise<Row | undefined> {
    const proof = await evidence?.(searchDestination(candidate));
    if (proof) return { candidate, evidence: proof };
  }
  return {
    async read(owner, keys) {
      if (!evidence) return [];
      const results = await Promise.all((await candidates.read(owner, keys)).map(authorize));
      return results.filter((row) => row != null);
    },
    async *scan(owner) {
      if (!evidence) return;
      for await (const candidate of candidates.scan(owner)) {
        const result = await authorize(candidate);
        if (result) yield result;
      }
    },
  };
}
