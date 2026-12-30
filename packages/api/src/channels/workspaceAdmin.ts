import { z } from 'zod';
import { getTenantId } from '@librechat/data-schemas';
import { tenantIdSchema } from 'librechat-data-provider';
import type {
  SlackChannelOption,
  SlackWorkspaceRoutes,
  SlackChannelOptions,
  SlackWorkspaceRouteRow,
  SlackWorkspaceAgentOption,
} from 'librechat-data-provider';
import type {
  AgentChannelMethods,
  AllMethods,
  ChannelIdentityRecord,
  SlackWorkspaceStorage,
  SlackRouteStorage,
} from '@librechat/data-schemas';
import type { Request, Response, RequestHandler } from 'express';
import type { Keyv } from 'keyv';
import type { SlackWorkspacePrincipal, SlackWorkspaceFetch, SlackGatewayState } from './workspaces';
import type { createSlackWorkspaceSettingsReader } from './workspaceRuntime';
import { decryptCredential } from '~/crypto/credentials';
import { getSafeErrorMetadata } from '~/utils/errors';
import { readSlackJSON } from './workspaces';

/** How often one process refreshes the gateway's check-in, and how long one counts as recent. */
const GATEWAY_BEAT_MS = 30_000;
const GATEWAY_STALE_MS = 120_000;
/** A team's last event is stored at most this often; the status only asks whether one arrived. */
const EVENT_MARK_MS = 10 * 60_000;
const EVENT_MARKS = 10_000;
const ANSWER_MARK_MS = 60_000;
/** The picker reads at most this many channels from Slack, and keeps them briefly per workspace. */
const CHANNEL_PAGES = 5;
const CHANNEL_PAGE_SIZE = 200;
const CHANNEL_CACHE_MS = 60_000;
const CHANNEL_CACHE_ENTRIES = 500;
const CHANNEL_RESULTS = 100;
/** Bounds the routes and agent connections read for one table. */
const ROUTE_PAGES = 20;
const AGENT_PAGES = 20;
/** A pasted channel link or ID, which reaches a channel the bounded list did not read. */
const CHANNEL_REFERENCE = /(?:^|\/archives\/)([CG][A-Z0-9]{6,})(?:$|[/?#])/;

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
/** Channel and group IDs from the picker, and `D` routes set from an agent's channel settings. */
const externalChannelId = z
  .string()
  .regex(/^[CDG][A-Z0-9]+$/)
  .max(128);
const channelQuery = z.object({ q: z.string().trim().max(200).optional() }).strict();
const routeQuery = z
  .object({
    cursor: z
      .string()
      .regex(/^[a-f\d]{24}$/i)
      .optional(),
  })
  .strict();
const assignInput = z
  .object({
    externalChannelId: externalChannelId.optional(),
    channelId: identifier,
    expectedRevision: identifier.optional(),
  })
  .strict();
const removeInput = z
  .object({ externalChannelId: externalChannelId.optional(), expectedRevision: identifier })
  .strict();
const slackChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  is_private: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
});
const slackChannels = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  channels: z.array(slackChannelSchema).optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const slackChannel = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  channel: slackChannelSchema.optional(),
});
const slackResult = z.object({ ok: z.boolean(), error: z.string().optional() });
const slackPermalink = z.object({ ok: z.boolean(), permalink: z.string().optional() });

/** Whether a channel gateway is checking in, shared by every server through the cache. */
export interface SlackGatewayPulse {
  /** `tenantAddresses`: this gateway reads callback addresses that name no app. */
  beat(features?: { tenantAddresses?: boolean }): void;
  read(): Promise<SlackGatewayState>;
}

