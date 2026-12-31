import { Constants, Tools } from 'librechat-data-provider';
import { Constants as AgentConstants } from '@librechat/agents';
import { digestMCPAuthorityValue, logger } from '@librechat/data-schemas';
import type {
  Agents,
  ToolApprovalGrantScope,
  ToolApprovalGrantBinding,
} from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { ToolApprovalExecution, ToolApprovalInvocation } from '~/tools/approval';
import type { PluginTool, PluginTools } from '~/agents/skills';
import type { RunApprovals } from '~/agents/host/context';
import type { ResolvedToolApprovalHook } from './hooks';
import type { AgentApprovalDefinition } from './modes';
import type { ReviewedToolApprovals } from './modes';
import type { ToolRules } from './allow';
import {
  getToolApprovalAuthKind,
  getToolApprovalBinding,
  getToolApprovalExecution,
  getToolApprovalExecutionScope,
  getToolReviewAuthority,
  withToolApprovalExecution,
} from '~/tools/approval';
import { getPluginTool, isSkillFilePath } from '~/agents/skills';
import { isStatefulCodeEnvironmentToolName } from './byom';
import { FILE_AUTHORING_TOOL_NAMES } from '~/agents/tools';
import { pluginGrantOwner } from '~/plugins/library/ids';
import { getSafeErrorMetadata } from '~/utils/errors';

/** An agent of the run, as far as the tools that skills of plugins bring to it are concerned. */
export interface PluginToolAgent {
  id: string;
  pluginTools?: PluginTools;
  toolDefinitions?: AgentApprovalDefinition[];
}

type Answer = Agents.PluginToolAnswer;
type Definition = AgentApprovalDefinition;

export interface PluginToolReviewOptions {
  /** All agents of the run. A call of any other is asked about like one of an agent listed here. */
  agents: readonly PluginToolAgent[];
  scope?: ToolApprovalGrantScope;
  storage?: RunApprovals;
  /** Whether somebody can answer in this run. */
  canAsk: boolean;
  /** Whether the operator lets people keep an answer for good. */
  canRemember: boolean;
  /** Tools the operator allows by name need no answer, and one asked about each time keeps none. */
  rules: () => ToolRules;
  reviewed?: ReviewedToolApprovals;
}

export interface PluginToolReview {
  hook: HookCallback<'PreToolUse'>;
  /** An agent that joins during the run. */
  addAgent: (agent: PluginToolAgent) => void;
  /** Adds to the card where the tool comes from and how long an answer may last. */
  describe: (payload: Agents.ToolApprovalInterruptPayload) => Agents.ToolApprovalInterruptPayload;
  /** Holds a call to the sign-in it was allowed for, up to the moment it is sent. */
  guard: <T extends ToolApprovalExecution>(execution: T) => T;
  /** What has to survive a pause. */
  capture: (
    payload: Agents.HumanInterruptPayload,
  ) => Pick<Agents.PendingAction, 'pluginToolBindings' | 'pluginToolAnswers'>;
}

/** Running code is one question, whichever of its tools comes first. A skill's own files are none. */
function getReviewedTool(
  tools: PluginTools,
  toolName: string,
  toolInput: Record<string, unknown>,
): PluginTool | undefined {
  if (!isStatefulCodeEnvironmentToolName(toolName)) {
    return getPluginTool(tools, toolName);
  }
  const { path } = toolInput;
  /** As the calls are routed: only these tools reach the stored files of skills by such a path. */
  const isFileTool =
    toolName === AgentConstants.READ_FILE || FILE_AUTHORING_TOOL_NAMES.has(toolName);
  return isFileTool && typeof path === 'string' && isSkillFilePath(path)
    ? undefined
    : getPluginTool(tools, Tools.execute_code);
}

const keyOf = ({ agentId, group, run }: Omit<Answer, 'identity'>): string =>
  JSON.stringify([agentId, group, run ?? null]);

