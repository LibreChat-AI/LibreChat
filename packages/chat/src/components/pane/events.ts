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
};

/**
 * A reply ended: at most one such event for each turn. `stopped` covers a reply the reader stopped
 * and one cut off, such as at the model's output limit.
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
   *  how it ended. `durationMs`, `tools` and `code` are then absent. */
  left: boolean;
  responseId?: string;
  /** From sending to the end, for a turn this panel sent and followed. */
  durationMs?: number;
  /** The name of each tool the reply called, in order. */
  tools?: readonly string[];
  /** Why it failed, when LibreChat has a code for that. `replaced` when a newer turn took its place. */
  code?: string;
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
       * turn. `cleared`: a fresh chat was started.
       */
      reason: 'opened' | 'created' | 'cleared';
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
  | ChatTurnEnding;

export type Deliver = (event: ChatPanelEvent) => void;
