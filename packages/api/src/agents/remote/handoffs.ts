import { logger } from '@librechat/data-schemas';
import { channelPreviewConfigSchema } from 'librechat-data-provider';
import type { AgentMethods, ResponseOwner } from '@librechat/data-schemas';
import type { ChannelRunLiveTask } from 'librechat-data-provider';
import type { ResponseAggregator } from '../responses/service';
import type { HandoffName } from './preview';
import { handoffTarget, sanitizePreviewTaskIdentity } from './preview';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withTimeout } from '~/utils/promise';

const defaultInterval = channelPreviewConfigSchema.parse({}).intervalMs;

/** One name decision per target for this viewer, including transfers the run never loaded. */
export function createHandoffTitles(
  owner: ResponseOwner,
  read?: AgentMethods['getRemoteAgentNames'],
  admitted?: HandoffName,
  intervalMs = defaultInterval,
) {
  const names = new Map<string, string | undefined>();
  const queued = new Set<string>();
  const pending = new Set<Promise<void>>();
  let closed = false;

  // Batch all unseen targets in the same preview or terminal answer into one scoped read.
  function lookup(id: string, refresh?: () => void) {
    if (!read || closed || names.has(id)) return;
    names.set(id, undefined);
    queued.add(id);
    if (queued.size > 1) return;
    const task = Promise.resolve()
      .then(async () => {
        const ids = [...queued];
        queued.clear();
        const visible = await read(ids, owner.tenantId, { userId: owner.userId });
        if (closed) return;
        for (const [target, title] of visible) names.set(target, title);
        if (visible.size) refresh?.();
      })
      .catch((error) => {
        logger.warn('[Channels] Handoff name unavailable', getSafeErrorMetadata(error));
      });
    pending.add(task);
    void task.then(() => pending.delete(task));
  }

  function name(id: string, refresh?: () => void) {
    if (closed) return names.get(id);
    // Remote discovery already checked these targets. Recheck them together at completion.
    const loaded = admitted?.(id);
    if (loaded) return loaded;
    lookup(id, refresh);
    return names.get(id);
  }

  async function finish(
    calls: ResponseAggregator['toolCalls'],
    transitions: readonly { toolCallId: string; targetAgentId: string }[] = [],
  ): Promise<ChannelRunLiveTask[] | undefined> {
    const switched = new Map(transitions.map((step) => [step.toolCallId, step.targetAgentId]));
    const targets = [];
    let index = 0;
    for (const call of calls.values()) {
      index++;
      const target = handoffTarget(call.name);
      if (target == null) continue;
      if (target) lookup(target);
      targets.push({ call, target, index });
    }
    if (!targets.length) return;
    // Never hold the answer for longer than one preview interval, even on a slow channel.
    if (pending.size) {
      await withTimeout(Promise.all(pending), Math.min(intervalMs, defaultInterval)).catch(
        () => undefined,
      );
    }
    closed = true;
    return targets.map(({ call, target, index }) => ({
      ...sanitizePreviewTaskIdentity(call.id, call.name, index, name)!,
      status: target && switched.get(call.id) === target ? 'complete' : 'error',
    }));
  }
  return { name, finish };
}
