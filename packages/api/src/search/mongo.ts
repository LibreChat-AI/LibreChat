import type { DestinationEvidence, DestinationWrite } from 'librechat-data-provider';
import type { SearchSourceRow, SearchSourceStorage } from '@librechat/data-schemas';
import type { SearchCandidate, SearchOwner } from './projection';
import type { SearchSource } from './replacement';
import { isSearchOwner, searchDestination } from './projection';

type Evidence = (write: DestinationWrite) => Promise<DestinationEvidence | undefined>;
type Row = Awaited<ReturnType<SearchSource['read']>>[number];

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
  async function authorize(owner: SearchOwner, row: SearchSourceRow): Promise<Row | undefined> {
    if (
      !evidence ||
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
    const candidate: SearchCandidate = {
      tenantId: owner.tenantId,
      userId: owner.userId,
      conversationId: row.conversationId,
      messageId: row.messageId,
      source: row.isCreatedByUser ? 'user_message' : 'assistant_reply',
      revision: JSON.stringify([row.id, row.updatedAt, row.privacyRevision]),
      text: row.text,
      expiresAt,
    };
    const proof = await evidence(searchDestination(candidate));
    if (proof) return { candidate, evidence: proof };
  }

  return {
    async read(owner, keys) {
      if (!evidence || !isSearchOwner(owner) || !keys.length) return [];
      const rows = await storage.read(owner, keys);
      const results = await Promise.all(rows.map((row) => authorize(owner, row)));
      return results.filter((row) => row != null);
    },
    async *scan(owner) {
      if (!evidence || !isSearchOwner(owner)) return;
      for await (const row of storage.scan(owner)) {
        const result = await authorize(owner, row);
        if (result) yield result;
      }
    },
  };
}
