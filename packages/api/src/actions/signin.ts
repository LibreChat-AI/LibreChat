import type { ActionToken, ActionTokenReader, ActionTokenRequest } from './tokens';
import type { FlowMetadata, FlowSeal } from '~/flow/types';
import type { FlowStateManager } from '~/flow/manager';
import { detachOnAbort } from '~/utils/promises';
import { createFlowSeal } from '~/flow/seal';

/** On a flow whose waiters read the token where it is stored. Others expect it in the flow. */
const READS_STORED = 'readsStored';

/** A renewed token is shared through the flow by the callers that wait for the same renewal. */
export const actionFlowSeal: FlowSeal = createFlowSeal({
  oauth_refresh: { result: (field) => field !== 'expires_in' },
});

/**
 * Waits until the person has signed in to the service of an action, and reads the token the
 * callback stored.
 *
 * The wait is detached rather than signalled: every run of this person for the action waits on the
 * same flow, and the callback reads its metadata. A run that stops leaves it to the others.
 */
export function createActionSignInWait({
  read,
  getFlows,
}: {
  read: ActionTokenReader;
  getFlows: () => Pick<FlowStateManager, 'createFlow'>;
}) {
  return async (request: ActionTokenRequest, metadata: FlowMetadata): Promise<ActionToken> => {
    const flow = getFlows().createFlow(`${request.userId}:${request.actionId}`, 'oauth', {
      ...metadata,
      [READS_STORED]: true,
    });
    await detachOnAbort(flow, request.signal);
    const token = await read(request);
    if (!token) throw new Error('No token is stored for the sign-in that was completed');
    return token;
  };
}

/** Ends the wait for a sign-in whose tokens are stored. */
export function completeActionSignIn(
  flows: Pick<FlowStateManager, 'completeFlow'>,
  { identifier, metadata, tokens }: { identifier: string; metadata: FlowMetadata; tokens: object },
): Promise<boolean> {
  const result = metadata[READS_STORED] === true ? { stored: true } : tokens;
  return flows.completeFlow(identifier, 'oauth', result);
}

/**
 * Expected when an action needs its owner to sign in and nobody can follow the prompt, as on
 * a remote agent API run that answers an API client.
 */
export class ActionSignInUnattendedError extends Error {
  readonly code = 'action_reauth_required';
  constructor() {
    super('Action sign-in is required and cannot be completed from an API request.');
    this.name = 'ActionSignInUnattendedError';
  }
}

/** Called before an action asks its owner to sign in. Stored tokens and refreshes never reach it. */
export function assertActionSignInAttended(unattended?: boolean): void {
  if (unattended) throw new ActionSignInUnattendedError();
}
