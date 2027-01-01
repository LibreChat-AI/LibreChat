import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import {
  Constants,
  ResourceType,
  PermissionBits,
  PermissionTypes,
  Permissions,
  skillItem,
  mcpToolItem,
  isGrantGroup,
  AgentCapabilities,
  MAX_RUN_GRANT_ITEMS,
  isUnclearGrantItem,
  createGrantItemReader,
  MAX_RUN_GRANT_ITEM_LENGTH,
} from 'librechat-data-provider';
import type { RunGrantToolSelection, ToolEffect } from 'librechat-data-provider';
import type { AgentGraphNode, AppConfig, IUser } from '@librechat/data-schemas';
import type { LCFunctionTool, ParsedServerConfig } from '~/mcp/types';
import type { CheckAccessParams } from '~/middleware/access';
import type { SkillAccessDeps } from '~/skills/access';
import type { RunGrantGroups } from './contract';
import type { PreflightDeps } from './preflight';
import { getMissingCustomUserVars, createDeadlineAbortSignal } from '~/mcp/utils';
import { createMCPRequestContext, cleanupMCPRequestContext } from '~/mcp/request';
import { guardUnattendedOAuth } from '~/mcp/oauth/unattended';
import { resolveAgentScopedSkillIds } from '~/agents/skills';
import { getSafeErrorMetadata } from '~/utils/errors';
import { mapWithConcurrency } from '~/utils/promise';
import { formatMCPServerTools } from '~/mcp/tools';
import { checkAccess } from '~/middleware/access';
import { detachOnAbort } from '~/utils/promises';
import { getPluginAuthMap } from '~/agents/auth';
import { loadAgentServerKey } from '~/mcp/auth';
import { grantItemKey } from './policy';
import { splitByKey } from './units';

/** How long a server may take to say which tools it has, where the deployment sets nothing. */
export const LIST_TIMEOUT_MS = 3_000;
const LIST_CONCURRENCY = 4;
const SKILL_PAGE = 100;

/** Tools by the keys an agent selects them by, each with what its server says it does. */
type ListedTools = Readonly<Record<string, Pick<LCFunctionTool, 'effect'>>>;

/**
 * The tools a server has now, by the keys an agent selects them by, or `null` when it does not
 * say: it cannot be reached, needs a sign-in, or lacks a value its owner has to fill in.
 */
export type ListServerTools = (
  user: IUser,
  serverName: string,
  serverConfig: ParsedServerConfig,
  signal?: AbortSignal,
) => Promise<ListedTools | null>;

/**
 * The skills each agent uses in a run of this user, by the agent's id, and the name of each
 * skill by its own. An agent that uses more than a grant can list has `null`, and none of its
 * skills is named: `name` reads the names of some of them, as far as this user may see them.
 */
export type ListSkills = (
  user: IUser,
  agents: readonly AgentGraphNode[],
) => Promise<{
  byAgent: Map<string, string[] | null>;
  names: Map<string, string>;
  name?: (ids: readonly string[]) => Promise<Map<string, string>>;
}>;

export interface GroupDeps {
  /** Absent, no server is asked: each one selected as a whole counts as unread. */
  listTools?: ListServerTools;
  /** The tools already known of a server an agent selects single tools on. It asks no server. */
  knownTools?: (userId: string, serverName: string) => Promise<ListedTools | null>;
  listSkills: ListSkills;
}

/**
 * Reads the tools of a server from the catalog the owner's chats use and, where that has none,
 * from the server itself over a connection of its own. It never starts a sign-in, and never
 * lends the server the sign-in the owner stored for runs: nothing is allowed yet.
 */
