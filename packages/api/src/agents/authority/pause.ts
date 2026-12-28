import type { ScheduledPause } from '~/agents/hitl/admission';
import type { GenerationJobMetadata } from '~/types/stream';
import type { A2AParent } from '~/agents/a2a/child';
import {
  isTriggered,
  readTurnKind,
  readScheduled,
  isOwnQueuedTurn,
  isChannelMessage,
} from '~/agents/chat/origin';
import { getStartedCodeApprovalMode } from '~/agents/hitl/byom';
import { resolveScheduledPause } from '~/agents/hitl/admission';
import { createTriggerExecutionContext } from './context';
import { findMCPRequestContext } from '~/mcp/request';
import { canA2AChildAsk } from '~/agents/a2a/child';
import { grantExecution } from './execution';

type TriggerRequest = Parameters<typeof createTriggerExecutionContext>[0];
/** A request as a run holds it, whose types allow for one without a user. */
export type RunRequest = Partial<TriggerRequest>;

const hasUser = (req: RunRequest): req is TriggerRequest => req.user != null;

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
  return req != null && !isTriggered(req) && isOwnersTurn(req);
}

/** Whether no schedule, subscription or grant is behind this request's run. */
function isOwnersTurn(req: TriggerRequest): boolean {
  return (
    !waitsUnattended(req) &&
    subscribed(req) == null &&
    grantExecution(findMCPRequestContext(req)) == null
  );
}

/**
 * Whether this request's run works under the approval mode its owner chose last in the chat: a
 * chat turn, or a message they queued. A schedule's, an event's and an agent's message keep the
 * mode they started with.
 */
export function followsModeChoice(req?: TriggerRequest): boolean {
  if (req == null) return false;
  return showsApprovalCard(req) || (isOwnQueuedTurn(req) && isOwnersTurn(req));
}

/** What the job of this request's run records of its mode, for clients and for a resume. */
export function getStartedCodeApproval(
  req: TriggerRequest,
): Pick<GenerationJobMetadata, 'codeApprovalMode' | 'codeApprovalModeSentAt'> {
  const { codeApprovalMode, codeApprovalModeSentAt: sentAt } = req.body ?? {};
  return {
    codeApprovalMode: getStartedCodeApprovalMode(codeApprovalMode),
    ...(typeof sentAt === 'number' &&
      isTriggered(req) &&
      followsModeChoice(req) && { codeApprovalModeSentAt: sentAt }),
  };
}

/**
 * Whether nobody asked for this request's run as it started: a schedule's occurrence, an event,
 * or a report of work such a run left behind. A message its user queued for later, or sent in
 * a channel, is asked for, although nobody sees a card for it.
 */
export function startedUnasked(req?: RunRequest): boolean {
  if (req == null) return false;
  if (!hasUser(req)) return true;
  if (waitsUnattended(req) || subscribed(req) != null) return true;
  if (grantExecution(findMCPRequestContext(req)) != null) return true;
  return isTriggered(req) && readTurnKind(req) !== 'queued' && !isChannelMessage(req);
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
 *
 * A remote subagent among `agents` may ask its user something, so such a run can pause and keeps
 * a checkpoint even where nothing else in it does. A run without a checkpoint has none to prune.
 */
export async function resolveRunPause({
  req,
  canPause,
  agents = [],
  usesCheckpointer = true,
  askUserQuestionAdminDisabled = false,
  ...rest
}: Omit<Parameters<typeof resolveScheduledPause>[0], 'scheduled'> & {
  req?: TriggerRequest;
  agents?: readonly (A2AParent | null | undefined)[];
  /** Whether the run attaches a checkpointer for its own agents. */
  usesCheckpointer?: boolean;
  askUserQuestionAdminDisabled?: boolean;
}): Promise<ScheduledPause> {
  const childAsks = canA2AChildAsk(agents, askUserQuestionAdminDisabled);
  const keeps = usesCheckpointer || childAsks;
  if (subscribed(req) === 'report') return { capable: false, prunes: keeps, missing: 'unattended' };
  const pause = await resolveScheduledPause({
    ...rest,
    canPause: canPause || childAsks,
    scheduled: waitsUnattended(req),
  });
  return { ...pause, prunes: keeps && pause.prunes };
}
