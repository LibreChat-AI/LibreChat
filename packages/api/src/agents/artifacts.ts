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

type ResponseRow = { userId: string; conversationId: string; messageId: string };

type ArtifactRead =
  | { ok: true; value: Artifact[] }
  | { ok: false; error: { code: 'attachments_unreadable' } };

/** The attachments a response row shows, trashed files left out. */
async function readArtifacts(
  getMessages: MessageMethods['getMessages'],
  { userId, conversationId, messageId }: ResponseRow,
): Promise<ArtifactRead> {
  try {
    const [row] = await getMessages({ conversationId, messageId, user: userId }, 'attachments');
    return {
      ok: true,
      value: Array.isArray(row?.attachments) ? (row.attachments as Artifact[]) : [],
    };
  } catch (error) {
    logger.warn(
      '[resumedArtifacts] Failed to read the attachments of a response',
      getSafeErrorMetadata(error),
    );
    return { ok: false, error: { code: 'attachments_unreadable' } };
  }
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
  const existing: ArtifactRead = messageId
    ? await readArtifacts(getMessages, { userId, conversationId, messageId })
    : { ok: true, value: [] };
  return {
    attachments: mergeArtifacts(existing.ok ? existing.value : [], resolved),
    append: !existing.ok,
  };
}

/**
 * Gives the published response the files its row holds, after a save that added to a row it
 * could not read first. The row is read again because `getMessages` leaves trashed files out,
 * unlike the row a save returns. If that read fails too, the response keeps this segment's files.
 */
export async function publishHeldArtifacts({
  append,
  response,
  getMessages,
  userId,
}: {
  append: boolean;
  response: { conversationId: string; messageId: string; attachments?: Artifact[] };
  getMessages: MessageMethods['getMessages'];
  userId: string;
}): Promise<void> {
  if (!append) return;
  const { conversationId, messageId } = response;
  const held = await readArtifacts(getMessages, { userId, conversationId, messageId });
  if (held.ok && held.value.length) response.attachments = held.value;
}
