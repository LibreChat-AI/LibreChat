import type { ChatTarget } from './target';

/**
 * Something that happened in a `ChatPanel`, for a host's own storage or analytics. Events arrive
 * one at a time, in the order things happened, after the change is on screen and in the
 * controller's snapshot. A later release may add types, so a listener ignores ones it does not
 * know.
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
    }
  | {
      type: 'target';
      target: ChatTarget | null;
      /** `fallback`: the remembered agent is gone, so a new chat moved to the default target. A
       *  host that stores the reader's choice stores it on `user` alone. */
      reason: 'user' | 'host' | 'fallback';
    };

export type Deliver = (event: ChatPanelEvent) => void;
