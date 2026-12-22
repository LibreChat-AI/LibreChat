import type { TurnSource, TurnScope } from '~/agents/scope';
import { requestScope } from '~/agents/scope';
import { readChatTurnState } from './state';

/**
 * What setup of a web request's run starts from: its scope, and the stream its events go to.
 * Throws when either is missing; without a stream, setup's events would have nowhere to go.
 */
export function requestRun(req: TurnSource): { scope: TurnScope; streamId: string } {
  const scope = requestScope(req);
  const { streamId } = readChatTurnState(req);
  if (!streamId) {
    throw new Error('A chat run needs its stream before setup');
  }
  return { scope, streamId };
}
