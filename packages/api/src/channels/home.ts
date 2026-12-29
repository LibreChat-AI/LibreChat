import { z } from 'zod';
import { tenantStorage } from '@librechat/data-schemas';
import {
  tenantIdSchema,
  slackRunActorSchema,
  channelActorMatchesChannel,
} from 'librechat-data-provider';
import type {
  AgentChannelRecord,
  SlackHomeStorage,
  SlackRecentThreadRecord,
  SlackRouteStorage,
  SlackUserPreferenceStorage,
  SlackWorkspaceStorage,
} from '@librechat/data-schemas';
import type {
  ChannelRunAdmission,
  ChannelRunPrincipal,
  SlackAgentSwitchResult,
  SlackHomeAgent,
  SlackHomeSnapshot,
  SlackHomeThread,
} from 'librechat-data-provider';
import type { Request, RequestHandler, Response } from 'express';
import type { createSlackWorkspaceSettingsReader } from './workspaceRuntime';
import type { ResolvedWorkspaceActor } from './authority';
import type { SlackDirectory } from './slackDispatch';
import type { ChannelServiceGuard } from './types';
import { decryptCredential } from '~/crypto/credentials';
import { acceptsChannelServiceToken } from './service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { formatSuggestedPrompts } from './assistant';

const MAX_HOME_THREADS = 5;
const MAX_LABEL_POINTS = 75;
const MAX_DESC_POINTS = 160;

const slackId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^:\s/\\]+$/);

const workspaceActorBody = z
  .object({
    tenantId: tenantIdSchema,
    appId: z
      .string()
      .regex(/^A[A-Z0-9]+$/)
      .max(256),
    teamId: slackId,
    externalUserId: slackId,
  })
  .strict();

const workspaceSwitchBody = workspaceActorBody
  .extend({
    channelId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[\w-]+$/)
      .optional(),
    query: z.string().trim().min(1).max(200).optional(),
    reset: z.boolean().optional(),
  })
  .strict();

const channelHomeBody = z
  .object({
    actor: slackRunActorSchema,
  })
  .strict();

export interface SlackHomeAgentDoc {
  id: string;
  name?: string | null;
  description?: string | null;
  conversation_starters?: string[] | null;
}

function cleanSingleLine(raw: string | null | undefined, maxPoints: number): string {
  if (!raw) return '';
  const compact = raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  const points = [...compact];
  if (points.length <= maxPoints) return compact;
  return `${points
    .slice(0, maxPoints - 1)
    .join('')
    .trimEnd()}…`;
}

function conversationUrl(
  publicBaseUrl: string | undefined,
  conversationId?: string,
): string | undefined {
  if (!publicBaseUrl || !conversationId) return undefined;
  try {
    const base = new URL(publicBaseUrl);
    if (
      base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
    )
      return undefined;
    return new URL(
      `c/${encodeURIComponent(conversationId)}`,
      `${publicBaseUrl.replace(/\/+$/, '')}/`,
    ).toString();
  } catch {
    return undefined;
  }
}

function matchAgentQuery(agents: readonly SlackHomeAgent[], rawQuery: string): SlackHomeAgent[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const exactId = agents.filter(
    (agent) => agent.channelId.toLowerCase() === query || agent.agentId.toLowerCase() === query,
  );
  if (exactId.length) return exactId;
  const exactName = agents.filter((agent) => agent.name.toLowerCase() === query);
  if (exactName.length) return exactName;
  const prefix = agents.filter((agent) => agent.name.toLowerCase().startsWith(query));
  if (prefix.length === 1) return prefix;
  if (prefix.length > 1) return prefix;
  return agents.filter((agent) => agent.name.toLowerCase().includes(query));
}

