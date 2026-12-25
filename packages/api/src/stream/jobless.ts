import type { Agents, TPendingSteer } from 'librechat-data-provider';
import type { GenerationProtocolVersion } from './interfaces/IJobStore';
import type { GenerationJobManagerClass } from './GenerationJobManager';

/** Parked steers and terminal evidence are both authorized by their stored owner. */
export async function getJoblessStatus(
  jobs: Pick<GenerationJobManagerClass, 'getTerminalOutcome' | 'steering'>,
  conversationId: string,
  user: { id: string; tenantId?: string },
  requested: GenerationProtocolVersion,
  supported: GenerationProtocolVersion,
): Promise<{
  active: false;
  terminalOutcome?: Agents.TerminalOutcome;
  generationProtocolVersion: number;
  unrecoveredSteers?: TPendingSteer[];
}> {
  const [terminalOutcome, claimed] = await Promise.all([
    jobs.getTerminalOutcome(conversationId, user),
    jobs.steering.claimDetailed(
      conversationId,
      { userId: user.id, tenantId: user.tenantId },
      requested,
    ),
  ]);
  return {
    active: false,
    terminalOutcome,
    generationProtocolVersion: Math.min(
      requested,
      claimed.steers.length ? claimed.generationProtocolVersion : supported,
    ),
    ...(claimed.steers.length > 0 && { unrecoveredSteers: claimed.steers }),
  };
}
