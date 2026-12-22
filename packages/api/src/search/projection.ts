import { createHash } from 'node:crypto';
import { decideDestinationWrite } from 'librechat-data-provider';
import { SYSTEM_TENANT_ID, isReservedTenantId } from '@librechat/data-schemas';
import type { DestinationEvidence, DestinationWrite } from 'librechat-data-provider';

export type SearchOwner = Readonly<{ tenantId: string; userId: string }>;

export type SearchCandidate = SearchOwner &
  Readonly<{
    conversationId: string;
    messageId: string;
    revision: string;
    source: 'user_message' | 'assistant_reply';
    text: string;
    expiresAt: number | null;
  }>;

export type SearchProjection = Omit<SearchCandidate, 'source'> & Readonly<{ writeId: string }>;

/** The inspector must bind evidence to the exact bytes and deadline it approved. */
export function searchDestination(candidate: SearchCandidate): DestinationWrite {
  const writeId = createHash('sha256')
    .update(
      JSON.stringify([
        candidate.tenantId,
        candidate.userId,
        candidate.conversationId,
        candidate.messageId,
        candidate.revision,
        candidate.source,
        candidate.text,
        candidate.expiresAt,
      ]),
    )
    .digest('hex');
  return {
    destination: 'search_index',
    source: candidate.source,
    payload: 'canonical_text',
    scope: 'owner',
    binding: { tenantId: candidate.tenantId, scopeId: candidate.userId, writeId },
  };
}

/** Receives an authoritative current row projection, never text returned by a search index. */
export function projectSearchCandidate(
  owner: SearchOwner,
  candidate: SearchCandidate,
  evidence: DestinationEvidence | undefined,
  now: number,
): SearchProjection | undefined {
  const { tenantId, userId, conversationId, messageId, revision, text, expiresAt } = candidate;
  if (
    !isSearchOwner(owner) ||
    tenantId !== owner.tenantId ||
    userId !== owner.userId ||
    !conversationId ||
    !messageId ||
    !revision ||
    !text ||
    !Number.isFinite(now) ||
    (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now))
  ) {
    return;
  }
  const write = searchDestination(candidate);
  const decision = decideDestinationWrite(write, evidence);
  if (!decision.ok || decision.retention !== 'source_lifetime') {
    return;
  }
  return {
    tenantId,
    userId,
    conversationId,
    messageId,
    revision,
    text,
    expiresAt,
    writeId: write.binding.writeId,
  };
}

export function isSearchOwner({ tenantId, userId }: SearchOwner): boolean {
  return !!tenantId && !!userId && tenantId !== SYSTEM_TENANT_ID && !isReservedTenantId(tenantId);
}
