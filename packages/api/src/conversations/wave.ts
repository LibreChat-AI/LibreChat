import type { CheckpointDeletion } from '../agents/checkpoints/deletion';
import type { ChatFiles } from './trash';

/**
 * What has to happen before a wave of chats is deleted: its runs stop, between two captures of the
 * checkpoints they own, and then the files it carries are noted while its messages still exist.
 */
export function prepareWave(
  deletion: Pick<CheckpointDeletion, 'remember'>,
  files: Pick<ChatFiles, 'collect'>,
  drain: (conversationIds: string[]) => Promise<void>,
): (conversationIds: string[]) => Promise<void> {
  return async (conversationIds) => {
    await deletion.remember(conversationIds);
    await drain(conversationIds);
    await deletion.remember(conversationIds);
    await files.collect(conversationIds);
  };
}
