import type { PluginNote } from 'librechat-data-provider';
import type { SubmissionAdmission, SubmissionCheck } from '../hooks/submission';
import { findPersonIndex, readTypedText } from './prompt';
import { admitSubmission } from '../hooks/submission';

/** Lets plugins read the person's newest message of an API request. Nobody can be asked there. */
export async function admitRemoteMessage(
  {
    messages,
    ...ids
  }: Pick<SubmissionCheck, 'sessionId' | 'userId'> & {
    messages: readonly { role: string; content?: unknown }[];
  },
  config: Parameters<typeof admitSubmission>[1],
): Promise<SubmissionAdmission> {
  const text = readTypedText(messages[findPersonIndex(messages)]?.content);
  return text.length > 0
    ? admitSubmission({ ...ids, text, quotes: undefined, canAsk: false }, config)
    : { ok: true };
}

/** Keeps with the person's newest message what plugins added, so that it is stored with it. */
export function withNotes<T extends { role: string }>(
  messages: T[],
  pluginContext: PluginNote[] | undefined,
): (T & { pluginContext?: PluginNote[] })[] {
  const index = findPersonIndex(messages);
  return pluginContext?.length
    ? messages.map((message, i) => (i === index ? { ...message, pluginContext } : message))
    : messages;
}
