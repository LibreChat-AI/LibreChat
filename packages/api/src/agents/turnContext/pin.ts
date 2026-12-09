import type { IContextEntry } from '@librechat/data-schemas';

/** What a HITL pause keeps of the turn context, so the resumed run renders the same system prompt. */
export interface TurnContextPin {
  /** The message whose summary the segment starts after; null for the conversation. */
  messageId: string | null;
  /** The anchor itself while this turn's segment may not be stored yet. */
  anchor?: IContextEntry[];
  withheld: string[];
  /** The branch reaches deferred tools through the dispatcher. */
  dispatch?: boolean;
}
