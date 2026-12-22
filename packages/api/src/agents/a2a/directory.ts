import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { A2AAgentSummary } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { A2ABinding } from './context';
import type { A2AAgent } from './card';
import { getA2ABinding, listA2AAgents } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withTimeout } from '~/utils/promise';
import { connectA2AAgent } from './card';
import { a2aHost } from './run';

/** The remote agents that could not be used when last asked, and until when nobody asks again. */
const failed = new Map<string, number>();

/** The card, with a limit on how long and how often anyone can make us ask for it. */
async function readCard({ runtimeId, options }: A2ABinding): Promise<A2AAgent | undefined> {
  const key = `${runtimeId} ${options.card}`;
  if ((failed.get(key) ?? 0) > Date.now()) return undefined;
  try {
    const agent = await withTimeout(connectA2AAgent(options, a2aHost), options.checkTimeoutMs);
    failed.delete(key);
    return agent;
  } catch (error) {
    failed.set(key, Date.now() + options.checkRetryMs);
    logger.warn(`[a2a] The card of "${runtimeId}" could not be used`, getSafeErrorMetadata(error));
    return undefined;
  }
}

/** What a remote agent says of itself, for the person who is about to pick it. */
export async function describeA2AAgent(
  req: ServerRequest & { params: { id: string } },
  res: Response<A2AAgentSummary | { code: string }>,
): Promise<void> {
  const { id } = req.params;
  const endpoint = req.config?.endpoints?.agents;
  const listed = listA2AAgents(endpoint, req.user?.role).some((agent) => agent.id === id);
  const binding = listed
    ? getA2ABinding({ sdk_runtime: { id, protocolVersion: 1 } }, endpoint)
    : undefined;
  /** The same answer for one that does not exist and for one that the role may not use. */
  if (!binding) {
    res.status(404).json({ code: ErrorTypes.SDK_RUNTIME_UNAVAILABLE });
    return;
  }
  const agent = await readCard(binding);
  if (!agent) {
    res.status(503).json({ code: ErrorTypes.A2A_UNAVAILABLE });
    return;
  }
  const { name, description, host } = agent;
  res.json({ name, description, host });
}
