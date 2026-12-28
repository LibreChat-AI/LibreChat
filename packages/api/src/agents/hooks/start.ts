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
    return filterPluginNotes(notes, config).map((note) => ({ ...note, isStart: true }));
  } catch (error) {
    logger.error('[pluginHooks] Plugins missed a chat that starts', getSafeErrorMetadata(error));
    return [];
  }
}

interface NotedMessage {
  pluginContext?: readonly PluginNote[] | null;
}

const hasStart = (notes: NotedMessage['pluginContext']): boolean =>
  notes?.some((note) => note.isStart === true) === true;

/**
 * Adds what plugins said as the chat started to the notes of a turn whose history does not have it,
 * because the first message was changed, its answer is asked for again, or the chat was shortened.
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
  if (hasStart(notes) || history.some((message) => hasStart(message.pluginContext))) {
    return notes;
  }
  return [...filterPluginNotes(await find(), config), ...notes];
}
