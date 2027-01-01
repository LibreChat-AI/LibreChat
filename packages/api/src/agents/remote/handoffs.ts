import { logger } from '@librechat/data-schemas';
import { Constants, channelPreviewConfigSchema } from 'librechat-data-provider';
import type { AgentMethods, ResponseHandoff, ResponseOwner } from '@librechat/data-schemas';
import type { ChannelRunLiveTask } from 'librechat-data-provider';
import type { ResponseAggregator } from '../responses/service';
import type { HandoffName } from './preview';
import { handoffTarget, sanitizePreviewTaskIdentity } from './preview';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withTimeout } from '~/utils/promise';

const defaultInterval = channelPreviewConfigSchema.parse({}).intervalMs;

function unavailable(error: unknown) {
  logger.warn('[Channels] Handoff name unavailable', getSafeErrorMetadata(error));
}

/** Handoff names for the live preview of one viewer. The preview never waits for one. */
export function createHandoffTitles(
  owner: ResponseOwner,
  read?: AgentMethods['getRemoteAgentNames'],
  admitted?: HandoffName,
) {
  const names = new Map<string, string | undefined>();
  const queued = new Set<string>();

  // Batch all unseen targets in the same preview into one scoped read.
  function lookup(id: string, refresh?: () => void) {
    if (!read || names.has(id)) return;
    names.set(id, undefined);
    queued.add(id);
    if (queued.size > 1) return;
    void Promise.resolve()
      .then(async () => {
        const ids = [...queued];
        queued.clear();
        const visible = await read(ids, owner.tenantId, { userId: owner.userId });
        for (const [target, title] of visible) names.set(target, title);
        if (visible.size) refresh?.();
      })
      .catch(unavailable);
  }

  function name(id: string, refresh?: () => void) {
    // Remote discovery already checked these targets. The ended answer is checked when shown.
    const loaded = admitted?.(id);
    if (loaded) return loaded;
    lookup(id, refresh);
    return names.get(id);
  }

  return { name };
}

/** How each handoff of a run ended. No name is kept, so saving an answer never waits for one. */
export function handoffOutcomes(
  calls: ResponseAggregator['toolCalls'],
  transitions: readonly { toolCallId: string; targetAgentId: string }[] = [],
): ResponseHandoff[] | undefined {
  const switched = new Map(transitions.map((step) => [step.toolCallId, step.targetAgentId]));
  const rows: ResponseHandoff[] = [];
  let index = 0;
  for (const call of calls.values()) {
    index++;
    const target = handoffTarget(call.name);
    if (target == null) continue;
    rows.push({
      id: sanitizePreviewTaskIdentity(call.id, call.name, index)!.id,
      ...(target && { target }),
      status: target && switched.get(call.id) === target ? 'complete' : 'error',
    });
  }
  return rows.length ? rows : undefined;
}

/**
 * Puts the names this viewer may see now on the cards of the handoffs. A card keeps its name when
 * none is confirmed within one preview interval. Never rejects.
 */
export async function nameHandoffs(
  tasks: ChannelRunLiveTask[],
  rows: readonly ResponseHandoff[],
  owner: ResponseOwner,
  read?: AgentMethods['getRemoteAgentNames'],
  intervalMs = defaultInterval,
): Promise<ChannelRunLiveTask[]> {
  const targets = new Map(
    rows.flatMap(({ id, target }) => (target ? [[id, target] as const] : [])),
  );
  if (!read || !targets.size) return tasks;
  try {
    const visible = await withTimeout(
      read([...new Set(targets.values())], owner.tenantId, { userId: owner.userId }),
      Math.min(intervalMs, defaultInterval),
    );
    return tasks.map((task) => {
      const target = targets.get(task.id);
      if (!target || !visible.has(target)) return task;
      const call = Constants.LC_TRANSFER_TO_ + target;
      const title = sanitizePreviewTaskIdentity(task.id, call, 0, (id) => visible.get(id))!;
      return { ...task, name: title.name };
    });
  } catch (error) {
    unavailable(error);
    return tasks;
  }
}