export function createServerToolLister(
  deps: Pick<PreflightDeps, 'connect' | 'findPluginAuthsByKeys' | 'readServerKey'> & {
    getCachedTools: (
      userId: string,
      serverName: string,
      serverConfig: ParsedServerConfig,
    ) => Promise<ListedTools | null>;
  },
): ListServerTools {
  const connect: ListServerTools = async (user, serverName, serverConfig, signal) => {
    const key = `${Constants.mcp_prefix}${serverName}`;
    const readOwn = async (): Promise<Record<string, string> | undefined> => {
      const auth = await getPluginAuthMap({
        userId: user.id,
        pluginKeys: [key],
        throwError: true,
        findPluginAuthsByKeys: deps.findPluginAuthsByKeys,
      });
      return auth[key];
    };
    const { readServerKey } = deps;
    const customUserVars = serverConfig.agentKey
      ? await loadAgentServerKey({ serverName, server: serverConfig, readServerKey, readOwn })
      : await readOwn();
    if (getMissingCustomUserVars(serverConfig, customUserVars).length > 0) return null;
    const context = createMCPRequestContext();
    // Nobody is asked to sign in, nor is a sign-in made ready for them.
    const guard = guardUnattendedOAuth(signal);
    try {
      const connection = await deps.connect({
        user,
        serverName,
        serverConfig,
        customUserVars,
        requestBody: {
          messageId: randomUUID(),
          conversationId: randomUUID(),
          parentMessageId: String(Constants.NO_PARENT),
        },
        requestScopedConnections: context,
        ephemeralConnection: true,
        returnOnOAuth: true,
        oauthStart: guard.oauthStart,
        signal: guard.signal,
      });
      const snapshot = await connection.fetchToolsSnapshot(undefined, guard.signal);
      if (!snapshot.complete || snapshot.authenticationError) return null;
      return formatMCPServerTools(serverName, snapshot.tools, serverConfig.toolFilter);
    } finally {
      await cleanupMCPRequestContext(context);
    }
  };
  return async (user, serverName, serverConfig, signal) => {
    const cached = await deps.getCachedTools(user.id, serverName, serverConfig);
    if (cached && Object.keys(cached).length > 0) return cached;
    return connect(user, serverName, serverConfig, signal);
  };
}

/** Reads the skills a run of this user could use, as preparing one does. */
export function createSkillLister<Id extends { toString(): string }>(deps: {
  getRoleByName: CheckAccessParams['getRoleByName'];
  findAccessibleResources: SkillAccessDeps<Id>['findAccessibleResources'];
  findPluginSkillIds: SkillAccessDeps<Id>['findPluginSkillIds'];
  withDeploymentSkillIds: SkillAccessDeps<Id>['withDeploymentSkillIds'];
  listSkillsByAccess: (params: {
    accessibleIds: Id[];
    limit: number;
    cursor?: string | null;
  }) => Promise<{
    skills: ReadonlyArray<{
      _id: Id;
      name: string;
      authorName: string;
      alwaysApply?: boolean;
      disableModelInvocation?: boolean;
      marketplace?: { disabled?: boolean };
    }>;
    after: string | null;
  }>;
}): ListSkills {
  return async (user, agents) => {
    const [allowed, stored, plugged] = await Promise.all([
      checkAccess({
        user,
        getRoleByName: deps.getRoleByName,
        permissionType: PermissionTypes.SKILLS,
        permissions: [Permissions.USE],
      }),
      deps
        .findAccessibleResources({
          userId: user.id,
          role: user.role,
          idOnTheSource: user.idOnTheSource,
          resourceType: ResourceType.SKILL,
          requiredPermissions: PermissionBits.VIEW,
        })
        .then((ids) => deps.withDeploymentSkillIds(ids)),
      deps.findPluginSkillIds({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      }),
    ]);
    const viewable = [...stored, ...plugged];
    const byAgent = new Map<string, string[] | null>();
    if (!allowed) return { byAgent, names: new Map() };
    const found = new Map<string, { name: string; authorName: string }>();
    const idle = new Set<string>();
    const read = async (accessibleIds: Id[]): Promise<void> => {
      let cursor: string | null = null;
      while (accessibleIds.length > 0) {
        const page: Awaited<ReturnType<typeof deps.listSkillsByAccess>> =
          await deps.listSkillsByAccess({ accessibleIds, limit: SKILL_PAGE, cursor });
        for (const { _id, name, authorName, ...skill } of page.skills) {
          found.set(String(_id), { name, authorName });
          // No run uses one that was taken down, or that only a person can start.
          if (
            skill.marketplace?.disabled === true ||
            (skill.disableModelInvocation === true && skill.alwaysApply !== true)
          )
            idle.add(String(_id));
        }
        cursor = page.after;
        if (cursor == null) break;
      }
    };
    /** Two people may each share a skill of one name. The owner has to see which one is which. */
    const named = (): Map<string, string> => {
      const uses = new Map<string, number>();
      for (const { name } of found.values()) uses.set(name, (uses.get(name) ?? 0) + 1);
      return new Map(
        [...found].map(([id, { name, authorName }]) => [
          id,
          uses.get(name)! > 1 && authorName ? `${name} (${authorName})` : name,
        ]),
      );
    };
    // Each agent's own selection first: however many skills the owner has, only these are read.
    const wanted = new Map<string, Id>();
    for (const agent of agents) {
      const ids = resolveAgentScopedSkillIds({
        agent,
        accessibleSkillIds: viewable,
        skillsCapabilityEnabled: true,
        ephemeralSkillsToggle: false,
      });
      const fits = ids.length <= MAX_RUN_GRANT_ITEMS;
      byAgent.set(agent.id, fits ? ids.map(String) : null);
      if (fits) for (const id of ids) wanted.set(String(id), id);
    }
    await read([...wanted.values()]);
    // One that is no longer there may still be named by the agent or by who may view it.
    for (const [agentId, ids] of byAgent)
      if (ids)
        byAgent.set(
          agentId,
          ids.filter((id) => found.has(id) && !idle.has(id)),
        );
    return {
      byAgent,
      names: named(),
      name: async (ids) => {
        const missing = new Set(ids.filter((id) => !found.has(id)));
        await read(viewable.filter((id) => missing.has(String(id))));
        return named();
      },
    };
  };
}