export function createSlackGatewayPulse(
  cache: Pick<Keyv, 'get' | 'set'>,
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void,
  now: () => number = Date.now,
): SlackGatewayPulse {
  const last = new Map<string, number>();
  /* `gateway` and the kind's own entry share one time, so they also expire together. */
  const stamp = (key: string) => {
    const at = now();
    if (at - (last.get(key) ?? 0) < GATEWAY_BEAT_MS) return;
    last.set(key, at);
    Promise.all([
      cache.set(key, at, GATEWAY_STALE_MS),
      cache.set('gateway', at, GATEWAY_STALE_MS),
    ]).catch((error: unknown) => {
      last.delete(key);
      logError(getSafeErrorMetadata(error));
    });
  };
  const fresh = async (key: string) => {
    const at = await cache.get(key);
    return typeof at === 'number' && now() - at < GATEWAY_STALE_MS;
  };
  return {
    beat(features) {
      /* Servers of the release before write and read `gateway` and the addresses key. */
      stamp(features?.tenantAddresses ? 'gateway:tenant-addresses' : 'gateway:old');
    },
    async read() {
      const [seen, addressed, old] = await Promise.all(
        ['gateway', 'gateway:tenant-addresses', 'gateway:old'].map(fresh),
      );
      /* Such a server records an old gateway as `gateway` alone. */
      return { seen, addressed, outdated: old || (seen && !addressed) };
    },
  };
}

/**
 * Stamps a team's last event without delaying the event, at most once per interval per process.
 * A workspace with no stamp, as after a new signing secret, is stamped at once.
 */
export function createSlackEventMarker(
  storage: Pick<SlackWorkspaceStorage, 'markEvent'>,
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void,
  now: () => number = Date.now,
): (workspaceId: string, unstamped?: boolean) => void {
  const marked = new Map<string, number>();
  return (workspaceId, unstamped) => {
    const at = now();
    const key = `${getTenantId() ?? '_'}:${workspaceId}`;
    if (!unstamped && at - (marked.get(key) ?? 0) < EVENT_MARK_MS) return;
    if (marked.size >= EVENT_MARKS) marked.clear();
    marked.set(key, at);
    storage.markEvent(workspaceId, new Date(at), EVENT_MARK_MS).catch((error: unknown) => {
      marked.delete(key);
      logError(getSafeErrorMetadata(error));
    });
  };
}

/**
 * Stamps when Slack last accepted a whole answer of a team's bot, without delaying the delivery.
 * The write alone keeps it to once per interval, so an answer after the time was cleared, as by a
 * new signing secret, counts at once.
 */
export function createSlackAnswerMarker(
  storage: Pick<SlackWorkspaceStorage, 'markAnswer'>,
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void,
  now: () => number = Date.now,
): (workspaceId: string) => void {
  return (workspaceId) => {
    storage
      .markAnswer(workspaceId, new Date(now()), ANSWER_MARK_MS)
      .catch((error: unknown) => logError(getSafeErrorMetadata(error)));
  };
}

export interface SlackWorkspaceAdminHandlers {
  channels: RequestHandler;
  test: RequestHandler;
  routes: RequestHandler;
  assignRoute: RequestHandler;
  removeRoute: RequestHandler;
}

class SlackRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

type SlackApp = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createSlackWorkspaceSettingsReader>>>['app']
>;

/** Calls one Slack Web API method with the workspace's bot token. */
type SlackWorkspaceRecord = Awaited<ReturnType<SlackWorkspaceStorage['read']>>;

/** The bot token of an active workspace; one that is gone or disconnected is refused. */
async function botToken(record: SlackWorkspaceRecord): Promise<string> {
  if (record?.status !== 'active' || !record.encryptedBotToken)
    throw new SlackRefusal('workspace_unavailable');
  return decryptCredential(record.encryptedBotToken);
}

/** Calls Slack with a token already read, or with the workspace record to read it from. */
async function callSlack(
  fetch: SlackWorkspaceFetch,
  credential: string | SlackWorkspaceRecord,
  app: Pick<SlackApp, 'requestTimeoutMs' | 'maxResponseBytes'>,
  method: string,
  params: Record<string, string>,
): Promise<unknown> {
  const bearer = typeof credential === 'string' ? credential : await botToken(credential);
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(app.requestTimeoutMs),
  });
  if (!response.ok) throw new SlackRefusal('slack_unavailable');
  return readSlackJSON(response, app.maxResponseBytes);
}

