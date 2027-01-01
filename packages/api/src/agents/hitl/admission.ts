import { logger } from '@librechat/data-schemas';
import {
  Constants,
  isActionTool,
  normalizeServerName,
  stripServerNamePrefix,
  splitMCPToolKey,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { AgentToolOptions } from 'librechat-data-provider';
import type { PluginHookSource } from '~/agents/hooks/source';
import type { AdminToolFilterConfig } from '~/tools/filter';
import type { MCPToolAlias } from '~/tools/classification';
import type { SkillPrimeWithTools } from '~/agents/skills';
import type { ResolvedToolApprovalHook } from './hooks';
import {
  isHITLEnabled,
  isToolApprovalPauseCapable,
  isToolDeniedByApprovalPolicy,
  isToolBlockedByApprovalPolicy,
  healToolApprovalPolicy,
} from './policy';
import {
  assertToolOptionsWithinLimits,
  retainToolOptionsLimits,
  ToolOptionsLimitError,
} from '../options';
import { selectSkillPrimesForTurn, unionPrimeAllowedTools } from '~/agents/skills';
import { isMCPAllPlaceholder, normalizeAgentToolKeys } from '~/mcp/utils';
import { ASK_USER_QUESTION_TOOL_NAME } from './askUserQuestionTool';
import { aliasMCPToolOptions } from '~/tools/classification';
import { resolvedToolApprovalHooksCanMatch } from './hooks';
import { buildEffectiveToolApprovalPolicy } from './allow';
import { isAdminToolAllowed } from '~/tools/filter';
import { getMCPSignInRunner } from '~/mcp/signin';

interface ApprovalToolReference {
  readonly name?: string;
}

interface ApprovalToolRegistry {
  keys(): Iterable<string>;
  has(name: string): boolean;
}

interface ApprovalSubagentGraph {
  readonly memberConfigs?: readonly (ToolApprovalAdmissionAgent | null | undefined)[];
}

export interface ToolApprovalAdmissionAgent {
  readonly id?: string;
  readonly tool_options?: AgentToolOptions;
  readonly tools?: readonly (string | ApprovalToolReference)[];
  readonly toolRegistry?: ApprovalToolRegistry;
  readonly toolDefinitions?: readonly ApprovalToolReference[];
  readonly mcpToolAliases?: readonly MCPToolAlias[];
  readonly subagentAgentConfigs?: readonly (ToolApprovalAdmissionAgent | null | undefined)[];
  readonly lazySubagentConfigs?: readonly (ToolApprovalAdmissionAgent | null | undefined)[];
  readonly subagentGraphMemberMetadata?: readonly (ToolApprovalAdmissionAgent | null | undefined)[];
  readonly subagentGraphConfigs?: readonly ApprovalSubagentGraph[];
}

type AdmissionSurface = Pick<
  ToolApprovalAdmissionAgent,
  'tool_options' | 'tools' | 'toolRegistry' | 'toolDefinitions' | 'mcpToolAliases'
> & { readonly rawMcpServerNames?: readonly string[] };
const admissionSurfaces = new WeakMap<object, AdmissionSurface>();

// Charge full-name work before allocating aliases, across every lazy surface in one admission.
const MAX_ADMISSION_NAME_WORK = 1024 * 1024;
type AdmissionWork = (name: string, copies?: number) => void;

function createAdmissionWork(): AdmissionWork {
  let remaining = MAX_ADMISSION_NAME_WORK;
  return (name, copies = 1) => {
    const work = Math.max(1, name.length) * copies;
    if (work > remaining) {
      throw new ToolOptionsLimitError('Tool approval admission exceeds the safety work limit');
    }
    remaining -= work;
  };
}

function readAdmissionSurface(
  agent: ToolApprovalAdmissionAgent,
): ToolApprovalAdmissionAgent & AdmissionSurface {
  const captured = admissionSurfaces.get(agent);
  return captured ? { ...captured, ...agent } : agent;
}

interface AdmissionProjectionContext {
  readonly skillPrimes?: readonly SkillPrimeWithTools[];
  readonly rawMcpServerNames?: readonly string[];
  readonly toolsAvailable?: boolean;
  readonly adminToolFilter?: AdminToolFilterConfig | null;
}

/** Retain only admission data across server-only lazy projections. */
export function copyToolApprovalAdmissionMetadata<T extends object>(
  target: T,
  source: ToolApprovalAdmissionAgent,
  context: AdmissionProjectionContext = {},
): T {
  const surface = readAdmissionSurface(source);
  assertToolOptionsWithinLimits(surface.tool_options);
  const selectedTools: string[] | undefined = surface.tools == null ? undefined : [];
  for (const tool of surface.tools ?? []) {
    const name = typeof tool === 'string' ? tool : tool.name;
    if (name) selectedTools!.push(name);
  }
  const { alwaysApplySkillPrimes } = selectSkillPrimesForTurn({
    manualSkillPrimes: [],
    alwaysApplySkillPrimes: context.skillPrimes ?? [],
  });
  const { extraToolNames } = unionPrimeAllowedTools({
    primes: alwaysApplySkillPrimes,
    agentToolNames: selectedTools ?? [],
  });
  const effectiveTools =
    selectedTools == null && extraToolNames.length === 0
      ? undefined
      : [...(selectedTools ?? []), ...extraToolNames].filter((name) =>
          isAdminToolAllowed(name, context.adminToolFilter),
        );
  const normalized = normalizeAgentToolKeys({
    tools:
      context.toolsAvailable === false
        ? effectiveTools?.filter(
            (name) => isActionTool(name) || !name.includes(Constants.mcp_delimiter),
          )
        : effectiveTools,
    toolOptions: surface.tool_options,
    rawServerNames: context.rawMcpServerNames ?? surface.rawMcpServerNames ?? [],
  });
  const projectedOptions =
    normalized.toolOptions &&
    Object.fromEntries(
      Object.entries(normalized.toolOptions)
        .filter(
          ([name]) =>
            context.toolsAvailable !== false ||
            isActionTool(name) ||
            !name.includes(Constants.mcp_delimiter),
        )
        .map(([name, option]) => [name, { approval_mode: option.approval_mode }]),
    );
  if (projectedOptions) retainToolOptionsLimits(projectedOptions, normalized.toolOptions);
  admissionSurfaces.set(target, {
    tool_options: projectedOptions,
    tools: normalized.tools,
    rawMcpServerNames: context.rawMcpServerNames?.slice() ?? surface.rawMcpServerNames,
    toolRegistry: surface.toolRegistry,
    toolDefinitions: surface.toolDefinitions?.map(({ name }) => ({ name })),
    mcpToolAliases: surface.mcpToolAliases?.map((alias) => ({ ...alias })),
  });
  return target;
}

export interface ToolApprovalAdmissionInput {
  readonly policy: TToolApprovalPolicy | undefined;
  readonly agents: readonly (ToolApprovalAdmissionAgent | null | undefined)[];
  readonly hostGeneratedToolNames?: readonly string[];
  readonly resolvedProgrammaticHooks?: readonly ResolvedToolApprovalHook[];
  readonly pluginHookSource?: PluginHookSource;
  readonly askUserQuestionAdminDisabled?: boolean;
  /** A tool of the run may ask the person something (`mayToolsAsk`). */
  readonly toolsAsk?: boolean;
  /** Tools the conversation remembers; folded in exactly as `createRun` folds them. */
  readonly toolApprovalAllows?: readonly string[];
}

/** Exact trusted matchers provide case-preserving candidates; other regexes remain unresolved. */
function literalHookNames(matcher?: string): string[] | undefined {
  if (!matcher?.startsWith('^') || !matcher.endsWith('$')) return undefined;
  let pattern = matcher.slice(1, -1);
  if (pattern.startsWith('(?:') && pattern.endsWith(')')) pattern = pattern.slice(3, -1);
  else if (pattern.includes('|')) return undefined;
  const names = pattern.split('|');
  if (names.some((name) => !/^[A-Za-z0-9 _-]+$/.test(name.replace(/\\[.-]/g, '_'))))
    return undefined;
  return names.map((name) => name.replace(/\\([.-])/g, '$1'));
}

/** Possible catalog spellings are admission hints, never authorization aliases. */
function unresolvedHookSpellings(
  name: string,
  rawServerNames: readonly string[],
  consume: AdmissionWork,
): string[] {
  consume(name, 1 + rawServerNames.length);
  if (isActionTool(name) || isMCPAllPlaceholder(name)) return [name];
  const aliases = buildServerNameAliases(rawServerNames);
  const known = [...rawServerNames, ...aliases.keys()];
  const spellings = new Set([name]);
  const add = (tool: string, server: string): void => {
    consume(name);
    const raw = rawServerNames.includes(server) ? server : (aliases.get(server) ?? server);
    const normalized = normalizeServerName(raw);
    const suffixes =
      aliases.get(normalized) == null || aliases.get(normalized) === raw
        ? new Set([server, raw, normalized])
        : new Set([server]);
    const stripped = stripServerNamePrefix(tool, normalized);
    const tools = new Set([tool, stripped]);
    for (const prefix of new Set([normalized, normalized.toLowerCase()])) {
      const legacy = `${prefix}_${stripped}`;
      if (stripServerNamePrefix(legacy, normalized) === stripped) tools.add(legacy);
    }
    for (const suffix of suffixes) {
      for (const candidate of tools) {
        consume(name);
        spellings.add(`${candidate}${Constants.mcp_delimiter}${suffix}`);
      }
    }
  };
  const [tool, server] = splitMCPToolKey(name, known);
  if (server != null && known.includes(server)) add(tool, server);
  else {
    let delimiter = name.indexOf(Constants.mcp_delimiter);
    while (delimiter >= 0) {
      const suffix = name.slice(delimiter + Constants.mcp_delimiter.length);
      if (suffix) add(name.slice(0, delimiter), suffix);
      delimiter = name.indexOf(Constants.mcp_delimiter, delimiter + Constants.mcp_delimiter.length);
    }
  }
  return [...spellings];
}

/** Unresolved spellings predict review only; they never establish tool identity. */
function createUnresolvedReviewMatcher(
  options: AgentToolOptions,
  policy: TToolApprovalPolicy | undefined,
  toolNames: ReadonlySet<string>,
  consume: AdmissionWork,
  rawServerNames: readonly string[] = [],
): (name?: string) => boolean {
  const wildcardServers: string[] = [];
  for (const name of toolNames) {
    if (isMCPAllPlaceholder(name)) {
      wildcardServers.push(name.slice(`${Constants.mcp_all}${Constants.mcp_delimiter}`.length));
    }
  }
  const declaredAliases = buildServerNameAliases(rawServerNames);
  const declaredNames = new Set(rawServerNames);
  // Do not let a normalized wildcard spelling invent a direct server over its raw owner.
  const serverNames = [
    ...rawServerNames,
    ...wildcardServers.filter(
      (server) => !declaredNames.has(server) && !declaredAliases.has(server),
    ),
  ];
  const directNames = new Set(serverNames);
  const serverAliases = buildServerNameAliases(serverNames);
  const knownNames = [...new Set([...serverNames, ...serverNames.map(normalizeServerName)])];
  const knownNameSet = new Set(knownNames);
  const resolveServer = (server: string) =>
    directNames.has(server) ? server : (serverAliases.get(server) ?? server);
  const key = (server: string, tool: string) => JSON.stringify([resolveServer(server), tool]);
  const visitParts = (name: string, visit: (tool: string, server: string) => boolean): boolean => {
    consume(name, 1 + knownNames.length);
    const [tool, server] = splitMCPToolKey(name, knownNames);
    if (server && knownNameSet.has(server)) return visit(tool, server);
    // Without catalog knowledge either half may contain the delimiter. Keep possible boundaries.
    let delimiter = name.indexOf(Constants.mcp_delimiter);
    while (delimiter >= 0) {
      consume(name);
      const suffix = name.slice(delimiter + Constants.mcp_delimiter.length);
      if (suffix && visit(name.slice(0, delimiter), suffix)) return true;
      delimiter = name.indexOf(Constants.mcp_delimiter, delimiter + Constants.mcp_delimiter.length);
    }
    return false;
  };
  const originalNames = new Map<string, string[]>();
  const strippedNames = new Map<string, string[]>();
  const index = (names: Map<string, string[]>, key: string, name: string) => {
    const entries = names.get(key) ?? [];
    entries.push(name);
    names.set(key, entries);
  };
  const canReview = (name: string, aliasName = name) =>
    !isToolBlockedByApprovalPolicy(healToolApprovalPolicy(policy, [{ name, aliasName }]), name);
  const reviewServers = new Set<string>();
  let unknownCanAsk = false;
  for (const [name, option] of Object.entries(options)) {
    consume(name);
    if (
      option.approval_mode == null ||
      option.approval_mode === 'allow' ||
      isToolDeniedByApprovalPolicy(policy, name)
    )
      continue;
    unknownCanAsk ||= canReview(name);
    visitParts(name, (tool, server) => {
      index(originalNames, key(server, tool), name);
      const stripped = stripServerNamePrefix(tool, normalizeServerName(server));
      const canonical = `${stripped}${Constants.mcp_delimiter}${server}`;
      if (canReview(name, canonical) || canReview(canonical, name)) {
        reviewServers.add(resolveServer(server));
        unknownCanAsk = true;
      }
      if (stripped !== tool) index(strippedNames, key(server, stripped), name);
      return false;
    });
  }
  return (name) => {
    if (name == null) return unknownCanAsk;
    if (isMCPAllPlaceholder(name)) {
      const server = name.slice(`${Constants.mcp_all}${Constants.mcp_delimiter}`.length);
      return reviewServers.has(resolveServer(server));
    }
    if (options[name] != null || isToolDeniedByApprovalPolicy(policy, name)) return false;
    return visitParts(name, (tool, server) => {
      if (strippedNames.get(key(server, tool))?.some((alias) => canReview(name, alias)))
        return true;
      const stripped = stripServerNamePrefix(tool, normalizeServerName(server));
      return (
        stripped !== tool &&
        originalNames.get(key(server, stripped))?.some((alias) => canReview(name, alias)) === true
      );
    });
  };
}

function agentHasTool(agent: ToolApprovalAdmissionAgent, toolName: string): boolean {
  return (
    agent.tools?.some((tool) => (typeof tool === 'string' ? tool : tool.name) === toolName) ===
      true ||
    agent.toolRegistry?.has(toolName) === true ||
    agent.toolDefinitions?.some((definition) => definition.name === toolName) === true
  );
}

function collectApprovalAgents(roots: readonly (ToolApprovalAdmissionAgent | null | undefined)[]): {
  agents: ToolApprovalAdmissionAgent[];
  lazyAgentIds: Set<string | undefined>;
  lazyAgents: Set<ToolApprovalAdmissionAgent>;
} {
  const agents: ToolApprovalAdmissionAgent[] = [];
  const visited = new Set<ToolApprovalAdmissionAgent>();
  const pending = [...roots];
  const lazyAgentIds = new Set<string | undefined>();
  const lazyAgents = new Set<ToolApprovalAdmissionAgent>();

  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (agent == null || visited.has(agent)) {
      continue;
    }
    visited.add(agent);
    agents.push(agent);
    pending.push(...(agent.subagentAgentConfigs ?? []));
    if ((agent.lazySubagentConfigs?.length ?? 0) > 0) {
      for (const lazyAgent of agent.lazySubagentConfigs ?? []) {
        lazyAgentIds.add(lazyAgent?.id);
        if (lazyAgent) lazyAgents.add(lazyAgent);
      }
      pending.push(...(agent.lazySubagentConfigs ?? []));
    }
    for (const member of agent.subagentGraphMemberMetadata ?? []) {
      lazyAgentIds.add(member?.id);
      if (member) lazyAgents.add(member);
      pending.push(member);
    }
    for (const graph of agent.subagentGraphConfigs ?? []) {
      pending.push(...(graph.memberConfigs ?? []));
    }
  }

  return { agents, lazyAgentIds, lazyAgents };
}

