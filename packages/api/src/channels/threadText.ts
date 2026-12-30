import {
  CHANNEL_SUMMARIZE_EVENT_PREFIX,
  CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX,
} from 'librechat-data-provider';
import type { ChannelRunAdmission } from 'librechat-data-provider';
import type { AgentChannelRecord } from '@librechat/data-schemas';

/* The gateway writes the summary request. Ask includes the message the person quoted. */
export function channelMessageText({
  eventId,
  input,
}: Pick<ChannelRunAdmission, 'eventId' | 'input'>): string {
  if (eventId.startsWith(CHANNEL_SUMMARIZE_EVENT_PREFIX) || !input.trim()) return '';
  return input;
}

type Connection = Pick<AgentChannelRecord, 'threadContext'>;

/**
 * Whether the text of a thread may reach a run. LibreChat can't tell whose messages it holds, so
 * for `own` the gateway has to state that it kept only the asker's; an older gateway doesn't.
 */
export function allowsThreadText({ threadContext }: Connection, own?: boolean): boolean {
  if (threadContext === 'off') return false;
  return threadContext !== 'own' || own === true;
}

/**
 * The same for a run whose input is the text of a thread. Its event ID says so, also while the
 * text waits for an account link or is tried again, so a setting that changed meanwhile holds.
 */
export function allowsEvent(channel: Connection, eventId: string): boolean {
  if (!eventId.startsWith(CHANNEL_SUMMARIZE_EVENT_PREFIX)) return true;
  return allowsThreadText(channel, eventId.startsWith(CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX));
}

/** The event ID of another try, which keeps what the first one says about its text. */
export function retryEventId({ eventId, runId }: { eventId: string; runId: string }): string {
  const prefix = [CHANNEL_SUMMARIZE_OWN_EVENT_PREFIX, CHANNEL_SUMMARIZE_EVENT_PREFIX].find(
    (entry) => eventId.startsWith(entry),
  );
  return `${prefix ?? ''}retry:${runId}`;
}