/**
 * A channel's name for a conversation's Slack mark; none for a DM or group DM (whose `G` ID and
 * generated `mpdm-*` name look like a private channel's), a missing scope or an outage.
 */
export function createSlackChannelNamer(deps: {
  storage: Pick<SlackWorkspaceStorage, 'read'>;
  readSettings: ReturnType<typeof createSlackWorkspaceSettingsReader>;
  fetch: SlackWorkspaceFetch;
}): (workspaceId: string, channelId: string) => Promise<string | undefined> {
  return async (workspaceId, channelId) => {
    if (!/^[CG]/.test(channelId)) return undefined;
    const record = await deps.storage.read(workspaceId);
    if (record?.status !== 'active') return undefined;
    const { app } = await deps.readSettings(record.appId);
    if (!app) return undefined;
    const result = slackChannel.safeParse(
      await callSlack(deps.fetch, record, app, 'conversations.info', { channel: channelId }),
    );
    const channel = result.success && result.data.ok ? result.data.channel : undefined;
    return channel && !channel.is_im && !channel.is_mpim ? channel.name : undefined;
  };
}

/**
 * A thread's permalink through `chat.getPermalink`, the documented way to link a message: Slack's
 * `app_redirect` and `slack://` links open a channel but take no message timestamp.
 */
export function createSlackPermalinker(deps: {
  storage: Pick<SlackWorkspaceStorage, 'read'>;
  readSettings: ReturnType<typeof createSlackWorkspaceSettingsReader>;
  fetch: SlackWorkspaceFetch;
}): (workspaceId: string, channelId: string, ts: string) => Promise<string | undefined> {
  return async (workspaceId, channelId, ts) => {
    const record = await deps.storage.read(workspaceId);
    if (record?.status !== 'active') return undefined;
    const { app } = await deps.readSettings(record.appId);
    if (!app) return undefined;
    const result = slackPermalink.safeParse(
      await callSlack(deps.fetch, record, app, 'chat.getPermalink', {
        channel: channelId,
        message_ts: ts,
      }),
    );
    return result.success && result.data.ok ? result.data.permalink : undefined;
  };
}

