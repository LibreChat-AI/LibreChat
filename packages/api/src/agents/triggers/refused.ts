import type { AgentTriggerDeliveryFailure } from './engine';

/** The codes of a chat route's refusal that named none itself, as its access checks do. */
const UNNAMED: readonly string[] = ['FIRE_REJECTED', 'CONTINUE_REJECTED'];

/** Whether a run was refused because its agent is gone or its owner may not use it anymore. */
export function lostAccess({
  code,
  status,
}: Pick<AgentTriggerDeliveryFailure, 'code' | 'status'>): boolean {
  return UNNAMED.includes(code) && (status === 403 || status === 404);
}
