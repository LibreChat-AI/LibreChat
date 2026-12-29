import type { ChatFailureCause } from '../../core/errors/cause';
import type { ChatTarget } from './target';

/**
 * What came of `ChatController.send`. `accepted` is the server running the turn, not its reply
 * being finished. Otherwise no turn runs, except perhaps an `unconfirmed` one: the server may have
 * taken it, so check the chat before sending again.
 *
 * `refused`: the server said no, or the request could not be made. `stopped`: the reader stopped it
 * before it ran, and nothing of it was saved. `empty`: no text. `busy`: a turn
 * is running or waiting. `no_target`, `target_unavailable`: nothing to send to. `load_failed`: the
 * chat could not be opened. `superseded`: another chat was opened first. `closed`: the account
 * changed first.
 *
 * `cause` is there when the reader can do something about it: sign in again, or wait for a limit.
 */
export type ChatSubmitResult =
  | { accepted: true; conversationId: string }
  | {
      accepted: false;
      code:
        | 'empty'
        | 'busy'
        | 'no_target'
        | 'target_unavailable'
        | 'load_failed'
        | 'refused'
        | 'stopped'
        | 'unconfirmed'
        | 'superseded'
        | 'closed';
      cause?: ChatFailureCause;
    };

/**
 * What came of a turn, as the transcript knows it. `taken`: the server answered the start, and then
 * the connection was lost before anything showed the turn running. `quit`: the reader stopped it
 * before the server answered the start, so nobody knows whether it ran.
 */
export type TurnResult =
  | ChatSubmitResult
  | { accepted: false; code: 'taken' }
  | { accepted: false; code: 'quit' };

/** Whether the turn's text is the server's now. A taken turn most likely runs, so text offered again
 *  would be sent twice. */
export const landed = (result: TurnResult): boolean => result.accepted || result.code === 'taken';

/** Why it went wrong, when the reader can do something about it. */
export const causeIn = (result: TurnResult): ChatFailureCause | undefined =>
  'cause' in result ? result.cause : undefined;

/** Whether the turn went wrong, which the reader is told. One they stopped did not. */
export const erred = (result: TurnResult): boolean =>
  !landed(result) && !(!result.accepted && (result.code === 'stopped' || result.code === 'quit'));

/** The same for the host, which is told only what is certain. */
export const reported = (result: TurnResult): ChatSubmitResult =>
  !result.accepted && (result.code === 'taken' || result.code === 'quit')
    ? { accepted: false, code: 'unconfirmed' }
    : result;

export type ChatSubmitOptions = {
  /** The chat to send in: opened first when it is not the open one; `null` is a new chat. */
  conversationId?: string | null;
  /** Chooses the target too, as `select` does. */
  target?: ChatTarget;
};

/** The transcript on screen, ready to send for the host. */
export type Sender = {
  /** The transcript's seat, and the target its next turn goes to. */
  seat: number;
  target: ChatTarget | null;
  run(text: string): Promise<ChatSubmitResult>;
};
