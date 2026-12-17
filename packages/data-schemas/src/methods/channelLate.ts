import type { createIndexesWithRetry } from '~/utils/retry';
import type { SlackRouteRecord } from '~/models/slackRoute';
import { isChannelScopeClosed, retireAgentChannel } from './channelScope';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createAgentApiKeyModel } from '~/models/agentApiKey';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { isChannelOwnerClosed } from './channelOwner';
import { restoreRoute } from './slackRouteScope';

const checked = { $unset: { unchecked: 1 } } as const;

/** The collections that the functions below scan for marked rows, which needs their indexes. */
export const lateConnectionModels = (
  mongoose: typeof import('mongoose'),
): Parameters<typeof createIndexesWithRetry>[0][] => [
  createAgentChannelModel(mongoose),
  createChannelIdentityModel(mongoose),
  createSlackRouteModel(mongoose),
  createAgentApiKeyModel(mongoose),
];

/** Keeps a route that was just stored. If its channel was deleted before, the previous one returns. */
export async function settleRoute(
  mongoose: typeof import('mongoose'),
  route: SlackRouteRecord,
): Promise<void> {
  const { workspaceId, externalChannelId, channelId, revision, tenantId } = route;
  const routes = createSlackRouteModel(mongoose);
  const own = { workspaceId, externalChannelId: externalChannelId ?? null, revision };
  if (!(await isChannelScopeClosed(mongoose, tenantId, channelId))) {
    await routes.updateOne(own, { $unset: { unchecked: 1, replaced: 1 } });
    return;
  }
  const previous = await restoreRoute(mongoose, route);
  if (previous) await settleRoute(mongoose, previous);
  else await routes.deleteOne(own);
}

/**
 * Finishes writers that stopped between storing a row and checking it. A row that was stored
 * after the deletion of its channel or account is erased here; an older one only loses its mark.
 * True when there may be more.
 */
export async function eraseLateConnections(
  mongoose: typeof import('mongoose'),
  limit: number,
): Promise<boolean> {
  const channels = createAgentChannelModel(mongoose);
  const identities = createChannelIdentityModel(mongoose);
  const keys = createAgentApiKeyModel(mongoose);
  const late = { unchecked: true };
  const [created, linked, routed, issued] = await Promise.all([
    channels.find(late).limit(limit).read('primary').lean(),
    identities.find(late).limit(limit).read('primary').lean(),
    createSlackRouteModel(mongoose).find(late).limit(limit).read('primary').lean(),
    keys.find(late).limit(limit).read('primary').lean(),
  ]);
  for (const { _id, tenantId, channelId, createdBy } of created) {
    const [abandoned, closed] = await Promise.all([
      isChannelOwnerClosed(mongoose, { userId: createdBy, tenantId: tenantId || undefined }),
      isChannelScopeClosed(mongoose, tenantId, channelId),
    ]);
    // The cleanup of deleted channels removes the row itself, once its runs are over.
    if (abandoned || closed)
      await retireAgentChannel(mongoose, { tenantId, channelId, createdBy }, true);
    await channels.updateOne({ _id }, checked);
  }
  for (const { _id, tenantId, userId, revision, identity } of linked) {
    const owner = userId && { userId, tenantId: tenantId === '_' ? undefined : tenantId };
    const [closed, abandoned] = await Promise.all([
      isChannelScopeClosed(mongoose, tenantId, identity.channelId),
      owner ? isChannelOwnerClosed(mongoose, owner) : false,
    ]);
    if (closed || abandoned) await identities.deleteOne({ _id, revision });
    else await identities.updateOne({ _id, revision }, checked);
  }
  for (const route of routed) await settleRoute(mongoose, route);
  for (const { _id, userId, tenantId } of issued) {
    const owner = { userId: String(userId), tenantId: tenantId || undefined };
    if (await isChannelOwnerClosed(mongoose, owner)) await keys.deleteOne({ _id });
    else await keys.updateOne({ _id }, checked);
  }
  return [created, linked, routed, issued].some((rows) => rows.length === limit);
}
