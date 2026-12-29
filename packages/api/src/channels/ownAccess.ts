import {
  Tools,
  Constants,
  AuthTypeEnum,
  ResourceType,
  isActionTool,
  PermissionBits,
  PermissionTypes,
  splitMCPToolKey,
  AgentCapabilities,
  normalizeServerName,
  buildServerNameAliases,
  defaultAgentCapabilities,
} from 'librechat-data-provider';
import type {
  IUser,
  IAction,
  AppConfig,
  AgentGraphNode,
  ChannelRunRecord,
} from '@librechat/data-schemas';
import type { RequirementDeps } from '~/agents/authority/requirements';
import type { OwnAccessContextDeps } from '~/agents/keyRuns';
import type { CheckAccessParams } from '~/middleware/access';
import type { ParsedServerConfig } from '~/mcp/types';
import { RequirementLimitError, resolveRequirements } from '~/agents/authority/requirements';
import { checkToolRolePermission, toolRolePermissions } from '~/tools/rolePermissions';
import { hasSelectedSkills, resolveAgentScopedSkillIds } from '~/agents/skills';
import { normalizeStatefulCodeEnvironment } from '~/agents/execution';
import { isArtifactToolsConfigured } from '~/exhibit/tools/register';
import { isMissingValueError, loadWebSearchAuth } from '~/web/web';
import { getToolAccess, isExternalTool } from '~/tools/access';
import { isUserSourced, usesOwnAccess } from '~/mcp/utils';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { withOwnAccessCheck } from '~/agents/ownAccess';
import { findSharedServers } from '~/agents/keyRuns';

export interface OwnAccessDependencies
  extends RequirementDeps,
    Pick<OwnAccessContextDeps, 'findAccessibleResources'> {
  getUser: (id: string) => Promise<IUser | null>;
  /** The configuration of the asking person, their own computers included. */
  getConfig: (run: ChannelRunRecord) => Promise<AppConfig>;
  /** Every MCP server the person can reach, by name. */
  getServers: (user: IUser) => Promise<Record<string, ParsedServerConfig>>;
  getActions: (query: { agent_id: { $in: string[] } }) => Promise<IAction[]>;
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** The values a tool of the catalog needs, alternatives joined by `||`. */
  getToolFields: (tool: string) => string[];
  /** Loads the keys of a tool as a run does, the operator's before the person's. */
  loadAuthValues: Parameters<typeof loadWebSearchAuth>[0]['loadAuthValues'];
}

/** Whether loading the keys of these tools takes one that the person saved. Nothing is kept. */
async function takesSavedKeys(
  tools: string[],
  userId: string,
  webSearch: AppConfig['webSearch'],
  { getToolFields, loadAuthValues }: OwnAccessDependencies,
): Promise<boolean> {
  let taken = false;
  const load = async (tool: string): Promise<void> => {
    if (tool === Tools.web_search) {
      const { gaps } = await loadWebSearchAuth({
        userId,
        loadAuthValues,
        webSearchConfig: webSearch,
      });
      if (!taken && gaps.some(({ reason }) => reason === 'unavailable'))
        throw new Error('Saved web search keys unavailable');
      return;
    }
    for (const field of getToolFields(toolkitParent[tool] ?? tool)) {
      try {
        await loadAuthValues({ userId, authFields: [field] });
      } catch (error) {
        if (!taken && !isMissingValueError(error)) throw error;
      }
    }
  };
  const allow = async () => (taken = true);
  await new Promise<unknown>((resolve, reject) =>
    withOwnAccessCheck({ allow }, () => Promise.all(tools.map(load)).then(resolve, reject)),
  );
  return taken;
}

/**
 * Whether code of the agent runs where it can reach more than this conversation: on a computer the
 * person connected, or in a workspace that keeps what their other chats left in it.
 */
export function usesOwnCode(
  agent: Pick<
    AgentGraphNode,
    | 'stateful_code_sessions'
    | 'stateful_code_environment'
    | 'code_environment_id'
    | 'code_environment_ids'
  >,
  sessions: {
    environments?: ReadonlyArray<{ id: string; owner?: string; default?: boolean }>;
  } = {},
): boolean {
  if (agent.stateful_code_sessions !== true) return false;
  if (normalizeStatefulCodeEnvironment(agent.stateful_code_environment) !== 'conversation')
    return true;
  const chosen = [agent.code_environment_id, ...(agent.code_environment_ids ?? [])].filter(Boolean);
  return Boolean(
    sessions.environments?.some(
      ({ id, owner, default: isDefault }) =>
        owner === 'principal' && (chosen.length ? chosen.includes(id) : isDefault === true),
    ),
  );
}

/** Whether an MCP server acts with the person's own access, or is stored for them alone. */
async function isOwn(
  server: ParsedServerConfig,
  findShared: () => Promise<ReadonlySet<string>>,
): Promise<boolean> {
  if (usesOwnAccess(server)) return true;
  if (!isUserSourced(server) || server.consumeOnly) return false;
  return !server.dbId || !(await findShared()).has(server.dbId);
}

