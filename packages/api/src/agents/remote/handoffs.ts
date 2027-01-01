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
  const checks = new Map<string, Promise<void>>();
  let closed = false;

  // Batch all unseen targets in the same preview or terminal answer into one scoped read.
  function lookup(id: string, refresh?: () => void) {
    if (!read || closed || names.has(id)) return;
    names.set(id, undefined);
    queued.add(id);
    if (queued.size > 1) return;
    void Promise.resolve()
      .then(async () => {
        const ids = [...queued];
        queued.clear();
        const visible = await read(ids, owner.tenantId, { userId: owner.userId });
        if (closed) return;
        for (const [target, title] of visible) names.set(target, title);
        if (visible.size) refresh?.();
      })
      .catch(unavailable);
  }

  function unavailable(error: unknown) {
    logger.warn('[Channels] Handoff name unavailable', getSafeErrorMetadata(error));
  }

  /** Reads names again as the answer ends: a right or an Agent can be gone since the preview. */
  async function confirm(ids: string[]) {
    let visible: Awaited<ReturnType<NonNullable<typeof read>>> | undefined;
    try {
      // Never hold the answer for longer than one preview interval, even on a slow channel.
      if (read) {
        visible = await withTimeout(
          read(ids, owner.tenantId, { userId: owner.userId }),
          Math.min(intervalMs, defaultInterval),
        );
      }
    } catch (error) {
      unavailable(error);
    }
    for (const id of ids) names.set(id, visible ? visible.get(id) : (admitted?.(id) ?? undefined));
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
      targets.push({ call, target, index });
    }
    if (!targets.length) return;
    closed = true;
    // One read for the answer. A later look at the same end gets the same names.
    const ids = [...new Set(targets.flatMap(({ target }) => (target ? [target] : [])))];
    const unread = ids.filter((id) => !checks.has(id));
    if (unread.length) {
      const check = confirm(unread);
      for (const id of unread) checks.set(id, check);
    }
    await Promise.all(ids.map((id) => checks.get(id)));
    return targets.map(({ call, target, index }) => ({
      ...sanitizePreviewTaskIdentity(call.id, call.name, index, name)!,
      status: target && switched.get(call.id) === target ? 'complete' : 'error',
    }));
  }
  return { name, finish };
}
