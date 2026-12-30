import { nanoid } from 'nanoid';
import { channelStorageConfigSchema } from 'librechat-data-provider';
import type { ChannelStorageConfig } from 'librechat-data-provider';
import type { SlackRouteRecord } from '~/models/slackRoute';
import { isChannelOwnerClosed, openChannelOwner } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';
import { createSlackRouteModel } from '~/models/slackRoute';
import { createAgentChannelModel } from '~/models/channel';
import { createChannelIndexGate } from './channelIndexes';
import { createSlackBotAccess } from './slackBotAccess';
import { isChannelScopeClosed } from './channelScope';
import { liveRoute } from './slackRouteScope';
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
  /**
   * One page of a workspace's live routes: the default route (DMs and mentions) first on the first
   * page, so it never waits behind older channel routes, then channel routes in creation order.
   * The first page can hold `limit + 1` routes. The revision is the stored one, which a
   * replacement or removal must name.
   */
  listForWorkspace(
    workspaceId: string,
    cursor?: string,
    limit?: number,
  ): Promise<{
    routes: Array<Pick<SlackRouteRecord, 'externalChannelId' | 'channelId' | 'revision'>>;
    next?: string;
  }>;
  /** Which of these workspaces have a route that messages follow. */
  routedWorkspaces(workspaceIds: string[]): Promise<string[]>;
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
    async listForWorkspace(workspaceId, cursor, limit = 50) {
      const limits = channelStorageConfigSchema.parse(await getLimits());
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > limits.maxMetadataPageSize ||
        (cursor !== undefined && !mongoose.isValidObjectId(cursor))
      )
        throw new TypeError('Invalid Slack route page');
      const [fallback, records] = await Promise.all([
        cursor ? null : read(workspaceId),
        routes
          .find({
            tenantId: tenant() ?? null,
            workspaceId,
            externalChannelId: { $ne: null },
            ...(cursor ? { _id: { $gt: cursor } } : {}),
          })
          .sort({ _id: 1 })
          .limit(limit + 1)
          .read('primary')
          .lean(),
      ]);
      const page = records.slice(0, limit);
      return {
        routes: [...(fallback ? [fallback] : []), ...page].flatMap((record) => {
          const route = liveRoute(record);
          return route
            ? [
                {
                  externalChannelId: route.externalChannelId ?? undefined,
                  channelId: route.channelId,
                  revision: record.revision,
                },
              ]
            : [];
        }),
        ...(records.length > limit ? { next: String(page[page.length - 1]._id) } : {}),
      };
    },
    async routedWorkspaces(workspaceIds) {
      if (!workspaceIds.length) return [];
      return routes
        .distinct('workspaceId', {
          tenantId: tenant() ?? null,
          workspaceId: { $in: workspaceIds },
          /* A new route that is not checked yet counts only if it replaced one: see `liveRoute`. */
          $or: [{ unchecked: { $ne: true } }, { replaced: { $ne: null } }],
        })
        .read('primary');
    },
    read,
    async resolve(workspaceId, externalChannelId) {
      const candidates = await routes
        .find({
          tenantId: tenant() ?? null,
          workspaceId,
          externalChannelId: { $in: [externalChannelId, null] },
        })
        .sort({ externalChannelId: -1 })
        .read('primary')
        .lean();
      for (const candidate of candidates) {
        const route = liveRoute(candidate);
        if (route) return route;
      }
      return null;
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
      const isManager = async (record: typeof workspace) =>
        input.isBotAdmin === true || botAccess.allows(record, userId);
      if (!(await isManager(workspace))) return { ok: false, code: 'bot_access_required' };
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
          {
            $set: {
              status: 'active',
              revision: activated,
              slack: { appId, teamId, botUserId },
              unchecked: true,
            },
          },
        );
        if (!changed.matchedCount) return { ok: false, code: 'channel_unavailable' };
      }
      const refuse = async (code: RouteRefusal): Promise<RouteResult> => {
        // Without the mark, another assignment relies on the activation.
        if (input.activate)
          await channels.updateOne(
            { ...parent, revision: activated, status: 'active', unchecked: true },
            {
              $set: {
                status: channel.status,
                revision: channelRevision,
                ...(channel.slack && { slack: channel.slack }),
              },
              $unset: { unchecked: 1, ...(!channel.slack && { slack: 1 }) },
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
      const live = previous && liveRoute(previous);
      const tentative = {
        unchecked: true,
        ...(live && { replaced: { channelId: live.channelId, revision: live.revision } }),
      };
      const stored = { ...route, ...tentative };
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
      const keepChannel = async () => {
        if (input.activate) return true;
        const active = { ...parent, status: 'active' as const };
        return (await channels.updateOne(active, { $unset: { unchecked: 1 } })).matchedCount === 1;
      };
      const [kept, deleted, departed, installed] = await Promise.all([
        keepChannel(),
        isChannelScopeClosed(mongoose, tenantId, channelId),
        isChannelOwnerClosed(mongoose, { userId, tenantId }),
        workspaces
          .findOne({ workspaceId, tenantId: tenantId ?? null, status: 'active' })
          .read('primary')
          .lean(),
      ]);
      const managed = installed != null && (await isManager(installed));
      const own = { ...target, revision: route.revision, unchecked: true };
      if (kept && !deleted && !departed && managed) {
        const checked = await routes.updateOne(own, { $unset: { unchecked: 1, replaced: 1 } });
        if (!checked.matchedCount) return refuse('route_changed');
        if (input.activate)
          await channels.updateOne(
            { ...parent, revision: activated },
            { $unset: { unchecked: 1 } },
          );
        return { ok: true, route };
      }
      if (previous) {
        const restored = { ...previous, ...tentative };
        await routes.replaceOne(own, restored);
        await settleRoute(mongoose, restored);
      } else await routes.deleteOne(own);
      if (deleted || !kept) return refuse('channel_unavailable');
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