function projectThreads(
  threads: readonly SlackRecentThreadRecord[],
  agentsById: ReadonlyMap<string, SlackHomeAgentDoc | null>,
  publicBaseUrl?: string,
): SlackHomeThread[] {
  return threads.map((thread) => {
    const doc = agentsById.get(thread.agentId);
    const url = thread.responseId
      ? conversationUrl(publicBaseUrl, thread.conversationId)
      : undefined;
    return {
      runId: thread.runId,
      channelId: thread.channelId,
      agentName: cleanSingleLine(doc?.name, MAX_LABEL_POINTS) || thread.agentId,
      externalChannelId: thread.externalChannelId,
      externalThreadKey: thread.externalThreadKey,
      state: thread.state,
      updatedAt: thread.receivedAt,
      ...(url ? { url } : {}),
    };
  });
}

export interface SlackWorkspaceHomeDependencies extends SlackDirectory {
  readSettings: ReturnType<typeof createSlackWorkspaceSettingsReader>;
  workspaces: SlackWorkspaceStorage;
  routes: SlackRouteStorage;
  preferences: SlackUserPreferenceStorage;
  home: SlackHomeStorage;
  resolveWorkspaceActor: (input: {
    tenantId: string;
    workspaceId: string;
    teamId: string;
    externalUserId: string;
    now?: number;
  }) => Promise<ResolvedWorkspaceActor | null>;
  canViewAgent: (actor: { userId: string; role: string }, agentId: string) => Promise<boolean>;
  getAgent: (agentId: string) => Promise<SlackHomeAgentDoc | null>;
  serviceToken: () => string | undefined;
  publicBaseUrl?: string;
  logError: (metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
  now?: () => number;
}

export function createSlackWorkspaceHomeHandlers(deps: SlackWorkspaceHomeDependencies): {
  home: RequestHandler;
  switchAgent: RequestHandler;
} {
  const now = deps.now ?? Date.now;

  async function authorizedWorkspaceAgents(
    actor: ResolvedWorkspaceActor,
    workspaceId: string,
    tenantId: string,
    externalUserId: string,
  ): Promise<{
    agents: SlackHomeAgent[];
    activeChannelId?: string;
    defaultChannelId?: string;
    agentsById: Map<string, SlackHomeAgentDoc | null>;
    checkedAgents: Map<string, boolean>;
    missing: Set<string>;
  }> {
    const uniqueAgentIds = [...new Set(actor.channels.map((channel) => channel.agentId))];
    const [viewResults, preference, defaultRoute, owners] = await Promise.all([
      Promise.all(
        uniqueAgentIds.map(
          async (agentId) => [agentId, await deps.canViewAgent(actor, agentId)] as const,
        ),
      ),
      deps.preferences.read({ tenantId, workspaceId, externalUserId }),
      deps.routes.read(workspaceId),
      deps.owners([...new Set(actor.channels.map((channel) => channel.createdBy))]),
    ]);
    const checkedAgents = new Map<string, boolean>(viewResults);
    const allowedAgentIds = new Set(
      viewResults.filter(([, allowed]) => allowed).map(([agentId]) => agentId),
    );
    const [docs, absent] = await Promise.all([
      Promise.all([...allowedAgentIds].map(async (id) => [id, await deps.getAgent(id)] as const)),
      // A deleted agent can also fail VIEW. Never load a denied agent's profile.
      Promise.all(
        uniqueAgentIds
          .filter((id) => !allowedAgentIds.has(id))
          .map(async (id) => ((await deps.hasAgent(id)) ? null : id)),
      ),
    ]);
    const agentsById = new Map<string, SlackHomeAgentDoc | null>(docs);
    const deleted = new Set(absent);
    const missing = new Set<string>();
    const allowedChannels = actor.channels.filter((channel) => {
      if (
        !owners.has(channel.createdBy) ||
        deleted.has(channel.agentId) ||
        agentsById.get(channel.agentId) === null
      ) {
        missing.add(channel.channelId);
        return false;
      }
      return allowedAgentIds.has(channel.agentId);
    });
    const allowedChannelIds = new Set(allowedChannels.map((channel) => channel.channelId));
    const defaultChannelId =
      defaultRoute?.channelId && allowedChannelIds.has(defaultRoute.channelId)
        ? defaultRoute.channelId
        : undefined;
    let activeChannelId = defaultChannelId;
    if (preference?.userId === actor.userId) {
      // Dispatch stops at a deleted preference. Leave the default selectable for recovery.
      if (missing.has(preference.channelId)) activeChannelId = undefined;
      else if (allowedChannelIds.has(preference.channelId)) activeChannelId = preference.channelId;
    }
    const agents: SlackHomeAgent[] = allowedChannels.map((channel) => {
      const doc = agentsById.get(channel.agentId);
      const description = cleanSingleLine(doc?.description, MAX_DESC_POINTS);
      return {
        channelId: channel.channelId,
        agentId: channel.agentId,
        name: cleanSingleLine(doc?.name, MAX_LABEL_POINTS) || channel.agentId,
        ...(description ? { description } : {}),
        linked: actor.linkedChannelIds.has(channel.channelId),
        selected: channel.channelId === activeChannelId,
        ...(channel.channelId === defaultChannelId ? { isDefault: true } : {}),
      };
    });
    return { agents, activeChannelId, defaultChannelId, agentsById, checkedAgents, missing };
  }

  function wrap<T extends z.infer<typeof workspaceActorBody>>(
    schema: z.ZodType<T>,
    action: (
      input: T,
      workspace: NonNullable<Awaited<ReturnType<SlackWorkspaceStorage['route']>>>,
      nativeSessions: boolean,
      res: Response,
    ) => Promise<void>,
  ): RequestHandler {
    return async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      if (!acceptsChannelServiceToken(req.get('authorization'), deps.serviceToken())) {
        res.status(401).json({ error: 'invalid_service_auth' });
        return;
      }
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.sendStatus(400);
        return;
      }
      try {
        const input = parsed.data;
        await tenantStorage.run(
          { tenantId: input.tenantId === '_' ? undefined : input.tenantId },
          async () => {
            const settings = await deps.readSettings(input.appId);
            if (
              !settings.channels.enabled ||
              settings.channels.transport !== 'webhook' ||
              !settings.channels.slackApp?.enabled ||
              !settings.app ||
              settings.app.appId !== input.appId
            ) {
              res.sendStatus(404);
              return;
            }
            const workspace = await deps.workspaces.route(input.appId, input.teamId);
            if (!workspace || (workspace.tenantId || '_') !== input.tenantId) {
              res.sendStatus(404);
              return;
            }
            await tenantStorage.run({ tenantId: workspace.tenantId }, async () => {
              await action(input, workspace, settings.channels.nativeSessions, res);
            });
          },
        );
      } catch (error) {
        deps.logError(getSafeErrorMetadata(error));
        res.status(503).json({ error: 'slack_home_unavailable' });
      }
    };
  }

  const home = wrap(workspaceActorBody, async (input, workspace, nativeSessions, res) => {
    const current = await deps.workspaces.read(workspace.workspaceId);
    if (current?.status !== 'active' || !current.encryptedBotToken) {
      res.sendStatus(404);
      return;
    }
    const [botToken, actor] = await Promise.all([
      decryptCredential(current.encryptedBotToken),
      deps.resolveWorkspaceActor({
        tenantId: input.tenantId,
        workspaceId: workspace.workspaceId,
        teamId: input.teamId,
        externalUserId: input.externalUserId,
        now: now(),
      }),
    ]);
    if (!actor) {
      res.json({
        linked: false,
        botToken,
        nativeSessions,
        agents: [],
        recentThreads: [],
      } satisfies SlackHomeSnapshot);
      return;
    }
    const [{ agents, activeChannelId, agentsById, checkedAgents, missing }, rawThreads] =
      await Promise.all([
        authorizedWorkspaceAgents(
          actor,
          workspace.workspaceId,
          input.tenantId,
          input.externalUserId,
        ),
        deps.home.listRecentUserThreads({
          tenantId: input.tenantId,
          userId: actor.userId,
          workspaceId: workspace.workspaceId,
          limit: MAX_HOME_THREADS,
        }),
      ]);
    const uncheckedThreadAgents = [
      ...new Set(rawThreads.map((t) => t.agentId).filter((id) => !checkedAgents.has(id))),
    ];
    if (uncheckedThreadAgents.length) {
      const extraChecks = await Promise.all(
        uncheckedThreadAgents.map(async (id) => [id, await deps.canViewAgent(actor, id)] as const),
      );
      for (const [id, allowed] of extraChecks) checkedAgents.set(id, allowed);
    }
    const allowedThreads = rawThreads.filter(
      (thread) => checkedAgents.get(thread.agentId) === true,
    );
    const missingThreadAgents = [
      ...new Set(allowedThreads.map((t) => t.agentId).filter((id) => !agentsById.has(id))),
    ];
    if (missingThreadAgents.length) {
      const extraDocs = await Promise.all(
        missingThreadAgents.map(async (id) => [id, await deps.getAgent(id)] as const),
      );
      for (const [id, doc] of extraDocs) agentsById.set(id, doc);
    }
    const activeChannel = agents.find((agent) => agent.channelId === activeChannelId);
    const activeDoc = activeChannel ? agentsById.get(activeChannel.agentId) : undefined;
    const suggestedPrompts = formatSuggestedPrompts(activeDoc?.conversation_starters);
    const accountLabel = cleanSingleLine(actor.accountLabel, MAX_LABEL_POINTS);
    res.json({
      linked: true,
      ...(!agents.length && missing.size ? { missingAgent: true } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      botToken,
      nativeSessions,
      ...(activeChannelId ? { activeChannelId } : {}),
      agents,
      recentThreads: projectThreads(allowedThreads, agentsById, deps.publicBaseUrl),
      ...(suggestedPrompts.length ? { suggestedPrompts } : {}),
    } satisfies SlackHomeSnapshot);
  });

  const switchAgent = wrap(workspaceSwitchBody, async (input, workspace, _nativeSessions, res) => {
    const actor = await deps.resolveWorkspaceActor({
      tenantId: input.tenantId,
      workspaceId: workspace.workspaceId,
      teamId: input.teamId,
      externalUserId: input.externalUserId,
      now: now(),
    });
    if (!actor) {
      res.json({ ok: false, error: 'unlinked' } satisfies SlackAgentSwitchResult);
      return;
    }
    const { agents, activeChannelId, defaultChannelId, missing } = await authorizedWorkspaceAgents(
      actor,
      workspace.workspaceId,
      input.tenantId,
      input.externalUserId,
    );
    if (
      (input.channelId && missing.has(input.channelId)) ||
      (!agents.length && missing.size && !input.reset)
    ) {
      res.json({
        ok: false,
        error: 'not_found',
        missingAgent: true,
        agents,
      } satisfies SlackAgentSwitchResult);
      return;
    }
    if (input.reset) {
      await deps.preferences.clear({
        tenantId: input.tenantId,
        workspaceId: workspace.workspaceId,
        externalUserId: input.externalUserId,
      });
      const fallbackId = defaultChannelId;
      const updated = agents.map((agent) => ({
        ...agent,
        selected: agent.channelId === fallbackId,
      }));
      res.json({
        ok: true,
        cleared: true,
        selected: updated.find((agent) => agent.selected) ?? null,
        agents: updated,
      } satisfies SlackAgentSwitchResult);
      return;
    }
    let chosen: SlackHomeAgent | undefined;
    if (input.channelId) {
      chosen = agents.find((agent) => agent.channelId === input.channelId);
      if (!chosen) {
        res.json({ ok: false, error: 'unauthorized', agents } satisfies SlackAgentSwitchResult);
        return;
      }
    } else if (input.query) {
      const matches = matchAgentQuery(agents, input.query);
      if (matches.length === 0) {
        res.json({ ok: false, error: 'not_found', agents } satisfies SlackAgentSwitchResult);
        return;
      }
      if (matches.length > 1) {
        res.json({
          ok: false,
          error: 'ambiguous',
          agents: matches,
        } satisfies SlackAgentSwitchResult);
        return;
      }
      chosen = matches[0];
    } else {
      res.json({
        ok: true,
        selected: agents.find((agent) => agent.channelId === activeChannelId) ?? null,
        agents,
      } satisfies SlackAgentSwitchResult);
      return;
    }
    const stored = await deps.preferences.set({
      tenantId: input.tenantId,
      workspaceId: workspace.workspaceId,
      externalUserId: input.externalUserId,
      userId: actor.userId,
      channelId: chosen.channelId,
      now: now(),
    });
    if (stored === 'closed') {
      res.json({ ok: false, error: 'unauthorized', agents } satisfies SlackAgentSwitchResult);
      return;
    }
    const updated = agents.map((agent) => ({
      ...agent,
      selected: agent.channelId === chosen!.channelId,
    }));
    res.json({
      ok: true,
      selected: updated.find((agent) => agent.selected) ?? null,
      agents: updated,
    } satisfies SlackAgentSwitchResult);
  });

  return { home, switchAgent };
}