/**
 * Whether the author of one of these agents selected a skill that only the person has. A selected
 * skill stays in an answer that others read, so such a run is private from the start.
 */
async function selectsOwnSkill(
  agents: AgentGraphNode[],
  { id: userId, role }: IUser,
  { findAccessibleResources }: OwnAccessDependencies,
): Promise<boolean> {
  const find = (shared?: true) =>
    findAccessibleResources({
      userId,
      role,
      resourceType: ResourceType.SKILL,
      requiredPermissions: PermissionBits.VIEW,
      ...(shared && { shared }),
    });
  const [viewable, shared] = await Promise.all([find(), find(true)]);
  const others = new Set(shared.map(String));
  return agents.some((agent) =>
    resolveAgentScopedSkillIds({
      agent,
      accessibleSkillIds: viewable,
      skillsCapabilityEnabled: true,
      ephemeralSkillsToggle: false,
    }).some((id) => !others.has(String(id))),
  );
}

/**
 * Whether a run would use what belongs to its person: a tool they sign in to, a key they saved, a
 * computer they connected, or a tool that reads what only they can see, through the agent or any
 * agent it can hand over to or start. A model key of their own doesn't count. True as well when it
 * cannot be told; a failed lookup throws.
 */
export function createOwnAccessCheck(
  deps: OwnAccessDependencies,
): (run: ChannelRunRecord) => Promise<boolean> {
  return async (run) => {
    const { userId } = run.principal;
    const person = await deps.getUser(userId);
    if (!person) throw new Error('Channel run principal unavailable');
    const user = { ...person, id: userId } as IUser;
    const config = await deps.getConfig(run);
    let needs: Awaited<ReturnType<typeof resolveRequirements>>;
    try {
      needs = await resolveRequirements(run.agentId, user, deps, async () => config);
    } catch (error) {
      if (error instanceof RequirementLimitError) return true;
      throw error;
    }
    const { agents, candidates, serverHints } = needs;
    const settings = config.endpoints?.agents;
    const capabilities = new Set<string>(settings?.capabilities ?? defaultAgentCapabilities);
    if (
      capabilities.has(AgentCapabilities.stateful_code_sessions) &&
      [...agents.values()].some(
        (agent) =>
          agent.tools?.includes(Tools.execute_code) &&
          usesOwnCode(agent, settings?.statefulCodeSessions),
      )
    )
      return true;

    const picking = [...agents.values()].filter(hasSelectedSkills);
    if (
      picking.length > 0 &&
      capabilities.has(AgentCapabilities.skills) &&
      (await checkToolRolePermission({
        user,
        permissionType: PermissionTypes.SKILLS,
        getRoleByName: deps.getRoleByName,
        throwOnError: true,
      })) &&
      (await selectsOwnSkill(picking, user, deps))
    )
      return true;

    const names = [...new Set(candidates.map(({ name }) => name))];
    /** Switched off for everyone, or for the role of the person: the run goes without it. */
    const isOffered = async (name: string): Promise<boolean> => {
      if (!capabilities.has(name in AgentCapabilities ? name : AgentCapabilities.tools))
        return false;
      if (name === AgentCapabilities.artifact_tools && !isArtifactToolsConfigured(config))
        return false;
      const permissionType = toolRolePermissions[name];
      const { getRoleByName } = deps;
      return (
        !permissionType ||
        checkToolRolePermission({ user, permissionType, getRoleByName, throwOnError: true })
      );
    };
    const keyed: string[] = [];
    for (const name of names.filter((name) => !isExternalTool({ name }))) {
      const access = getToolAccess(name);
      if ((access !== 'own' && access !== 'keys') || !(await isOffered(name))) continue;
      if (access === 'own') return true;
      keyed.push(name);
    }

    const actors = new Set(
      candidates.filter(({ name }) => isActionTool(name)).map(({ agentId }) => agentId),
    );
    const mcp = names.filter(
      (name) => !isActionTool(name) && name.includes(Constants.mcp_delimiter),
    );
    const none: Record<string, ParsedServerConfig> = {};
    const [actions, servers, saved] = await Promise.all([
      actors.size ? deps.getActions({ agent_id: { $in: [...actors] } }) : [],
      mcp.length ? deps.getServers(user) : none,
      keyed.length ? takesSavedKeys(keyed, userId, config.webSearch, deps) : false,
    ]);
    if (saved) return true;
    if (actions.some(({ metadata }) => metadata?.auth?.type === AuthTypeEnum.OAuth)) return true;
    const known = Object.keys(servers);
    const aliases = buildServerNameAliases(known);
    let shared: Promise<ReadonlySet<string>> | undefined;
    const findShared = () => (shared ??= findSharedServers(user, deps));
    for (const tool of mcp) {
      const [, name] = splitMCPToolKey(tool, [...known, ...aliases.keys(), ...serverHints]);
      const server =
        name && (servers[name] ?? servers[aliases.get(normalizeServerName(name)) ?? '']);
      if (!server || (await isOwn(server, findShared))) return true;
    }
    return false;
  };
}
