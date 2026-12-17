import { nanoid } from 'nanoid';
import { channelStorageConfigSchema } from 'librechat-data-provider';
import type { ChannelStorageConfig } from 'librechat-data-provider';
import type { SlackRouteRecord } from '~/models/slackRoute';
import { isChannelOwnerClosed, openChannelOwner } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { isSlackWorkspaceActive } from './slackWorkspaceScope';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { createChannelIndexGate } from './channelIndexes';
import { createSlackBotAccess } from './slackBotAccess';
import { isChannelScopeClosed } from './channelScope';
import { settleRoute } from './channelLate';

type RouteRefusal =
  | 'principal_unavailable'
  | 'workspace_unavailable'
  | 'channel_unavailable'
  | 'route_changed'
  | 'bot_access_required';
type RouteResult = { ok: true; route: SlackRouteRecord | null } | { ok: false; code: RouteRefusal };

export interface SlackRouteStorage {
  listForChannel(
    channelId: string,
    cursor?: string,
    limit?: number,
  ): Promise<{
    routes: Array<Pick<SlackRouteRecord, 'externalChannelId' | 'revision'>>;
    next?: string;
  }>;
  read(workspaceId: string, externalChannelId?: string): Promise<SlackRouteRecord | null>;
  resolve(workspaceId: string, externalChannelId: string): Promise<SlackRouteRecord | null>;
  assign(input: {
    userId: string;
    workspaceId: string;
    externalChannelId?: string;
    channelId: string;
    channelRevision: string;
    expectedRevision?: string;
    /** Trusted current administrator authority; never supplied by a browser. */
    isBotAdmin?: boolean;
    /** Also activate the pending or disabled channel; undone if the route is refused. */
    activate?: boolean;
  }): Promise<RouteResult>;
  remove(input: {
    userId: string;
    workspaceId: string;
    externalChannelId?: string;
    expectedRevision: string;
    channelId?: string;
  }): Promise<RouteResult>;
}