/** The names of the tools of these agents and of every subagent below them, loaded or not. */
export function* getReachableToolNames(
  roots: readonly (ToolApprovalAdmissionAgent | null | undefined)[],
): Iterable<string> {
  for (const agent of collectApprovalAgents(roots).agents) {
    const { tools, toolRegistry, toolDefinitions } = readAdmissionSurface(agent);
    for (const tool of tools ?? []) {
      const name = typeof tool === 'string' ? tool : tool.name;
      if (name) yield name;
    }
    yield* toolRegistry?.keys() ?? [];
    for (const { name } of toolDefinitions ?? []) if (name) yield name;
  }
}

/**
 * Whether an initialized run can pause through tool approval or a top-level
 * `ask_user_question`. Eager tools are matched exactly across every subagent
 * form; unresolved lazy surfaces are classified conservatively. The interrupt
 * boundary remains the final fail-closed durability check.
 */
export function canAgentGraphPause({
  policy,
  agents,
  hostGeneratedToolNames = [],
  resolvedProgrammaticHooks = [],
  pluginHookSource,
  askUserQuestionAdminDisabled = false,
  toolApprovalAllows,
  toolsAsk = false,
}: ToolApprovalAdmissionInput): boolean {
  if (toolsAsk) return true;
  const asksUserQuestion =
    !askUserQuestionAdminDisabled &&
    !isToolDeniedByApprovalPolicy(policy, ASK_USER_QUESTION_TOOL_NAME) &&
    agents.some((agent) => agent != null && agentHasTool(agent, ASK_USER_QUESTION_TOOL_NAME));
  if (!isHITLEnabled(policy)) {
    return asksUserQuestion;
  }

  const consume = createAdmissionWork();
  const approvalGraph = collectApprovalAgents(agents);
  const toolOwners = new Map<string, Set<string | undefined>>();
  const reviewGatedTools = new Set<string>();
  let unresolvedModeCanAsk = false;
  const aliases: MCPToolAlias[] = [];
  const aliasesByToolName = new Map<string, string[]>();
  const addToolName = (name: unknown, agentId?: string) => {
    if (typeof name === 'string' && name !== ASK_USER_QUESTION_TOOL_NAME) {
      const owners = toolOwners.get(name) ?? new Set<string | undefined>();
      owners.add(agentId);
      toolOwners.set(name, owners);
    }
  };

  for (const name of hostGeneratedToolNames) {
    addToolName(name);
  }

  for (const agent of approvalGraph.agents) {
    const surface = readAdmissionSurface(agent);
    const reachable = new Set<string>();
    for (const tool of surface.tools ?? []) {
      const name = typeof tool === 'string' ? tool : tool.name;
      if (name) {
        consume(name);
        reachable.add(name);
      }
    }
    for (const name of surface.toolRegistry?.keys() ?? []) reachable.add(name);
    for (const definition of surface.toolDefinitions ?? []) {
      if (definition.name) reachable.add(definition.name);
    }
    /** A sign-in tool never asks for approval, but the tools it can add to this run may. */
    for (const definition of surface.toolDefinitions ?? []) {
      const signIn = getMCPSignInRunner(definition);
      if (!signIn || !definition.name) continue;
      reachable.delete(definition.name);
      for (const tool of signIn.reachable) {
        consume(tool);
        reachable.add(tool);
      }
    }
    // A closed empty surface cannot review a tool, regardless of unrelated persisted options.
    const sourceOptions =
      surface.tools != null && reachable.size === 0 ? undefined : surface.tool_options;
    assertToolOptionsWithinLimits(sourceOptions);
    const options = { ...sourceOptions };
    retainToolOptionsLimits(options, sourceOptions);
    aliasMCPToolOptions(surface.mcpToolAliases ?? [], options);
    for (const name of reachable) {
      addToolName(name, agent.id);
      const mode = options[name]?.approval_mode;
      if (mode != null && mode !== 'allow') reviewGatedTools.add(name);
    }
    if (
      !unresolvedModeCanAsk &&
      (surface.tools == null || reachable.size > 0) &&
      approvalGraph.lazyAgents.has(agent) &&
      surface.toolRegistry == null &&
      surface.toolDefinitions == null
    ) {
      const canAsk = createUnresolvedReviewMatcher(
        options,
        buildEffectiveToolApprovalPolicy(policy, surface.mcpToolAliases ?? [], toolApprovalAllows),
        reachable,
        consume,
        surface.rawMcpServerNames,
      );
      unresolvedModeCanAsk = surface.tools == null ? canAsk() : [...reachable].some(canAsk);
    }
    for (const alias of surface.mcpToolAliases ?? []) {
      aliases.push(alias);
      const names = aliasesByToolName.get(alias.name) ?? [];
      names.push(alias.aliasName);
      aliasesByToolName.set(alias.name, names);
    }
  }

  const effectivePolicy = buildEffectiveToolApprovalPolicy(policy, aliases, toolApprovalAllows);
  const knownToolCanPause = Array.from(toolOwners).some(([toolName, agentIds]) => {
    if (isToolBlockedByApprovalPolicy(effectivePolicy, toolName)) return false;
    if (reviewGatedTools.has(toolName)) return true;
    const matcherNames = [toolName, ...(aliasesByToolName.get(toolName) ?? [])];
    const pluginHookCanAsk = pluginHookSource?.hasToolApprovalHooks?.(matcherNames) === true;
    return Array.from(agentIds).some((agentId) => {
      const requestHookCanAsk = resolvedToolApprovalHooksCanMatch(
        resolvedProgrammaticHooks,
        matcherNames,
        agentId,
      );
      return isToolApprovalPauseCapable(effectivePolicy, requestHookCanAsk || pluginHookCanAsk, [
        toolName,
      ]);
    });
  });
  if (knownToolCanPause) {
    return true;
  }
  if (approvalGraph.lazyAgentIds.size > 0) {
    const pluginHookCanAsk = pluginHookSource?.hasToolApprovalHooks?.() === true;
    const exceptions = [...(effectivePolicy?.ask ?? []), ...(effectivePolicy?.allow ?? [])];
    const unboundedHookCanAsk =
      isToolApprovalPauseCapable(effectivePolicy, true) &&
      (effectivePolicy?.mode !== 'dontAsk' || exceptions.length > 0);
    const finitePolicyNames =
      effectivePolicy?.mode === 'dontAsk' && exceptions.every((name) => !name.includes('*'))
        ? exceptions
        : undefined;
    const unresolvedHookCanAsk = Array.from(approvalGraph.lazyAgents).some((agent) => {
      const surface = readAdmissionSurface(agent);
      const knownCatalog = surface.toolRegistry != null || surface.toolDefinitions != null;
      const rawNames = surface.rawMcpServerNames ?? [];
      const cache = new Map<string, string[]>();
      const spellings = (name: string): string[] => {
        let names = cache.get(name);
        if (!names) {
          names = knownCatalog ? [name] : unresolvedHookSpellings(name, rawNames, consume);
          cache.set(name, names);
        }
        return names;
      };
      const canAskAs = (name: string, matches: (names: readonly string[]) => boolean): boolean =>
        spellings(name).some((aliasName) => {
          const possible = name === aliasName ? [name] : [name, aliasName];
          const predictedPolicy = healToolApprovalPolicy(effectivePolicy, [{ name, aliasName }]);
          return !isToolBlockedByApprovalPolicy(predictedPolicy, name) && matches(possible);
        });
      const selected: string[] | undefined = surface.tools
        ?.map((tool) => (typeof tool === 'string' ? tool : (tool.name ?? '')))
        .filter(Boolean);
      const rawAliases = buildServerNameAliases(rawNames);
      const resolveServer = (server: string) =>
        rawNames.includes(server) ? server : (rawAliases.get(server) ?? server);
      const wildcardServers = new Set(
        (selected ?? [])
          .filter(isMCPAllPlaceholder)
          .map((name) =>
            resolveServer(name.slice(`${Constants.mcp_all}${Constants.mcp_delimiter}`.length)),
          ),
      );
      const candidates = (names: readonly string[]): readonly string[] => {
        if (knownCatalog) return [];
        if (selected == null) return names;
        const concrete = selected.filter((name) => !isMCPAllPlaceholder(name));
        return [
          ...new Set([
            ...concrete,
            ...names.filter((name) => {
              // Strip the actual matcher spelling, not a guessed casing of the upstream prefix.
              if (spellings(name).some((candidate) => concrete.includes(candidate))) return true;
              const [, server] = splitMCPToolKey(name, [
                ...rawNames,
                ...rawAliases.keys(),
                ...wildcardServers,
              ]);
              return server != null && wildcardServers.has(resolveServer(server));
            }),
          ]),
        ];
      };
      return (
        resolvedProgrammaticHooks.some((hook) => {
          if (hook.agentIds != null && (agent.id == null || !hook.agentIds.has(agent.id)))
            return false;
          if (knownCatalog) return false;
          const literalNames = literalHookNames(hook.matcher);
          const names = hook.toolNames ?? literalNames ?? finitePolicyNames;
          if (names == null) return unboundedHookCanAsk;
          if (
            (hook.toolNames ?? candidates(names)).some((name) =>
              canAskAs(name, (possible) =>
                resolvedToolApprovalHooksCanMatch([hook], possible, agent.id),
              ),
            )
          )
            return true;
          if (hook.toolNames != null || literalNames != null || hook.matcher == null) return false;
          try {
            new RegExp(hook.matcher);
          } catch {
            return false;
          }
          // A catalog-free case-insensitive prefix can match a nonliteral regex in unknown casing.
          return candidates(finitePolicyNames ?? []).some(
            (name) => spellings(name).length > 1 && canAskAs(name, () => true),
          );
        }) ||
        (pluginHookCanAsk &&
          !knownCatalog &&
          (finitePolicyNames == null
            ? unboundedHookCanAsk
            : candidates(finitePolicyNames).some((name) =>
                canAskAs(
                  name,
                  (possible) =>
                    pluginHookSource?.hasToolApprovalHooks?.(possible) === true ||
                    spellings(name).length > 1,
                ),
              )))
      );
    });
    const staticPolicyCanAsk = isToolApprovalPauseCapable(effectivePolicy);
    if (staticPolicyCanAsk || unresolvedHookCanAsk || unresolvedModeCanAsk) {
      return true;
    }
  }
  return asksUserQuestion;
}

