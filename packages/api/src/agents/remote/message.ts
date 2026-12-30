import type { PluginNote } from 'librechat-data-provider';
import type { SubmissionAdmission, SubmissionCheck } from '../hooks/submission';
import type { SessionStart } from '../hooks/source';
import { findNotedIndex, readTypedText } from './prompt';
import { admitSubmission } from '../hooks/submission';
import { getPluginHookSource } from '../hooks/source';
import { startSession } from '../hooks/start';

const ANSWERS: ReadonlySet<string> = new Set(['assistant', 'tool']);

/**
 * Lets plugins read the person's newest message of an API request, or its instructions where no
 * person speaks. One with only images or files is read as an empty text. An answer or the result
 * of a tool is nobody's message. Nobody can be asked here. Plugins hear of a conversation that
 * starts too.
 */
export async function admitRemoteMessage(
  {
    messages,
    channelMessage,
    start,
    ...ids
  }: Pick<SubmissionCheck, 'userId' | 'sessionId'> & {
    channelMessage?: () => Promise<string | undefined>;
    start: Omit<SessionStart, 'sessionId'>;
    messages: readonly { role: string; content?: unknown }[];
  },
  config: Parameters<typeof admitSubmission>[1],
): Promise<SubmissionAdmission> {
  const message = messages[findNotedIndex(messages)];
  const text =
    channelMessage && getPluginHookSource()?.submissionPlugins?.()
      ? await channelMessage()
      : undefined;
  const admission: SubmissionAdmission =
    message !== undefined && !ANSWERS.has(message.role)
      ? await admitSubmission(
          {
            ...ids,
            text: text ?? readTypedText(message.content),
            quotes: undefined,
            canAsk: false,
          },
          config,
        )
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
