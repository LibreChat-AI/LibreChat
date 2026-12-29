import {
  LIBRECHAT_CHECKPOINT_OWNER_KEY,
  LIBRECHAT_EVENT_ACTOR_INVOCATION_KEY,
  LIBRECHAT_LEGACY_CHECKPOINT_KEY,
} from '../checkpointer';
import { checkpointOwnerNamespacePrefix } from '../../stream/checkpoints';

/**
 * What the run of a bound event agent carries in its `configurable`, both when it starts and when
 * it goes on after a pause: without it the run neither finds the agent's checkpoints nor keeps
 * its own. Nothing for any other run.
 */
export function createEventActorConfig({
  user,
  tenantId,
  invocationId,
  checkpointId,
}: {
  user: string;
  tenantId?: string;
  invocationId?: string;
  checkpointId?: string;
}): Record<string, string | number> {
  if (invocationId == null) return {};
  return {
    [LIBRECHAT_EVENT_ACTOR_INVOCATION_KEY]: invocationId,
    [LIBRECHAT_CHECKPOINT_OWNER_KEY]: checkpointOwnerNamespacePrefix(user, tenantId),
    ...(checkpointId != null && { [LIBRECHAT_LEGACY_CHECKPOINT_KEY]: checkpointId }),
    event_actor_invocation_id: invocationId,
    event_actor_depth: 1,
  };
}