/** Workspace-side routing and checks for bot managers and Slack administrators. */
export function createSlackWorkspaceAdminHandlers(deps: {
  storage: SlackWorkspaceStorage;
  routes: SlackRouteStorage;
  channels: Pick<AgentChannelMethods, 'listWorkspaceAgentChannels' | 'getAgentChannelMetadata'>;
  /** Tells a deleted agent from one the caller may not view. */
  findAgentIdentity: AllMethods['findAgentIdentity'];
  listLinks: (tenantId: string, userId: string) => Promise<ChannelIdentityRecord[]>;
  getAgentName: (
    id: string,
    tenantId: string | undefined,
    viewer: { userId: string },
  ) => Promise<string | undefined>;
  canManage: (principal: SlackWorkspacePrincipal) => Promise<boolean>;
  isPrincipalActive: (id: string) => Promise<boolean>;
  readSettings: ReturnType<typeof createSlackWorkspaceSettingsReader>;
  fetch: SlackWorkspaceFetch;
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
  now?: () => number;
}): SlackWorkspaceAdminHandlers {
  const now = deps.now ?? Date.now;
  const cached = new Map<string, { at: number; value: Promise<SlackChannelOptions> }>();
  type Settings = Awaited<ReturnType<typeof deps.readSettings>>;
  type Context = {
    principal: SlackWorkspacePrincipal;
    workspace: NonNullable<Awaited<ReturnType<SlackWorkspaceStorage['metadata']>>>;
    app: NonNullable<Settings['app']>;
    channels: Settings['channels'];
    isBotAdmin: boolean;
  };

  /** Only a bot manager or a Slack administrator reaches an active workspace's tools. */
  const managed =
    (action: (req: Request, res: Response, context: Context) => Promise<void>): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const user = z
        .object({ id: identifier, tenantId: tenantIdSchema.nullish() })
        .safeParse(req.user);
      if (!user.success) {
        res.status(401).json({ error: 'forbidden' });
        return;
      }
      const principal = { id: user.data.id, tenantId: user.data.tenantId || undefined };
      if ((getTenantId() || undefined) !== principal.tenantId) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
      const id = identifier.safeParse(req.params.workspaceId);
      if (!id.success) {
        res.sendStatus(400);
        return;
      }
      try {
        const [active, workspace, isBotAdmin] = await Promise.all([
          deps.isPrincipalActive(principal.id),
          deps.storage.metadata(id.data, principal.id),
          deps.canManage(principal),
        ]);
        if (!active) {
          res.status(403).json({ error: 'forbidden' });
          return;
        }
        if (workspace?.status !== 'active') {
          res.sendStatus(404);
          return;
        }
        if (!isBotAdmin && workspace.canManageBot !== true) {
          res.status(403).json({ error: 'bot_access_required' });
          return;
        }
        const settings = await deps.readSettings(workspace.appId);
        if (
          !settings.channels.enabled ||
          settings.channels.transport !== 'webhook' ||
          !settings.channels.slackApp?.enabled ||
          !settings.app
        ) {
          res.sendStatus(404);
          return;
        }
        await action(req, res, {
          principal,
          workspace,
          app: settings.app,
          channels: settings.channels,
          isBotAdmin,
        });
      } catch (error) {
        if (error instanceof SlackRefusal) {
          res.status(error.code === 'missing_scope' ? 409 : 502).json({
            error: error.code === 'missing_scope' ? 'missing_scopes' : 'slack_unavailable',
          });
          return;
        }
        deps.logError(getSafeErrorMetadata(error));
        res.status(503).json({ error: 'workspace_admin_unavailable' });
      }
    };

  /** The bot token of the still-active workspace, read once per Slack operation. */
  async function token(context: Context): Promise<string> {
    return botToken(await deps.storage.read(context.workspace.workspaceId));
  }

  async function slack(
    context: Context,
    method: string,
    params: Record<string, string>,
    bearer?: string,
  ): Promise<unknown> {
    return callSlack(deps.fetch, bearer ?? (await token(context)), context.app, method, params);
  }

  async function readChannels(context: Context): Promise<SlackChannelOptions> {
    const channels: SlackChannelOption[] = [];
    const bearer = await token(context);
    let cursor: string | undefined;
    for (let page = 0; page < CHANNEL_PAGES; page++) {
      const result = slackChannels.parse(
        await slack(
          context,
          'conversations.list',
          {
            types: 'public_channel,private_channel',
            exclude_archived: 'true',
            limit: String(CHANNEL_PAGE_SIZE),
            ...(cursor ? { cursor } : {}),
          },
          bearer,
        ),
      );
      if (!result.ok) throw new SlackRefusal(result.error ?? 'slack_unavailable');
      for (const channel of result.channels ?? []) {
        if (channel.is_archived) continue;
        channels.push({
          id: channel.id,
          name: channel.name,
          private: channel.is_private === true,
          routed: false,
        });
      }
      cursor = result.response_metadata?.next_cursor || undefined;
      if (!cursor) return { channels };
    }
    return { channels, truncated: true };
  }

  /** Shares one Slack read per workspace revision for a short time; a failed read is not kept. */
  function listChannels(context: Context): Promise<SlackChannelOptions> {
    const key = `${getTenantId() ?? '_'}:${context.workspace.workspaceId}:${context.workspace.revision}`;
    const hit = cached.get(key);
    if (hit && now() - hit.at < CHANNEL_CACHE_MS) return hit.value;
    if (cached.size >= CHANNEL_CACHE_ENTRIES) cached.clear();
    const value = readChannels(context);
    cached.set(key, { at: now(), value });
    value.catch(() => cached.delete(key));
    return value;
  }

  async function routedChannels(context: Context): Promise<Set<string>> {
    const routed = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < ROUTE_PAGES; page++) {
      const result = await deps.routes.listForWorkspace(
        context.workspace.workspaceId,
        cursor,
        context.channels.maxMetadataPageSize,
      );
      for (const route of result.routes)
        if (route.externalChannelId) routed.add(route.externalChannelId);
      if (!result.next) break;
      cursor = result.next;
    }
    return routed;
  }

  async function agentOptions(context: Context): Promise<SlackWorkspaceAgentOption[]> {
    const agents = new Map<string, string>();
    let cursor: string | undefined;
    for (let page = 0; page < AGENT_PAGES; page++) {
      const result = await deps.channels.listWorkspaceAgentChannels(
        context.workspace.workspaceId,
        cursor,
        context.channels.maxMetadataPageSize,
      );
      for (const connection of result.channels)
        if (!agents.has(connection.agentId)) agents.set(connection.agentId, connection.channelId);
      if (!result.next) break;
      cursor = result.next;
    }
    const names = await Promise.all(
      [...agents.keys()].map((agentId) =>
        deps.getAgentName(agentId, context.principal.tenantId, { userId: context.principal.id }),
      ),
    );
    return [...agents].flatMap(([agentId, channelId], index) => {
      const name = names[index];
      return name ? [{ agentId, channelId, name }] : [];
    });
  }

  /** Finds one channel by ID, for a workspace with more channels than the list reads. */
  async function findChannel(context: Context, id: string): Promise<SlackChannelOption | null> {
    const result = slackChannel.parse(await slack(context, 'conversations.info', { channel: id }));
    if (!result.ok) {
      if (result.error === 'channel_not_found') return null;
      throw new SlackRefusal(result.error ?? 'slack_unavailable');
    }
    const channel = result.channel;
    if (!channel || channel.is_archived || !/^[CG]/.test(channel.id)) return null;
    return {
      id: channel.id,
      name: channel.name,
      private: channel.is_private === true,
      routed: false,
    };
  }

  return {
    channels: managed(async (req, res, context) => {
      const input = channelQuery.safeParse(req.query);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const reference = CHANNEL_REFERENCE.exec(input.data.q ?? '')?.[1];
      const [listed, routed] = await Promise.all([listChannels(context), routedChannels(context)]);
      const query = (input.data.q ?? '').replace(/^#/, '').toLowerCase();
      let matches = reference
        ? listed.channels.filter((channel) => channel.id === reference)
        : listed.channels.filter((channel) => channel.name.includes(query));
      if (reference && !matches.length) {
        const found = await findChannel(context, reference);
        matches = found ? [found] : [];
      }
      res.json({
        channels: matches
          .slice(0, CHANNEL_RESULTS)
          .map((channel) => ({ ...channel, routed: routed.has(channel.id) })),
        ...(listed.truncated || matches.length > CHANNEL_RESULTS ? { truncated: true } : {}),
      } satisfies SlackChannelOptions);
    }),
    test: managed(async (_req, res, context) => {
      const links = await deps.listLinks(context.principal.tenantId || '_', context.principal.id);
      const link = links.find(
        (record) =>
          record.state === 'active' &&
          record.expiresAtMs > now() &&
          record.identity.provider === undefined &&
          record.identity.teamId === context.workspace.teamId &&
          /* Two apps can join one team: only a link made through this workspace's app names the
           *  account to message. A legacy link without an app cannot tell, so it does not count. */
          record.identity.appId === context.workspace.appId,
      );
      if (!link) {
        res.status(409).json({ error: 'not_linked' });
        return;
      }
      const result = slackResult.parse(
        await slack(context, 'chat.postMessage', {
          channel: link.identity.externalUserId,
          text: `Test message from LibreChat: the ${context.workspace.teamName} connection works.`,
        }),
      );
      if (!result.ok) throw new SlackRefusal(result.error ?? 'slack_unavailable');
      res.sendStatus(204);
    }),
    routes: managed(async (req, res, context) => {
      const input = routeQuery.safeParse(req.query);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const [page, agents, names] = await Promise.all([
        deps.routes.listForWorkspace(
          context.workspace.workspaceId,
          input.data.cursor,
          context.channels.maxMetadataPageSize,
        ),
        agentOptions(context),
        // Names are a convenience: rows keep their IDs when the bot cannot list channels.
        listChannels(context).then(
          (listed) => new Map(listed.channels.map((channel) => [channel.id, channel])),
          () => new Map<string, SlackChannelOption>(),
        ),
      ]);
      const connections = await Promise.all(
        page.routes.map((route) => deps.channels.getAgentChannelMetadata(route.channelId)),
      );
      const known = new Map(agents.map((agent) => [agent.agentId, agent.name]));
      const unnamed = new Set(
        connections.flatMap((connection) =>
          connection && !known.has(connection.agentId) ? [connection.agentId] : [],
        ),
      );
      const deleted = new Set(
        await Promise.all(
          [...unnamed].map(async (id) => ((await deps.findAgentIdentity(id)) ? undefined : id)),
        ),
      );
      const routes = page.routes.flatMap((route, index): SlackWorkspaceRouteRow[] => {
        const connection = connections[index];
        if (!connection) return [];
        const channel = route.externalChannelId ? names.get(route.externalChannelId) : undefined;
        const agentName = known.get(connection.agentId);
        return [
          {
            ...(route.externalChannelId ? { externalChannelId: route.externalChannelId } : {}),
            ...(channel ? { channelName: channel.name, private: channel.private } : {}),
            channelId: route.channelId,
            agentId: connection.agentId,
            ...(agentName ? { agentName } : {}),
            ...(deleted.has(connection.agentId) ? { agentDeleted: true as const } : {}),
            revision: route.revision,
          },
        ];
      });
      res.json({
        routes,
        agents,
        ...(page.next ? { next: page.next } : {}),
      } satisfies SlackWorkspaceRoutes);
    }),
    assignRoute: managed(async (req, res, context) => {
      const input = assignInput.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const connection = await deps.channels.getAgentChannelMetadata(input.data.channelId);
      const visible =
        connection?.type === 'slack' &&
        connection.status === 'active' &&
        connection.credentialMode === 'per_user' &&
        connection.workspaceId === context.workspace.workspaceId &&
        (await deps.getAgentName(connection.agentId, context.principal.tenantId, {
          userId: context.principal.id,
        })) !== undefined;
      if (!connection || !visible) {
        res.status(409).json({ error: 'channel_unavailable' });
        return;
      }
      const result = await deps.routes.assign({
        userId: context.principal.id,
        workspaceId: context.workspace.workspaceId,
        externalChannelId: input.data.externalChannelId,
        channelId: connection.channelId,
        channelRevision: connection.revision,
        expectedRevision: input.data.expectedRevision,
        isBotAdmin: context.isBotAdmin,
      });
      if (!result.ok || !result.route) {
        res.status(409).json({ error: result.ok ? 'route_changed' : result.code });
        return;
      }
      res.json({ revision: result.route.revision });
    }),
    removeRoute: managed(async (req, res, context) => {
      const input = removeInput.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const result = await deps.routes.remove({
        userId: context.principal.id,
        workspaceId: context.workspace.workspaceId,
        externalChannelId: input.data.externalChannelId,
        expectedRevision: input.data.expectedRevision,
      });
      if (!result.ok) res.status(409).json({ error: result.code });
      else res.sendStatus(204);
    }),
  };
}
