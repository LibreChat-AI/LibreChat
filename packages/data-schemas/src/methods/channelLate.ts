import type { SlackRouteRecord } from '~/models/slackRoute';
import { isChannelScopeClosed, retireAgentChannel } from './channelScope';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createAgentApiKeyModel } from '~/models/agentApiKey';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { isChannelOwnerClosed } from './channelOwner';

const checked = { $unset: { unchecked: 1 } } as const;

/** Keeps a route that was just stored, unless its channel was deleted before. */
export async function settleRoute(
  mongoose: typeof import('mongoose'),
  route: SlackRouteRecord,
): Promise<void> {
  const { workspaceId, externalChannelId, channelId, revision, tenantId } = route;
  const routes = createSlackRouteModel(mongoose);
  const own = { workspaceId, externalChannelId: externalChannelId ?? null, revision };
  if (await isChannelScopeClosed(mongoose, tenantId, channelId)) await routes.deleteOne(own);
  else await routes.updateOne(own, checked);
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