/**
 * What keeps a run that could pause from pausing here. `shared_store` and
 * `durable_checkpointer`: what the deployment lacks to hold a pause for a schedule's run or an
 * event subscription's. `unattended`: the turn is on no run's record, as the one that reports
 * a subscription run's background work is, so nothing would hold its pause.
 */
export type ScheduledPauseGap = 'shared_store' | 'durable_checkpointer' | 'unattended';

/** Whether a run keeps its pause and resume wiring, and whether its checkpoints may be pruned. */
export interface ScheduledPause {
  /** Passed to `createRun` as `hitlCapable`. */
  capable: boolean;
  /**
   * Checkpoint cleanup may run. It follows the checkpointer, not the wiring: with none there
   * is nothing to prune and the prune would fail, while a run started without a shared store
   * still clears what an earlier attempt may have left.
   */
  prunes: boolean;
  /** Passed to `createRun` as `pauseGap`: only a run that names its gap starts on an attached machine. */
  missing?: ScheduledPauseGap;
}

async function pauseGap(
  sharedStore: boolean,
  getCheckpointer: () => Promise<unknown>,
): Promise<ScheduledPauseGap | undefined> {
  if (!sharedStore) return 'shared_store';
  if ((await getCheckpointer()) == null) return 'durable_checkpointer';
}

