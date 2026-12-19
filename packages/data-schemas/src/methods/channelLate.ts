import type { ChannelReplyMapping } from 'librechat-data-provider';
import type { createIndexesWithRetry } from '~/utils/retry';
import type { SlackRouteRecord } from '~/models/slackRoute';
import {
  SLACK_APP_OWNER_PARTITION,
  createSlackWorkspaceModel,
  createSlackInstallGenerationModel,
} from '~/models/slackWorkspace';
import {
  createChannelReplyModel,
  createChannelFeedbackEventModel,
  createChannelFeedbackModel,
} from '~/models/channelFeedback';
import { isChannelScopeClosed, retireAgentChannel } from './channelScope';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { createAgentApiKeyModel } from '~/models/agentApiKey';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { readLateFeedback } from './channelFeedbackScope';
import { isChannelOwnerClosed } from './channelOwner';
import { settleBotManagers } from './slackBotAccess';
import { restoreRoute } from './slackRouteScope';

const checked = { $unset: { unchecked: 1 } } as const;

/** The collections that the functions below scan for marked rows, which needs their indexes. */
export const lateModels = (
  mongoose: typeof import('mongoose'),
): Parameters<typeof createIndexesWithRetry>[0][] => [
  createAgentChannelModel(mongoose),
  createChannelIdentityModel(mongoose),
  createSlackRouteModel(mongoose),
  createAgentApiKeyModel(mongoose),
  createSlackWorkspaceModel(mongoose),
  createSlackInstallGenerationModel(mongoose),
  createChannelReplyModel(mongoose),
  createChannelFeedbackEventModel(mongoose),
  createChannelFeedbackModel(mongoose),
];

/**
 * Takes back a route whose assignment did not finish. One that was put back this way carries itself
 * as `replaced`, and stays unless its channel was deleted meanwhile.
 */
export async function settleRoute(
  mongoose: typeof import('mongoose'),
  route: SlackRouteRecord,
): Promise<void> {
  const previous = await restoreRoute(mongoose, route);
  if (previous) return settleRoute(mongoose, previous);
  const { workspaceId, externalChannelId, channelId, revision, tenantId } = route;
  const routes = createSlackRouteModel(mongoose);
  // The assignment may have finished since the route was read.
  const own = {
    workspaceId,
    externalChannelId: externalChannelId ?? null,
    revision,
    unchecked: true,
  };
  if (!route.replaced || (await isChannelScopeClosed(mongoose, tenantId, channelId)))
    await routes.deleteOne(own);
  else await routes.updateOne(own, { $unset: { unchecked: 1, replaced: 1 } });
}

/**
 * Finishes writers that stopped between storing a row and checking it. A row that was stored
 * after the deletion of its channel or account is erased here; an older one only loses its mark.
 * An unfinished assignment of a route is taken back, because its other checks are not known here.
 * True when there may be more.
 */
export async function eraseLateConnections(
  mongoose: typeof import('mongoose'),
  limit: number,
): Promise<boolean> {
  const channels = createAgentChannelModel(mongoose);
  const identities = createChannelIdentityModel(mongoose);
  const keys = createAgentApiKeyModel(mongoose);
  const workspaces = createSlackWorkspaceModel(mongoose);
  const generations = createSlackInstallGenerationModel(mongoose);
  const late = { unchecked: true };
  const now = new Date();
  const [created, linked, routed, issued, managed, owners] = await Promise.all([
    channels.find(late).limit(limit).read('primary').lean(),
    identities.find(late).limit(limit).read('primary').lean(),
    createSlackRouteModel(mongoose).find(late).limit(limit).read('primary').lean(),
    keys.find(late).limit(limit).read('primary').lean(),
    workspaces.find(late).limit(limit).read('primary').lean(),
    generations
      .find({
        partition: SLACK_APP_OWNER_PARTITION,
        unchecked: true,
        $or: [{ claimExpiresAt: { $exists: false } }, { claimExpiresAt: { $lte: now } }],
      })
      .limit(limit)
      .read('primary')
      .lean(),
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
  for (const { _id, tenantId, userId, revision, scope, originChannelId, identity } of linked) {
    const owner = userId && { userId, tenantId: tenantId === '_' ? undefined : tenantId };
    const scopeChannelId = scope === 'workspace' ? originChannelId : identity.channelId;
    const [closed, abandoned] = await Promise.all([
      scopeChannelId ? isChannelScopeClosed(mongoose, tenantId, scopeChannelId) : false,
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
  for (const { _id } of managed) await settleBotManagers(mongoose, _id);
  for (const { _id, appId, ownerTenant, revision } of owners) {
    const tenantFilter = !ownerTenant || ownerTenant === '_' ? null : ownerTenant;
    const active = await workspaces
      .exists({ appId, tenantId: tenantFilter, status: 'active' })
      .read('primary');
    if (active)
      await generations.updateOne(
        { _id, revision },
        { $unset: { unchecked: 1, claimExpiresAt: 1 } },
      );
    else await generations.deleteOne({ _id, revision, unchecked: true });
  }
  return [created, linked, routed, issued, managed, owners].some((rows) => rows.length === limit);
}

/** The same for feedback, which also takes over a deadline that it missed. */
export async function eraseLateFeedback(
  mongoose: typeof import('mongoose'),
  limit: number,
): Promise<boolean> {
  const replies = createChannelReplyModel(mongoose);
  const events = createChannelFeedbackEventModel(mongoose);
  const ledgers = createChannelFeedbackModel(mongoose);
  const late = { unchecked: true };
  const [stored, received, rated] = await Promise.all([
    replies.find(late).limit(limit).read('primary').lean(),
    events.find(late).limit(limit).read('primary').lean(),
    ledgers.find(late).limit(limit).read('primary').lean(),
  ]);
  const settle = async (
    mapping: ChannelReplyMapping,
    erase: () => Promise<unknown>,
    keep: (expiredAt: Date | null) => Promise<unknown>,
  ) => {
    const { erased, expiredAt } = await readLateFeedback(mongoose, mapping);
    if (erased) await erase();
    else await keep(expiredAt);
  };
  const kept = (expiredAt: Date | null) => ({
    ...checked,
    ...(expiredAt && { $min: { expiredAt } }),
  });
  for (const { _id, ...mapping } of stored)
    await settle(
      mapping,
      () => replies.deleteOne({ _id }),
      (expiredAt) => replies.updateOne({ _id }, kept(expiredAt)),
    );
  for (const { _id, mapping } of received)
    await settle(
      mapping,
      () => events.deleteOne({ _id }),
      (expiredAt) => events.updateOne({ _id }, kept(expiredAt), { timestamps: false }),
    );
  for (const { _id, mapping } of rated)
    await settle(
      mapping,
      () => ledgers.deleteOne({ _id }),
      (expiredAt) => ledgers.updateOne({ _id }, kept(expiredAt), { timestamps: false }),
    );
  return [stored, received, rated].some((rows) => rows.length === limit);
}
