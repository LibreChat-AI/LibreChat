import { logger } from '@librechat/data-schemas';
import type { MessageMethods } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

type Artifact = { file_id?: string; filepath?: string; filename?: string };

/** De-duplicate a merged attachment list by a stable artifact identity. */
function mergeArtifacts(existing: Artifact[], incoming: Artifact[]): Artifact[] {
  const seen = new Set<string>();
  return [...existing, ...incoming].filter((artifact) => {
    if (!artifact) return false;
    const key =
      artifact.file_id ?? artifact.filepath ?? artifact.filename ?? JSON.stringify(artifact);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Resolves the current segment's tool artifacts and merges them with any already persisted on
 * the response row. A resumed turn can span multiple pause segments; each rebuilt client has
 * its own artifact promises, so the final save would otherwise overwrite the row's attachments
 * with only the last segment's. When the row cannot be read, `append` tells the save to add to
 * it instead of replacing it.
 */
export async function resolveResumedArtifacts({
  pending,
  getMessages,
  userId,
  conversationId,
  messageId,
}: {
  pending?: Promise<Artifact | null | undefined>[];
  getMessages: MessageMethods['getMessages'];
  userId: string;
  conversationId: string;
  messageId?: string;
}): Promise<{ attachments: Artifact[]; append: boolean }> {
  const settled = Array.isArray(pending) ? await Promise.all(pending) : [];
  const resolved = settled.filter((artifact): artifact is Artifact => !!artifact);
  let existing: Artifact[] = [];
  let append = false;
  if (messageId) {
    try {
      const [row] = await getMessages({ conversationId, messageId, user: userId }, 'attachments');
      existing = Array.isArray(row?.attachments) ? (row.attachments as Artifact[]) : [];
    } catch (error) {
      append = true;
      logger.warn(
        '[resolveResumedArtifacts] Failed to read prior attachments for merge',
        getSafeErrorMetadata(error),
      );
    }
  }
  return { attachments: mergeArtifacts(existing, resolved), append };
}