/** Whether the tool belongs to a server that people sign in to. */
const signsIn = (definition?: Definition): boolean =>
  definition?.serverName !== undefined && getToolApprovalAuthKind(definition) !== 'other';

/** The sign-in to a server that a call was allowed for. */
interface Consent {
  serverName: string;
  grant: ToolApprovalGrantBinding;
}

const SIGN_IN_CHANGED = 'The sign-in to this server has changed. Ask for approval again.';

const callKey = (agentId?: string, callId?: string, run?: string): string =>
  JSON.stringify([agentId ?? null, callId ?? null, run ?? null]);

/** What a call uses now, and what is stored about it. */
interface Subject {
  identity: string;
  grants: ToolApprovalGrantBinding[];
  isRemembered: boolean;
  /** Whether an answer can be kept: only for a connection and a sign-in that are known. */
  isLasting: boolean;
}

/**
 * Asks before the first use of a tool that an agent has only because skills of plugins bring it.
 * An approval covers the tool in this agent until the answer ends, and "Always allow" covers it for
 * this person and these skills in every chat. Either covers only what the person was asked about:
 * with other skills, another connection or another sign-in they are asked again. It never
 * allows more than the rules do: one that refuses a tool, or asks about each call, stays as it is.
 * Where nobody can answer it refuses the call.
 */