export function createSlackRouteStorage(
  mongoose: typeof import('mongoose'),
  getLimits: () => Promise<Partial<ChannelStorageConfig>> = async () => ({}),
): SlackRouteStorage {
  const routes = createSlackRouteModel(mongoose);
  const botAccess = createSlackBotAccess(mongoose);
  const workspaces = createSlackWorkspaceModel(mongoose);
  const channels = createAgentChannelModel(mongoose);
  const ensureIndexes = createChannelIndexGate(() => [routes, workspaces, channels]);
  const tenant = () => {
    const id = getTenantId();
    if (id === SYSTEM_TENANT_ID) throw new Error('Slack route writes require a tenant scope');
    return id || undefined;
  };
  const scope = (workspaceId: string, externalChannelId?: string) => ({
    tenantId: tenant() ?? null,
    workspaceId,
    externalChannelId: externalChannelId ?? null,
  });
  const read = async (workspaceId: string, externalChannelId?: string) =>
    routes.findOne(scope(workspaceId, externalChannelId)).read('primary').lean();

  return {
    async listForChannel(channelId, cursor, limit = 50) {
      const limits = channelStorageConfigSchema.parse(await getLimits());
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > limits.maxMetadataPageSize ||
        (cursor !== undefined && !mongoose.isValidObjectId(cursor))
      )
        throw new TypeError('Invalid Slack route page');
      const records = await routes
        .find({
          tenantId: tenant() ?? null,
          channelId,
          ...(cursor ? { _id: { $gt: cursor } } : {}),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .select({ externalChannelId: 1, revision: 1 })
        .read('primary')
        .lean();
      const page = records.slice(0, limit);
      return {
        routes: page.map(({ externalChannelId, revision }) => ({ externalChannelId, revision })),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    read,
    async resolve(workspaceId, externalChannelId) {
      return routes
        .findOne({
          tenantId: tenant() ?? null,
          workspaceId,
          externalChannelId: { $in: [externalChannelId, null] },
        })
        .sort({ externalChannelId: -1 })
        .read('primary')
        .lean();
    },
    async assign(input) {
      await ensureIndexes();
      const tenantId = tenant();
      const { workspaceId, channelId, userId, channelRevision } = input;
      if (!(await openChannelOwner(mongoose, { userId, tenantId })))
        return { ok: false, code: 'principal_unavailable' };
      const target = scope(workspaceId, input.externalChannelId);
      const [workspace, previous] = await Promise.all([
        workspaces
          .findOne({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
          .read('primary')
          .lean(),
        routes.findOne(target).read('primary').lean(),
      ]);
      if (!workspace) return { ok: false, code: 'workspace_unavailable' };
      if (previous?.revision !== input.expectedRevision)
        return { ok: false, code: 'route_changed' };
      const isManager = async () =>
        input.isBotAdmin === true || botAccess.allows(workspace, userId);
      if (!(await isManager())) return { ok: false, code: 'bot_access_required' };
      const parent = { channelId, tenantId: tenantId ?? null, type: 'slack' as const };
      const channel = await channels
        .findOne({
          ...parent,
          status: input.activate ? { $in: ['pending_install', 'disabled'] } : 'active',
          workspaceId,
          credentialMode: 'per_user',
          revision: channelRevision,
          ...(input.activate ? { createdBy: userId } : {}),
        })
        .read('primary')
        .lean();
      if (!channel) return { ok: false, code: 'channel_unavailable' };

      // The channel comes first: without a route it receives nothing, while a route to a channel
      // that is not active would take messages away from the previous one.
      const activated = nanoid();
      if (input.activate) {
        const { appId, teamId, botUserId } = workspace;
        const changed = await channels.updateOne(
          { ...parent, revision: channelRevision, status: channel.status },
          { $set: { status: 'active', revision: activated, slack: { appId, teamId, botUserId } } },
        );
        if (!changed.matchedCount) return { ok: false, code: 'channel_unavailable' };
      }
      const refuse = async (code: RouteRefusal): Promise<RouteResult> => {
        if (input.activate)
          await channels.updateOne(
            { ...parent, revision: activated, status: 'active' },
            {
              $set: {
                status: channel.status,
                revision: channelRevision,
                ...(channel.slack && { slack: channel.slack }),
              },
              ...(!channel.slack && { $unset: { slack: 1 } }),
            },
          );
        return { ok: false, code };
      };

      const route: SlackRouteRecord = {
        tenantId,
        workspaceId,
        externalChannelId: input.externalChannelId,
        channelId,
        revision: nanoid(),
      };
      const stored = { ...route, unchecked: true };
      if (previous) {
        const replaced = await routes.replaceOne(
          { ...target, revision: previous.revision },
          stored,
        );
        if (!replaced.matchedCount) return refuse('route_changed');
      } else {
        try {
          await routes.create(stored);
        } catch (error) {
          if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000)
            return refuse('route_changed');
          throw error;
        }
      }
      // What was true before the route was stored may have ended since.
      const [deleted, departed, installed, managed] = await Promise.all([
        isChannelScopeClosed(mongoose, tenantId, channelId),
        isChannelOwnerClosed(mongoose, { userId, tenantId }),
        isSlackWorkspaceActive(mongoose, { workspaceId, tenantId }),
        isManager(),
      ]);
      const own = { ...target, revision: route.revision };
      if (!deleted && !departed && installed && managed) {
        await routes.updateOne(own, { $unset: { unchecked: 1 } });
        return { ok: true, route };
      }
      if (previous) {
        await routes.replaceOne(own, { ...previous, unchecked: true });
        await settleRoute(mongoose, previous);
      } else await routes.deleteOne(own);
      if (deleted) return refuse('channel_unavailable');
      if (departed) return refuse('principal_unavailable');
      return refuse(installed ? 'bot_access_required' : 'workspace_unavailable');
    },
    async remove(input) {
      await ensureIndexes();
      if (!(await openChannelOwner(mongoose, { userId: input.userId, tenantId: tenant() })))
        return { ok: false, code: 'principal_unavailable' };
      const route = await routes
        .findOneAndDelete({
          ...scope(input.workspaceId, input.externalChannelId),
          revision: input.expectedRevision,
          ...(input.channelId ? { channelId: input.channelId } : {}),
        })
        .lean();
      return route ? { ok: true, route: null } : { ok: false, code: 'route_changed' };
    },
  };
}
