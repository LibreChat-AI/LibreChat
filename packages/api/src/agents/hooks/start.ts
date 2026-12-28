import { logger } from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import type { NoteFilters } from './submission';
import type { SessionStart } from './source';
import { getSafeErrorMetadata } from '~/utils/errors';
import { filterPluginNotes } from './submission';
import { getPluginHookSource } from './source';

/**
 * Tells plugins that a chat starts, once its first message was let through, and gives back what
 * they tell the model. Nothing that goes wrong here keeps the chat from starting.
 */
export async function startSession(
  start: SessionStart,
  config: NoteFilters | undefined,
): Promise<PluginNote[]> {
  try {
    const notes = await getPluginHookSource()?.startSession?.(start);
    return filterPluginNotes(notes, config);
  } catch (error) {
    logger.error('[pluginHooks] Plugins missed a chat that starts', getSafeErrorMetadata(error));
    return [];
  }
}
