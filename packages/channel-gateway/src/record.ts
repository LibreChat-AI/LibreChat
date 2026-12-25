import type { SlackEnvelope } from './events';
import type { Logger } from './types';
import { isSlackMessage, isSlackNotice } from './events';

/** Decisions an operator has to look at. */
const problems = new Set([
  'failed',
  'refused',
  'app_not_found',
  'workspace_not_found',
  'invalid_signature',
  'invalid_payload',
  'payload_too_large',
  'notice_undelivered',
]);
/** What a gateway ignores all day: its own and other bots' messages, edits and other events. */
const routine = new Set(['own_message', 'bot_message', 'message_notice', 'unsupported_event']);
const eventName = /^[a-z0-9_.]{1,64}$/;

/** Why an event starts nothing. Never anything from the event itself. */
export function ignoredReason(event: SlackEnvelope['event'], botUserId?: string): string {
  if (botUserId && event.user === botUserId) return 'own_message';
  if (event.bot_id) return 'bot_message';
  if (isSlackNotice(event)) return 'message_notice';
  if (!isSlackMessage(event)) return 'unsupported_event';
  if (!event.user) return 'no_sender';
  return 'empty_message';
}

/**
 * The one log line of a delivery: event type, app and what was decided. It never carries message
 * text, names, user or channel IDs, or tokens.
 */
export class EventRecord {
  private type = 'unknown';
  private decision = 'failed';
  private reason?: string;

  constructor(private app = '') {}

  describe(type: string): void {
    this.type = eventName.test(type) ? type : 'other';
  }

  event({ type, channel_type }: Pick<SlackEnvelope['event'], 'type' | 'channel_type'>): void {
    this.describe(type === 'message' && channel_type ? `message.${channel_type}` : type);
  }

  /** The application of a verified request or a configured installation. */
  installation(app: string): void {
    this.app = app;
  }

  decide(decision: string, reason?: string): void {
    this.decision = decision;
    this.reason = reason;
  }

  write(log: Logger): void {
    const fields = {
      type: this.type,
      ...(this.app ? { app: this.app } : {}),
      decision: this.decision,
      ...(this.reason ? { reason: this.reason } : {}),
    };
    if (problems.has(this.decision)) log.warn('slack_event', fields);
    else if (this.type.startsWith('reaction_') || (this.reason && routine.has(this.reason)))
      log.debug?.('slack_event', fields);
    else log.info('slack_event', fields);
  }
}

/** Runs one delivery and writes its line, also when it throws. */
export function recorded<A extends unknown[], R>(
  log: Logger,
  deliver: (record: EventRecord, ...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const record = new EventRecord();
    try {
      return await deliver(record, ...args);
    } finally {
      record.write(log);
    }
  };
}
