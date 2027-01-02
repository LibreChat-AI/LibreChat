import type { IContextEntry } from '@librechat/data-schemas';

/** What a HITL pause keeps of the turn context, so the resumed run renders the same system prompt. */
export interface TurnContextPin {
  /** The message whose summary the segment starts after; null for the conversation. */
  messageId: string | null;
  /** The anchor itself while this turn's segment may not be stored yet. */
  anchor?: IContextEntry[];
  withheld: string[];
  /** Whose memories the turn read, and their versions; absent without any. */
  memory?: { userId: string; sources: string[] };
  /** True when any checkpointed message in the paused turn carried memory updates. */
  hasMemoryUpdates?: boolean;
  /** Rendered memory update lines carried in checkpointed history, for resume PII inspection. */
  memoryUpdates?: string[];
  /** True when memory stays live per agent instead of entering the shared transcript ledger. */
  keepLiveMemory?: boolean;
  /** True when the paused turn enabled the SDK tool dispatcher for its segment. */
  dispatch?: boolean;
  /** The changes of tool groups and skills that checkpointed messages tell of. */
  updates?: IContextEntry[];
}

/** What outlives the prompt of a run that does not go through web chat's client. */
export interface TurnContextRecord {
  /** What a pause has to keep. */
  pin?: TurnContextPin;
  /** Keeps what the conversation's prompts start from. Call once the turn's messages are stored. */
  storeAnchor(): Promise<void>;
}