/**
 * Whether a run keeps its pause and resume wiring.
 *
 * A scheduled run that pauses waits for its owner on another day and, often, another replica:
 * that takes a shared generation store and a durable checkpointer. Where either is missing
 * the run still starts, as a caller with no resume path does. Its ask-user tool is left out,
 * and a tool whose policy asks is refused for that call, so nothing runs unapproved and
 * nothing waits for an answer that could never be delivered. Any other run keeps its wiring.
 */
export async function resolveScheduledPause({
  scheduled,
  canPause,
  sharedStore,
  getCheckpointer,
  conversationId,
}: {
  scheduled: boolean;
  canPause: boolean;
  sharedStore: boolean;
  getCheckpointer: () => Promise<unknown>;
  /** Names the run in the warning an operator reads. */
  conversationId?: string;
}): Promise<ScheduledPause> {
  if (!scheduled || !canPause) return { capable: true, prunes: true };
  const missing = await pauseGap(sharedStore, getCheckpointer);
  if (!missing) return { capable: true, prunes: true };
  logger.warn(
    `[resolveScheduledPause] Scheduled run ${conversationId ?? 'unknown'} cannot pause here ` +
      `(${missing}): it runs without the ask-user tool, and a tool that needs approval is refused.`,
  );
  return { capable: false, prunes: missing !== 'durable_checkpointer', missing };
}

/**
 * Whether `createRun` attaches a checkpointer for this initialization.
 * Cleanup follows attachment, not current pause capability: a retry must not
 * restore remnants written before a policy or request-hook change.
 */
export function agentRunUsesCheckpointer({
  policy,
  agents,
  askUserQuestionAdminDisabled = false,
  toolsAsk = false,
}: Pick<
  ToolApprovalAdmissionInput,
  'policy' | 'agents' | 'askUserQuestionAdminDisabled' | 'toolsAsk'
>): boolean {
  return (
    toolsAsk ||
    isHITLEnabled(policy) ||
    (!askUserQuestionAdminDisabled &&
      agents.some((agent) => agent != null && agentHasTool(agent, ASK_USER_QUESTION_TOOL_NAME)))
  );
}