export function createPluginToolReview({
  agents,
  scope,
  storage,
  canAsk,
  canRemember,
  rules,
  reviewed,
}: PluginToolReviewOptions): PluginToolReview | undefined {
  if (!hasPluginTools(agents)) {
    return undefined;
  }
  const known = new Map(agents.map((agent) => [agent.id, agent]));
  const { bindings, answers = [] } = reviewed?.pluginTools ?? {};
  const allowed = new Map(answers.map((answer) => [keyOf(answer), answer]));
  /** Asked again on the way back, so that the decision finds its call. */
  const decided = new Map<
    string,
    Agents.PluginToolBinding & { decision: Agents.ToolApprovalDecisionType }
  >();
  for (const { tool_call_id: callId, decision } of reviewed?.decisions ?? []) {
    const binding = bindings?.[callId];
    if (binding) {
      decided.set(callId, { ...binding, decision });
    }
  }
  const remembered = new Set(
    (reviewed ? collectRememberedPluginTools(reviewed) : []).map(({ binding }) => binding),
  );
  /**
   * What was found out about the calls of tools of servers, `null` for one without a sign-in to hold
   * it to. By call, and by tool for a program, whose calls reach the tool with an id of their own.
   */
  const checked = new Map<string, Consent | null>();
  const latest = new Map<string, Consent | null>();
  const asked = new Map<string, Agents.PluginToolBinding & { plugin: string }>();

  /**
   * The agent whose tool a call uses. One that names no agent of the run counts as a call of the
   * first agent that a plugin brings the tool to, so that it never goes ahead without a question.
   */
  const findOwner = (
    id: string | undefined,
    name: string,
    input: Record<string, unknown>,
  ): PluginToolAgent | undefined =>
    (id === undefined ? undefined : known.get(id)) ??
    [...known.values()].find(
      ({ pluginTools }) => pluginTools && getReviewedTool(pluginTools, name, input),
    );

  /** Whether a call needs a sign-in that it was allowed for. An agent's own tool does not. */
  function isHeldToSignIn(id: string | undefined, tool: { name: string }): boolean {
    const owner = findOwner(id, tool.name, {});
    const isBrought = owner?.pluginTools && getPluginTool(owner.pluginTools, tool.name);
    if (!isBrought || !tool.name.includes(Constants.mcp_delimiter)) {
      return false;
    }
    const definition = owner.toolDefinitions?.find(({ name }) => name === tool.name);
    return definition ? signsIn(definition) : getToolApprovalAuthKind(tool) !== 'other';
  }

  /** One per skill. A tool of a server is only the same one while its connection is. */
  function toGrants(
    { definition, source }: { source?: string; definition?: Definition },
    tool: PluginTool,
  ): ToolApprovalGrantBinding[] {
    if (!scope) {
      return [];
    }
    const { serverName } = definition ?? {};
    return tool.skills.flatMap(({ id, pluginId }) =>
      pluginId === undefined
        ? []
        : [
            {
              agentId: pluginGrantOwner(pluginId),
              toolName: `${id}:${tool.group}`,
              instanceName: tool.group,
              scope: 'always',
              ...(serverName !== undefined && { serverName }),
              authKind: signsIn(definition) ? 'oauth' : 'other',
              /** Of a sign-in it is unknown until the store answers. */
              ...(!signsIn(definition) && { oauthEpoch: null }),
              canRemember: true,
              binding: digestMCPAuthorityValue({
                userId: scope.userId,
                tenantId: scope.tenantId ?? null,
                skillId: id,
                group: tool.group,
                source: source ?? null,
              }),
            },
          ],
    );
  }

  /**
   * Reads what the store knows about the grants and adds it to them. Without an answer from it, a
   * sign-in is unknown and nothing counts as remembered.
   */
  async function look(grants: ToolApprovalGrantBinding[]): Promise<boolean> {
    if (!scope || !storage || grants.length === 0) {
      return false;
    }
    try {
      const found = new Map(
        (await storage.getToolApprovalGrants(scope, grants)).map((grant) => [grant.binding, grant]),
      );
      for (const grant of grants) {
        const known = found.get(grant.binding);
        grant.revocation = known?.revocation;
        grant.consentBinding = known?.consentBinding;
        if (grant.authKind === 'oauth') {
          grant.oauthEpoch = known?.oauthEpoch;
        }
      }
      return grants.some(({ binding }) => found.get(binding)?.approved === true);
    } catch (error) {
      logger.warn('[plugins] Remembered answers could not be read', getSafeErrorMetadata(error));
      return false;
    }
  }

  /**
   * What this call would use now. The store is asked only where needed: for a sign-in, which may
   * change at any time, and where no answer covers the rest yet.
   */
  async function inspect(
    agent: PluginToolAgent,
    name: string,
    tool: PluginTool,
    covered?: string,
  ): Promise<Subject> {
    const definition = agent.toolDefinitions?.find((entry) => entry.name === name);
    const source = definition && getToolApprovalBinding(definition);
    const hasSignIn = signsIn(definition);
    const grants = toGrants({ definition, source }, tool);
    const identify = (epoch?: string | null) =>
      digestMCPAuthorityValue({
        group: tool.group,
        skills: tool.skills.map(({ id }) => id).sort(),
        source: source ?? (definition && getToolReviewAuthority(definition)) ?? null,
        signIn: epoch === undefined ? 'unknown' : [epoch],
      });
    if (!hasSignIn && covered !== undefined && covered === identify(null)) {
      return { grants, identity: covered, isRemembered: false, isLasting: false };
    }
    const isRemembered = await look(grants);
    const epoch = hasSignIn ? grants[0]?.oauthEpoch : null;
    const isPinned = !name.includes(Constants.mcp_delimiter) || source !== undefined;
    return {
      grants,
      identity: identify(epoch),
      isRemembered: isRemembered && isPinned && canRemember,
      isLasting: grants.length > 0 && isPinned && epoch !== undefined,
    };
  }

  /** Stores "Always allow" as the call goes on. Without the store the person is asked next time. */
  async function remember(grants: ToolApprovalGrantBinding[]): Promise<void> {
    const wanted = grants.filter(({ binding }) => remembered.delete(binding));
    if (!scope || !storage || !canRemember || wanted.length === 0) {
      return;
    }
    try {
      await storage.rememberToolApprovalGrants(scope, wanted);
    } catch (error) {
      logger.warn('[plugins] An answer could not be kept', getSafeErrorMetadata(error));
    }
  }

  return {
    addAgent(agent) {
      known.set(agent.id, agent);
    },

    async hook({ executingAgentId, toolName, toolInput, toolUseId, executionContext }) {
      const run = getToolApprovalExecutionScope(executionContext);
      /** Lets the call go ahead, with what it is held to until it is sent. */
      const pass = (grant?: ToolApprovalGrantBinding) => {
        if (toolName.includes(Constants.mcp_delimiter)) {
          const consent =
            grant?.authKind === 'oauth' && grant.serverName !== undefined
              ? { grant, serverName: grant.serverName }
              : null;
          checked.set(callKey(executingAgentId, toolUseId, run), consent);
          latest.set(callKey(executingAgentId, toolName, run), consent);
        }
        return {};
      };
      const agent = findOwner(executingAgentId, toolName, toolInput);
      const tool = agent?.pluginTools && getReviewedTool(agent.pluginTools, toolName, toolInput);
      if (!agent || !tool) {
        return pass();
      }
      const { isAllowed, canLast } = rules();
      const review = decided.get(toolUseId);
      if (isAllowed(toolName) && !review) {
        return pass();
      }
      const place = { agentId: agent.id, group: tool.group, ...(run !== undefined && { run }) };
      const key = keyOf(place);
      const earlier = allowed.get(key);
      const { identity, grants, isRemembered, isLasting } = await inspect(
        agent,
        toolName,
        tool,
        (review ?? earlier)?.identity,
      );
      const answer = { ...place, identity };
      if (review) {
        if (keyOf(review) !== key || review.identity !== identity) {
          return { decision: 'deny', reason: 'The tool has changed. Ask for approval again.' };
        }
        if (review.decision === 'approve' || review.decision === 'edit') {
          pass(grants[0]);
        }
        if (review.decision === 'approve' && review.lasts) {
          allowed.set(key, answer);
          await remember(review.grants);
        }
      } else if (earlier?.identity === identity) {
        return pass(grants[0]);
      } else if (isRemembered) {
        allowed.set(key, answer);
        return pass(grants[0]);
      }
      if (!canAsk) {
        return {
          decision: 'deny',
          reason: `The plugin "${tool.plugin}" brings this tool, and the person has to allow it first. Nobody can answer in this run, so continue without it.`,
        };
      }
      const lasts = canLast(toolName);
      const always = lasts && canRemember && storage != null && isLasting;
      asked.set(toolUseId, { ...answer, grants, always, lasts, plugin: tool.plugin });
      return { decision: 'ask' };
    },

    guard(execution) {
      const pinned = new WeakMap<ToolApprovalInvocation, Consent>();
      const hold = <E extends ToolApprovalExecution>(inner: E, isProgram: boolean): E => ({
        ...inner,
        async validateExecution(tool, invocation) {
          await inner.validateExecution(tool, invocation);
          const { agentId, toolCallId, executionScope } = invocation;
          const consent = isProgram
            ? latest.get(callKey(agentId, tool.name, executionScope))
            : checked.get(callKey(agentId, toolCallId, executionScope));
          if (consent) {
            pinned.set(invocation, consent);
          } else if (consent === undefined && isHeldToSignIn(agentId, tool)) {
            throw new Error(SIGN_IN_CHANGED);
          }
        },
        async validateTransport(serverName, oauthEpoch, invocation, checkStorage) {
          const consent = pinned.get(invocation);
          if (consent) {
            const { grant } = consent;
            const now = { ...grant };
            if (checkStorage) {
              /** Unknown until the store answers, which is no match either. */
              now.oauthEpoch = undefined;
              await look([now]);
            }
            const isSame = [oauthEpoch, now.oauthEpoch].every(
              (epoch) => epoch === grant.oauthEpoch,
            );
            if (consent.serverName !== serverName || !isSame) {
              throw new Error(SIGN_IN_CHANGED);
            }
          }
          await inner.validateTransport?.(serverName, oauthEpoch, invocation, checkStorage);
        },
      });
      const { runProgramTool } = execution;
      const held = hold(execution, false);
      if (runProgramTool) {
        /** A program's call runs in a session of its own, which is held to the sign-in as well. */
        held.runProgramTool = (caller, input, invoke, signal) => {
          const send = () =>
            withToolApprovalExecution(hold(getToolApprovalExecution() ?? execution, true), invoke);
          return runProgramTool(caller, input, send, signal);
        };
      }
      return held;
    },

    describe(payload) {
      const firsts = new Map<string, string>();
      return {
        ...payload,
        review_configs: payload.review_configs.map((config) => {
          const call = asked.get(config.tool_call_id);
          if (!call?.lasts) {
            return config;
          }
          const group = firsts.get(keyOf(call)) ?? config.tool_call_id;
          firsts.set(keyOf(call), group);
          return {
            ...config,
            /** Changed arguments, or an answer in place of the tool's, say nothing about later calls. */
            allowed_decisions: config.allowed_decisions.filter(
              (decision) => decision === 'approve' || decision === 'reject',
            ),
            allow_always: undefined,
            plugin_tool: { plugin: call.plugin, group, always: call.always },
          };
        }),
      };
    },

    capture(payload) {
      const calls = payload.type === 'tool_approval' ? payload.action_requests : [];
      const open = calls.flatMap(({ tool_call_id: callId }) => {
        const call = asked.get(callId);
        return call
          ? [
              [
                callId,
                {
                  agentId: call.agentId,
                  group: call.group,
                  ...(call.run !== undefined && { run: call.run }),
                  identity: call.identity,
                  grants: call.grants,
                  always: call.always,
                  lasts: call.lasts,
                },
              ] as const,
            ]
          : [];
      });
      return {
        ...(open.length > 0 && { pluginToolBindings: Object.fromEntries(open) }),
        ...(allowed.size > 0 && { pluginToolAnswers: [...allowed.values()] }),
      };
    },
  };
}

