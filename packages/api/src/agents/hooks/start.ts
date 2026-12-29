import { logger } from '@librechat/data-schemas';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { PluginNote } from 'librechat-data-provider';
import type { ContextUpdateMessage } from '../contextUpdates';
import type { NoteFilters } from './submission';
import type { SessionStart } from './source';
import { findSummaryBoundaryIndex } from '../contextUpdates';
import { getSafeErrorMetadata } from '~/utils/errors';
import { filterPluginNotes } from './submission';
import { getPluginHookSource } from './source';

/** How a stored chat starts whose first turn is still to come, such as a copy. */
export const startStored = (
  db: Pick<ConversationMethods, 'claimSessionStart' | 'saveStartNotes'>,
  user: string,
  conversationId: string,
): Pick<SessionStart, 'isDue' | 'keep'> => ({
  isDue: () => db.claimSessionStart(user, conversationId),
  keep: (notes) => db.saveStartNotes(user, conversationId, notes),
});

/**
 * Tells plugins that a chat starts, once its first message was let through, and gives back what
 * they tell the model. Nothing that goes wrong here keeps the chat from starting.
 */
export async function startSession(
  start: SessionStart,
  config: NoteFilters | undefined,
): Promise<PluginNote[]> {
  let notes: PluginNote[] = [];
  try {
    const said = await getPluginHookSource()?.startSession?.(start);
    notes = filterPluginNotes(said, config).map((note) => ({ ...note, isStart: true }));
    if (notes.length > 0) {
      await start.keep?.(notes);
    }
  } catch (error) {
    logger.error('[pluginHooks] A chat starts without plugins', getSafeErrorMetadata(error));
  }
  return notes;
}

export interface NotedMessage extends ContextUpdateMessage {
  pluginContext?: readonly PluginNote[] | null;
}

const hasStart = (notes: NotedMessage['pluginContext']): boolean =>
  notes?.some((note) => note.isStart === true) === true;

/**
 * Adds what plugins said as the chat started to the notes of a turn whose history does not have it,
 * because the first message was changed, its answer is asked for again, or a summary covers it.
 */
export async function keepStartNotes(
  notes: PluginNote[],
  history: readonly NotedMessage[],
  find: () => Promise<PluginNote[]>,
  config: NoteFilters | undefined,
): Promise<PluginNote[]> {
  if (getPluginHookSource()?.startsSessions?.() !== true) {
    return notes;
  }
  if (hasStart(notes)) {
    return notes;
  }
  const seen = history.slice(findSummaryBoundaryIndex(history));
  if (seen.some((message) => hasStart(message.pluginContext))) {
    return notes;
  }
  return [...filterPluginNotes(await find(), config), ...notes];
}