export interface SlackChannelHomeDependencies {
  guard: ChannelServiceGuard;
  home: Pick<SlackHomeStorage, 'listRecentUserThreads'>;
  resolvePrincipal: (
    channel: AgentChannelRecord,
    actor: ChannelRunAdmission['actor'],
    options?: { slide?: boolean },
  ) => Promise<ChannelRunPrincipal | null>;
  getAgent: (agentId: string) => Promise<SlackHomeAgentDoc | null>;
  getNativeSessions: () => Promise<boolean>;
  publicBaseUrl?: string;
}

export function createSlackChannelHomeHandlers(deps: SlackChannelHomeDependencies): {
  home: RequestHandler;
} {
  const home = deps.guard(async (req, res, channel) => {
    res.set('Cache-Control', 'no-store');
    const parsed = channelHomeBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_home_request' });
      return;
    }
    const { actor } = parsed.data;
    if (!channelActorMatchesChannel(channel, actor)) {
      res.status(403).json({ error: 'channel_actor_mismatch' });
      return;
    }
    const [principal, nativeSessions] = await Promise.all([
      deps.resolvePrincipal(channel, actor, { slide: true }),
      deps.getNativeSessions(),
    ]);
    if (!principal) {
      res.json({
        linked: false,
        nativeSessions,
        agents: [],
        recentThreads: [],
      } satisfies SlackHomeSnapshot);
      return;
    }
    const tenantId = channel.tenantId || '_';
    const [doc, rawThreads] = await Promise.all([
      deps.getAgent(channel.agentId),
      deps.home.listRecentUserThreads({
        tenantId,
        userId: principal.userId,
        channelId: channel.channelId,
        limit: MAX_HOME_THREADS,
      }),
    ]);
    const description = cleanSingleLine(doc?.description, MAX_DESC_POINTS);
    const agent: SlackHomeAgent = {
      channelId: channel.channelId,
      agentId: channel.agentId,
      name: cleanSingleLine(doc?.name, MAX_LABEL_POINTS) || channel.agentId,
      ...(description ? { description } : {}),
      linked: true,
      selected: true,
      isDefault: true,
    };
    const agentsById = new Map<string, SlackHomeAgentDoc | null>([[channel.agentId, doc]]);
    const suggestedPrompts = formatSuggestedPrompts(doc?.conversation_starters);
    res.json({
      linked: true,
      nativeSessions,
      activeChannelId: channel.channelId,
      agents: [agent],
      recentThreads: projectThreads(
        rawThreads.filter((thread) => thread.agentId === channel.agentId),
        agentsById,
        deps.publicBaseUrl,
      ),
      ...(suggestedPrompts.length ? { suggestedPrompts } : {}),
    } satisfies SlackHomeSnapshot);
  });

  return { home };
}
