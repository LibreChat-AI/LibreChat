import type { TAutomationLimits } from 'librechat-data-provider';

/** What the automation tools read of the request their run came with. */
export interface RunFacts {
  /** The zone the person's client named, unchecked. */
  timezone?: string;
  /** The schedule the run belongs to. */
  scheduleId?: string;
  /** Whether the chat stays, as far as the request says so. */
  isKept?: boolean;
  /** Whether the run's own turn saves the chat, which so may not be stored yet. */
  savesChat?: boolean;
  /** Whether others than the person can read the answer. */
  isShared: boolean;
  /** Whether the chat runs in Slack or Discord. */
  inChannel: boolean;
}

/** One call of an automation tool, in full, for the process that executes it. */
export interface AutomationCall extends RunFacts {
  tool: string;
  args: Record<string, unknown>;
  agentId: string;
  conversationId?: string;
  /** Recognises a call that a resumed run executes again. */
  key?: string;
  /** The model's id of the call, which a person's decision about it is stored under. */
  toolCallId?: string;
  limits: TAutomationLimits;
  /** Why this run may create nothing, when it may not. */
  noCreate?: { code: string; message: string };
}