/**
 * Puts the single tools and skills of this moment in the place of every group the agents
 * select, so that a grant names each one and nothing a group gains later is in it. A group
 * that cannot be read, or has more than a grant can list, is left out and reported as unread:
 * what a stored grant already holds of it is for the service to keep. A tool whose key can be
 * read in two ways is named with its server held apart. Where that key is another server's too,
 * or no server is known for it, it is left out and reported as unclear.
 */
export async function expandGroups(
  input: {
    user: IUser;
    signal?: AbortSignal;
    selections: readonly RunGrantToolSelection[];
    /** The agents the selections are of, for which skills each one uses. */
    agents: ReadonlyMap<string, AgentGraphNode>;
    /** Every MCP server the owner can reach, by name. */
    serverNames: readonly string[];
    /** How long each server may take to answer, in milliseconds. */
    timeoutMs?: number;
    /** Whether agents may use keys of their own is read from here. */
    config?: Pick<AppConfig, 'endpoints'> | null;
    /** What the operator wrote for one server, inspected. Empty where the registry has it. */
    inspect: (name: string) => Promise<Record<string, ParsedServerConfig>>;
    /** The owner's servers as a run would use them, given the ones inspected. */
    loadServers: (
      inspected: Record<string, ParsedServerConfig>,
    ) => Promise<Record<string, ParsedServerConfig>>;
  },
  deps: GroupDeps,
): Promise<{ selections: RunGrantToolSelection[]; groups: RunGrantGroups }> {
  const { user, agents, selections, serverNames, timeoutMs = LIST_TIMEOUT_MS } = input;
  const read = createGrantItemReader(serverNames);
  const isGroup = (item: string): boolean => isGrantGroup(read(item));
  const includes: RunGrantGroups['includes'] = (group, item) => {
    if (isUnclearGrantItem(item)) return false;
    // A single tool stands for itself only, never for the others of its server.
    const [whole, single] = [read(group), read(item)];
    if (whole.kind === 'skills') return single.kind === 'skill';
    return whole.kind === 'server' && single.kind === 'mcp' && single.server === whole.server;
  };
  const reached = new Set(serverNames);
  /** A clear key as the item itself, or none where it is longer than a grant can store. */
  const holdKey = (key: string): string | undefined =>
    key.length > MAX_RUN_GRANT_ITEM_LENGTH ? undefined : key;
  /**
   * The item for a tool of `server`, or none where its key is too long, or means another
   * server's or nobody's.
   */
  const nameTool = (key: string, server?: string): string | undefined => {
    const item = read(key);
    if (item.kind !== 'mcp' || (server != null && item.server !== server)) return undefined;
    if (!isUnclearGrantItem(key)) return holdKey(key);
    return reached.has(item.server) ? mcpToolItem(item.server, item.tool) : undefined;
  };
  const servers = new Map<string, string>();
  for (const key of new Set(selections.flatMap(({ tools }) => tools))) {
    const item = read(key);
    if (item.kind === 'server') servers.set(key, item.server);
  }
  /** Each answer has its own time. One that fails must not fail the offer. */
  const answer = async <T>(
    ask: (signal?: AbortSignal) => Promise<T>,
    failure: string,
  ): Promise<T | null> => {
    const signal = createDeadlineAbortSignal(Date.now() + timeoutMs, input.signal);
    try {
      return await detachOnAbort(ask(signal), signal);
    } catch (error) {
      logger.warn(`[RunGrant] ${failure}`, { error: getSafeErrorMetadata(error) });
      return null;
    }
  };
  const effects: Record<string, ToolEffect> = {};
  const note = (tools: ListedTools, server: string): void => {
    for (const [key, { effect }] of Object.entries(tools)) {
      const item = effect && nameTool(key, server);
      if (item) effects[item] = effect;
    }
  };
  const readKnown = async (): Promise<void> => {
    const { knownTools } = deps;
    if (!knownTools) return;
    const whole = new Set(servers.values());
    const single = new Set(
      selections.flatMap(({ tools }) =>
        tools.flatMap((key) => {
          const item = read(key);
          return item.kind === 'mcp' && reached.has(item.server) && !whole.has(item.server)
            ? [item.server]
            : [];
        }),
      ),
    );
    await mapWithConcurrency([...single], LIST_CONCURRENCY, async (name) => {
      const tools = await answer(() => knownTools(user.id, name), 'Known tools were not read');
      if (tools) note(tools, name);
    });
  };
  /** What each server listed, by its name and then by the agent it was asked for. */
  const listed = new Map<string, Map<string, { items: string[]; unclear: string[] }>>();
  const readServers = async (): Promise<void> => {
    const { listTools } = deps;
    const names = [...new Set(servers.values())];
    if (!listTools || names.length === 0) return;
    const inspected: Record<string, ParsedServerConfig> = {};
    const ready: string[] = [];
    await mapWithConcurrency(names, LIST_CONCURRENCY, async (name) => {
      const found = await answer(() => input.inspect(name), 'An MCP server was not inspected');
      if (!found) return;
      Object.assign(inspected, found);
      ready.push(name);
    });
    if (ready.length === 0) return;
    const configs = await answer(
      () => input.loadServers(inspected),
      'The configuration of the MCP servers could not be read',
    );
    await mapWithConcurrency(ready, LIST_CONCURRENCY, async (name) => {
      const config = configs?.[name];
      if (!config) return;
      /** An agent with a key of its own may be given other tools than the person. */
      const owners = new Set(
        selections.flatMap(({ agentId, tools }) =>
          tools.some((key) => servers.get(key) === name) ? [agentId] : [],
        ),
      );
      const units = splitByKey(
        { server: name, serverConfig: config, required: [], owners, tools: new Map() },
        agents,
        input.config,
      );
      const byAgent = new Map<string, { items: string[]; unclear: string[] }>();
      listed.set(name, byAgent);
      await Promise.all(
        units.map(async (unit) => {
          const tools = await answer(
            (signal) => listTools(user, name, unit.serverConfig ?? config, signal),
            'An MCP server did not list its tools',
          );
          if (!tools) return;
          note(tools, name);
          // A tool may be named like the marker of the whole server, which would allow every tool.
          const own = Object.keys(tools).filter((key) => {
            const item = read(key);
            return item.kind === 'mcp' && item.tool !== Constants.mcp_server;
          });
          const list = {
            items: own.flatMap((key) => nameTool(key, name) ?? []),
            unclear: own.filter((key) => nameTool(key, name) == null),
          };
          for (const owner of unit.owners) byAgent.set(owner, list);
        }),
      );
    });
  };
  const skilled = selections
    .filter(({ tools }) => tools.includes(AgentCapabilities.skills))
    .flatMap(({ agentId }) => agents.get(agentId) ?? []);
  const [skills] = await Promise.all([
    skilled.length > 0 ? deps.listSkills(user, skilled) : undefined,
    readServers(),
    readKnown(),
  ]);
  input.signal?.throwIfAborted();
  const unread: RunGrantToolSelection[] = [];
  const unclear = new Set<string>();
  const expanded = selections.map(({ agentId, tools }): RunGrantToolSelection => {
    const direct = tools.filter((tool) => !isGroup(tool));
    const singles = new Set<string>();
    /** Keys no one server can be told for: a tool another server lists by one of them is out too. */
    const left = new Set<string>();
    for (const tool of direct) {
      // Only this function writes the forms a grant stores. An agent's own entry may read as one.
      if (grantItemKey(tool) !== tool || read(tool).kind === 'skill') {
        unclear.add(tool);
        continue;
      }
      const item = isUnclearGrantItem(tool) ? nameTool(tool) : holdKey(tool);
      if (item) singles.add(item);
      else left.add(tool);
    }
    const missing: string[] = [];
    for (const group of tools.filter(isGroup)) {
      let items: string[] | null;
      if (group === AgentCapabilities.skills) {
        const ids = skills?.byAgent.get(agentId);
        items = ids === null ? null : (ids ?? []).map(skillItem);
      } else {
        const answered = listed.get(servers.get(group)!)?.get(agentId);
        items = answered?.items ?? null;
        for (const key of answered?.unclear ?? []) left.add(key);
      }
      if (items == null || new Set([...singles, ...items]).size > MAX_RUN_GRANT_ITEMS) {
        missing.push(group);
        continue;
      }
      for (const item of items) singles.add(item);
    }
    for (const item of singles) if (left.has(grantItemKey(item))) singles.delete(item);
    for (const key of left) unclear.add(key);
    if (missing.length > 0) unread.push({ agentId, tools: missing });
    return { agentId, tools: [...singles].sort() };
  });
  /** The names of the skills among some items, by item. */
  const label = (items: Iterable<string>, names?: Map<string, string>): Record<string, string> =>
    Object.fromEntries(
      [...new Set(items)].flatMap((key) => {
        const item = read(key);
        const name = item.kind === 'skill' ? names?.get(item.id) : undefined;
        return name ? [[key, name]] : [];
      }),
    );
  const shown = expanded.flatMap(({ tools }) => tools);
  const name = skills?.name;
  return {
    selections: expanded.filter(({ tools }) => tools.length > 0),
    groups: {
      unread,
      includes,
      unclear: [...unclear].sort(),
      labels: label(shown, skills?.names),
      effects,
      serversOf: (items) => [
        ...new Set(
          items.flatMap((key) => {
            const item = read(key);
            return item.kind === 'mcp' || item.kind === 'server' ? [item.server] : [];
          }),
        ),
      ],
      ...(name && {
        name: async (items: readonly string[]) =>
          label(
            [...shown, ...items],
            await name(
              items.flatMap((key) => {
                const item = read(key);
                return item.kind === 'skill' ? [item.id] : [];
              }),
            ),
          ),
      }),
    },
  };
}
