import type { ChatFailureCause } from '../../core/errors/cause';
import type { ChatTarget } from './target';

/** How a turn was started: a new message, a prompt edited and sent again, or a reply's own Regenerate
 *  or Continue. */
export type ChatTurnTrigger = 'send' | 'edit' | 'regenerate' | 'continue';

/**
 * A turn was sent, and this is what came of it: one such event for each turn that went out.
 * `accepted`: the server runs it. `refused`: the server said no. `unconfirmed`: no answer, so the
 * turn may or may not run.
 */
export type ChatTurnStart = {
  type: 'turn';
  phase: 'accepted' | 'refused' | 'unconfirmed';
  trigger: ChatTurnTrigger;
  /** Whether the reader sent it in the panel, or the host through the controller. */
  origin: 'user' | 'host';
  /** Where a new message came from: the reader typed it, the host set it, or the reader changed
   *  what the host had set. Text kept from before a page reload counts as typed. */
  draft?: 'typed' | 'set' | 'edited';
  /** On `regenerate`, the reply it is asked to write again. That one stays, as a branch. */
  replacesId?: string;
  /** What the turn runs against. */
  target: ChatTarget;
  /** `null` for a new chat whose first turn was not accepted. */
  conversationId: string | null;
  /** Names the turn on the server, the same in every tab and after a reload. Absent when the server
   *  did not name it, as for most refused turns. */
  turnId?: string;
  /** Why it was refused: `target_unavailable`, `stopped` when the reader stopped it before it ran, or
   *  LibreChat's own code for the error, if any. */
  code?: string;
  /** On `refused`, when the reader has to sign in again or has reached a limit. */
  cause?: ChatFailureCause;
};

/**
 * Why a reply ended before it was complete. `user`: the reader pressed Stop in this panel.
 * `output_limit`: the model reached the limit of what it may write. `tool_call_limit`: the reply
 * used up the steps it may take. `replaced`: a newer turn took its place. `unknown`: the server did
 * not say, as for a stop in another tab.
 */
export type ChatTurnReason = 'user' | 'output_limit' | 'tool_call_limit' | 'replaced' | 'unknown';

/**
 * A reply ended: at most one such event for each turn. A reply that reached the model's output limit
 * is saved as a whole one, so its `phase` is `finished`, and its `reason` is `output_limit`.
 */
export type ChatTurnEnding = {
  type: 'turn';
  phase: 'finished' | 'failed' | 'stopped';
  conversationId: string;
  /** The same as on the turn's `accepted` event. */
  turnId?: string;
  /** The panel did not send this turn: it found the reply running when it opened the chat. */
  resumed: boolean;
  /** The panel had stopped following the reply, as when another chat was opened, and asked the server
   *  how it ended. Where the saved reply could not be read, `tools` and `code` are absent, and
   *  `reason` names neither limit. */
  left: boolean;
  /** On every `stopped`, and on a `finished` that reached the output limit. A later release may name
   *  more reasons. */
  reason?: ChatTurnReason;
  responseId?: string;
  /** From sending to the end, for a turn this panel sent. With `left` it is the time the server
   *  measured, from when it took the turn, and absent when the server does not say. */
  durationMs?: number;
  /** From sending to the first text of the answer, for a turn this panel sent. Reasoning and tool
   *  calls are not text, so the time they take before it counts. Absent when no text came, or none
   *  before the panel stopped following the reply. */
  firstTextMs?: number;
  /** The name of each tool the reply called, in order. */
  tools?: readonly string[];
  /** Why it failed, when LibreChat has a code for that. `replaced` when a newer turn took its place. */
  code?: string;
  /** On `failed`, when `code` says that the reader has reached a limit. */
  cause?: ChatFailureCause;
};

/**
 * The reader used a message's toolbar, and it worked. `edit` is an edit saved in place. What sends a
 * turn is told as a `turn` with its `trigger`, and a fork as a `conversation`.
 */
export type ChatAction = {
  type: 'action';
  action: 'copy' | 'edit' | 'feedback' | 'siblings';
  /** On `siblings`, the message the reader switched away from. */
  messageId: string;
  /** `null` in a new chat whose first turn does not run yet. */
  conversationId: string | null;
  /** On `feedback`, the rating that is now stored; `null` once it is cleared. */
  rating?: 'thumbsUp' | 'thumbsDown' | null;
  /** On `feedback`, whether the reader wrote something with the rating. */
  hasText?: boolean;
};

/** The reader opened or closed a part of a reply: its `reasoning`, the card of one `tool`, or the
 *  header over a `group` of steps. */
export type ChatDisclosure = {
  type: 'disclosure';
  kind: 'reasoning' | 'tool' | 'group';
  open: boolean;
  /** The name of the tool. A group has one when it holds a single call. */
  tool?: string;
  messageId: string;
  /** `null` in a new chat whose first turn does not run yet. */
  conversationId: string | null;
};

/**
 * Something that happened in a `ChatPanel`, for a host's own storage or analytics. Events arrive
 * one at a time, in the order things happened, after the change is on screen and in the
 * controller's snapshot. None carries what anyone wrote. A later release may add types, so a
 * listener ignores ones it does not know.
 */
export type ChatPanelEvent =
  | {
      type: 'conversation';
      /**
       * `opened`: a saved chat was opened. `created`: the server created a new chat for its first
       * turn. `forked`: the reader branched a chat into a new one. `cleared`: a fresh chat was
       * started.
       */
      reason: 'opened' | 'created' | 'forked' | 'cleared';
      conversationId: string | null;
      previousId: string | null;
      /** Whether the reader did it in the panel, or the host through the controller. */
      origin: 'user' | 'host';
      /** On `created`, the turn that created the chat. */
      turnId?: string;
    }
  | {
      type: 'target';
      target: ChatTarget | null;
      /** `fallback`: the remembered agent is gone, so a new chat moved to the default target. A
       *  host that stores the reader's choice stores it on `user` alone. */
      reason: 'user' | 'host' | 'fallback';
    }
  | ChatTurnStart
  | ChatTurnEnding
  | ChatAction
  | ChatDisclosure;

export type Deliver = (event: ChatPanelEvent) => void;
