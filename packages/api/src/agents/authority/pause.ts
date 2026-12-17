import type { ScheduledPause } from '~/agents/hitl/admission';
import { isTriggered, readScheduled } from '~/agents/chat/origin';
import { resolveScheduledPause } from '~/agents/hitl/admission';
import { createTriggerExecutionContext } from './context';
import { findMCPRequestContext } from '~/mcp/request';
import { grantExecution } from './execution';

type TriggerRequest = Parameters<typeof createTriggerExecutionContext>[0] & {
  _isScheduledFire?: boolean;
};

/**
 * What a request's turn is to an event subscription: the run a delivery started or a resume
 * of it (`run`), a turn that reports work such a run sent to the background (`report`), or
 * neither. A delivery says so in the trigger only the trigger host writes; a resume is an
 * owner's own request, so it is read from the grant the run was put under again.
 */
function subscribed(req?: TriggerRequest): 'run' | 'report' | undefined {
  if (req != null && isTriggered(req)) {
    const source = createTriggerExecutionContext(req)?.source;
    if (source?.type === 'trigger' && source.subject?.kind === 'subscription')
      return source.origin ? 'report' : 'run';
  }
  const grant = grantExecution(findMCPRequestContext(req));
  if (grant == null || !('subscriptionId' in grant.identity)) return undefined;
  return grant.completion ? 'report' : 'run';
}

/**
 * Whether a pause of this request's run waits for an owner who is not following it: a
 * schedule's occurrence, a subscription's run, and a resume of either. Such a pause is shown
 * only once the store every replica reads holds it and its checkpoint is proven durable.
 */
export function waitsUnattended(req?: TriggerRequest): boolean {
  return readScheduled(req) === true || subscribed(req) === 'run';
}

/**
 * Whether a person follows this request's run and sees its approval cards as it asks: a chat
 * turn, or its resume, with no trigger, schedule or grant behind it. A trigger's, a
 * schedule's or a subscription's run waits for an owner who is not watching, so it is not.
 */
export function showsApprovalCard(req?: TriggerRequest): boolean {
  return (
    req != null &&
    !isTriggered(req) &&
    !waitsUnattended(req) &&
    subscribed(req) == null &&
    grantExecution(findMCPRequestContext(req)) == null
  );
}

/**
 * Whether a run may pause for its owner, from the request it runs in. A schedule's run and an
 * event subscription's are asked the same: each waits for its owner on another day and,
 * often, another replica, so each keeps its pause only where the deployment has a shared
 * generation store and a durable checkpointer. Where either is missing the run starts
 * without the ask-user tool and a call that needs approval is refused, never run unapproved.
 *
 * A turn that reports work a subscription's run sent to the background never pauses: it is
 * on no run's record, so nothing would show its owner that it waits or end it if they never
 * answer. Any other run may pause.
 */
export async function resolveRunPause({
  req,
  ...rest
}: Omit<Parameters<typeof resolveScheduledPause>[0], 'scheduled'> & {
  req?: TriggerRequest;
}): Promise<ScheduledPause> {
  if (subscribed(req) === 'report') return { capable: false, prunes: true, missing: 'unattended' };
  return resolveScheduledPause({ ...rest, scheduled: waitsUnattended(req) });
}