/** Which grants "Always allow" stores: only those that the pause itself offered to keep. */
export function collectRememberedPluginTools({
  decisions,
  pluginTools,
}: ReviewedToolApprovals): ToolApprovalGrantBinding[] {
  const grants = decisions.flatMap(({ tool_call_id: callId, decision, scope }) => {
    const binding = pluginTools?.bindings?.[callId];
    return decision === 'approve' && scope === 'always' && binding?.always === true
      ? binding.grants
      : [];
  });
  return [...new Map(grants.map((grant) => [grant.binding, grant])).values()];
}

/** Whether a run has to ask about tools that skills of plugins bring. */
export function hasPluginTools(agents: Iterable<Pick<PluginToolAgent, 'pluginTools'>>): boolean {
  for (const { pluginTools } of agents) {
    if (pluginTools) {
      return true;
    }
  }
  return false;
}

/** Tells the check whether a run may pause that these agents have tools it asks about. */
export function describePluginToolHooks(
  agents: readonly (PluginToolAgent | null | undefined)[],
): ResolvedToolApprovalHook[] {
  const agentIds = new Set(agents.flatMap((agent) => (agent?.pluginTools ? [agent.id] : [])));
  return agentIds.size > 0 ? [{ agentIds, hook: async () => ({ decision: 'ask' }) }] : [];
}

const reviews = new WeakMap<object, PluginToolReview>();

export function bindRunPluginToolReview(run: object, review: PluginToolReview): void {
  reviews.set(run, review);
}

export function describeRunPluginTools(
  run: object,
  payload: Agents.HumanInterruptPayload,
): Agents.HumanInterruptPayload {
  return payload.type === 'tool_approval'
    ? (reviews.get(run)?.describe(payload) ?? payload)
    : payload;
}

export function captureRunPluginTools(
  run: object,
  payload: Agents.HumanInterruptPayload,
): ReturnType<PluginToolReview['capture']> {
  return reviews.get(run)?.capture(payload) ?? {};
}
