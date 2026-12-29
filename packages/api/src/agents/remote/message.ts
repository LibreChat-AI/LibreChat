import type { PluginNote } from 'librechat-data-provider';
import type { SubmissionAdmission, SubmissionCheck } from '../hooks/submission';
import type { SessionStart } from '../hooks/source';
import { findNotedIndex, findPersonIndex, readTypedText } from './prompt';
import { admitSubmission } from '../hooks/submission';
import { startSession } from '../hooks/start';

/**
 * Lets plugins read the person's newest message of an API request. Nobody can be asked there.
 * Tells them of a conversation that starts too, with or without such a message.
 */
export async function admitRemoteMessage(
  {
    messages,
    start,
    ...ids
  }: Pick<SubmissionCheck, 'userId' | 'sessionId'> & {
    start: Omit<SessionStart, 'sessionId'>;
    messages: readonly { role: string; content?: unknown }[];
  },
  config: Parameters<typeof admitSubmission>[1],
): Promise<SubmissionAdmission> {
  const text = readTypedText(messages[findPersonIndex(messages)]?.content);
  const admission: SubmissionAdmission =
    text.length > 0
      ? await admitSubmission({ ...ids, text, quotes: undefined, canAsk: false }, config)
      : { ok: true };
  if (!admission.ok) {
    return admission;
  }
  const notes = await startSession({ sessionId: ids.sessionId, ...start }, config);
  return notes.length > 0
    ? { ok: true, pluginContext: [...notes, ...(admission.pluginContext ?? [])] }
    : admission;
}

/** Keeps with the message that `findNotedIndex` names what plugins added, so that it is stored with it. */
export function withNotes<T extends { role: string }>(
  messages: T[],
  pluginContext: PluginNote[] | undefined,
): (T & { pluginContext?: PluginNote[] })[] {
  const index = findNotedIndex(messages);
  return pluginContext?.length
    ? messages.map((message, i) => (i === index ? { ...message, pluginContext } : message))
    : messages;
}
