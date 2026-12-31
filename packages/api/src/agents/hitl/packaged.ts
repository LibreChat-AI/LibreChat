import { Constants } from 'librechat-data-provider';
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
import { pluginGrantOwner } from '~/plugins/library/ids';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getPluginTool } from '~/agents/skills';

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

const keyOf = ({ agentId, group, run }: Omit<Answer, 'identity'>): string =>
  JSON.stringify([agentId, group, run ?? null]);

/** Whether the tool belongs to a server that people sign in to. */
const signsIn = (definition?: Definition): boolean =>
  definition?.serverName !== undefined && getToolApprovalAuthKind(definition) !== 'other';

/** The server, address and credentials behind a tool. Undefined where they cannot be told. */
function connectionOf(tool: object): string | undefined {
  const authority = getToolReviewAuthority(tool);
  return authority && JSON.stringify([authority, getToolApprovalAuthKind(tool) ?? null]);
}

/** What a call of a server's tool was allowed for: the connection, and the sign-in if it has one. */
interface Consent {
  connection?: string;
  serverName?: string;
  signIn?: ToolApprovalGrantBinding;
}

const SIGN_IN_CHANGED = 'The sign-in to this server has changed. Ask for approval again.';
const CONNECTION_CHANGED = 'The connection to this server has changed. Ask for approval again.';
const TOOL_CHANGED = 'The tool has changed. Ask for approval again.';

/** Whether a loaded tool has another connection than the one allowed, or one that is unknown. */
const isMoved = (consent: Consent | null, tool: object): boolean =>
  consent !== null &&
  (consent.connection === undefined || consent.connection !== connectionOf(tool));

/** What a call is found by. Its id alone says little: other agents and runs may use the same one. */
const callKey = (agentId?: string, run?: string, ...rest: (string | undefined)[]): string =>
  JSON.stringify([agentId, run, ...rest].map((part) => part ?? null));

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
  /** Calls that wait for their card. */
  const asked = new Map<string, Agents.PluginToolBinding>();
  /** Asked again on the way back, so that the decision finds its call. */
  const decided = new Map<
    string,
    Agents.PluginToolBinding & { decision: Agents.ToolApprovalDecisionType }
  >();
  for (const binding of bindings ?? []) {
    const { agentId, callId, run, card } = binding;
    const { decision } = reviewed?.decisions.find(({ tool_call_id: id }) => id === callId) ?? {};
    const key = callKey(agentId, run, callId);
    if (card && decision) {
      decided.set(key, { ...binding, decision });
    }
    if (card !== 'own' || !decision) {
      asked.set(key, { ...binding, card: undefined });
    }
  }
  const remembered = new Set(
    (reviewed ? collectRememberedPluginTools(reviewed) : []).map(({ binding }) => binding),
  );
  /**
   * What the calls of tools of servers were allowed for, `null` for those nobody is asked about. By
   * agent, run, call and tool, and without the call for a program, whose calls reach the tool with
   * an id of their own.
   */
  const checked = new Map<string, Consent | null>();
  const latest = new Map<string, Consent | null>();

  const bringsTool = (agent: PluginToolAgent, name: string): boolean =>
    agent.pluginTools !== undefined && getPluginTool(agent.pluginTools, name) !== undefined;

  /**
   * The agent whose tool a call uses. One that names no agent of the run counts as a call of the
   * first agent that a plugin brings the tool to, so that it never goes ahead without a question.
   */
  const findOwner = (id: string | undefined, name: string): PluginToolAgent | undefined =>
    (id === undefined ? undefined : known.get(id)) ??
    [...known.values()].find((agent) => bringsTool(agent, name));

  /** Whether a call of a server's tool has to be allowed first. One of an agent's own does not. */
  function isHeld(id: string | undefined, name: string): boolean {
    const owner = findOwner(id, name);
    return owner !== undefined && bringsTool(owner, name) && name.includes(Constants.mcp_delimiter);
  }

  /**
   * The calls that a card is about. One of a subagent names its agent and run. Of several agents
   * side by side it does not say which one asks, so with equal ids it is unclear.
   */
  function findCalls({
    subagent,
    action_requests: requests,
  }: Agents.ToolApprovalInterruptPayload): Map<string, Agents.PluginToolBinding[]> {
    const open = [...asked.values()];
    return new Map(
      requests.map(({ tool_call_id: callId, name }) => {
        const agentId = subagent && findOwner(subagent.agent_id, name)?.id;
        return [
          callId,
          open.filter(
            (call) =>
              call.callId === callId &&
              call.toolName === name &&
              call.run === subagent?.run_id &&
              (agentId === undefined || call.agentId === agentId),
          ),
        ];
      }),
    );
  }

  /** One per skill. A tool of a server is only the same one while its connection is. */
  function toGrants(
    { definition, name, source }: { name: string; source?: string; definition?: Definition },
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
              instanceName: name,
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
    const grants = toGrants({ name, definition, source }, tool);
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

    async hook({ executingAgentId, toolName, toolUseId, stepId, executionContext }) {
      const run = getToolApprovalExecutionScope(executionContext);
      checked.delete(callKey(executingAgentId, run, toolUseId, toolName));
      /** Lets the call go ahead, with what it is held to until it is sent. */
      const pass = (consent: Consent | null = null) => {
        if (toolName.includes(Constants.mcp_delimiter)) {
          checked.set(callKey(executingAgentId, run, toolUseId, toolName), consent);
          latest.set(callKey(executingAgentId, run, toolName), consent);
        }
        return {};
      };
      const agent = findOwner(executingAgentId, toolName);
      const tool = agent?.pluginTools && getPluginTool(agent.pluginTools, toolName);
      if (!agent || !tool) {
        return pass();
      }
      const { isAllowed, canLast } = rules();
      const call = callKey(agent.id, run, toolUseId);
      asked.delete(call);
      const found = decided.get(call);
      const review = found?.stepId === stepId ? found : undefined;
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
      const definition = agent.toolDefinitions?.find(({ name }) => name === toolName);
      const signIn = signsIn(definition) ? grants[0] : undefined;
      const isKnown = definition !== undefined && signsIn(definition) === (signIn !== undefined);
      const consent: Consent = {
        connection: isKnown ? connectionOf(definition) : undefined,
        serverName: definition?.serverName,
        signIn,
      };
      if (review) {
        if (review.card !== 'own' || review.toolName !== toolName || review.identity !== identity) {
          return { decision: 'deny', reason: TOOL_CHANGED };
        }
        if (review.decision === 'approve' || review.decision === 'edit') {
          pass(consent);
        }
        if (review.decision === 'approve' && review.lasts) {
          allowed.set(key, answer);
          await remember(review.grants);
        }
      } else if (earlier?.identity === identity) {
        return pass(consent);
      } else if (isRemembered) {
        allowed.set(key, answer);
        return pass(consent);
      }
      if (!canAsk) {
        return {
          decision: 'deny',
          reason: `The plugin "${tool.plugin}" brings this tool, and the person has to allow it first. Nobody can answer in this run, so continue without it.`,
        };
      }
      if (!review) {
        const lasts = canLast(toolName);
        const always = lasts && canRemember && storage != null && isLasting;
        const { plugin } = tool;
        const about = { callId: toolUseId, stepId, toolName, plugin };
        asked.set(call, { ...answer, ...about, grants, always, lasts });
      }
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
            ? latest.get(callKey(agentId, executionScope, tool.name))
            : checked.get(callKey(agentId, executionScope, toolCallId, tool.name));
          if (consent === undefined ? isHeld(agentId, tool.name) : isMoved(consent, tool)) {
            throw new Error(CONNECTION_CHANGED);
          }
          if (consent) {
            pinned.set(invocation, consent);
          }
        },
        async validateTransport(serverName, oauthEpoch, invocation, checkStorage) {
          const { signIn: grant, serverName: allowedServer } = pinned.get(invocation) ?? {};
          if (grant) {
            const now = { ...grant };
            if (checkStorage) {
              /** Unknown until the store answers, which is no match either. */
              now.oauthEpoch = undefined;
              await look([now]);
            }
            const isSame = [oauthEpoch, now.oauthEpoch].every(
              (epoch) => epoch === grant.oauthEpoch,
            );
            if (allowedServer !== serverName || !isSame) {
              throw new Error(SIGN_IN_CHANGED);
            }
          }
          await inner.validateTransport?.(serverName, oauthEpoch, invocation, checkStorage);
        },
      });
      const { runProgramTool } = execution;
      const held = hold(execution, false);
      if (runProgramTool) {
        /** A program's call runs in a session of its own, which is held to the same. */
        held.runProgramTool = (caller, input, invoke, signal) => {
          const send = () =>
            withToolApprovalExecution(hold(getToolApprovalExecution() ?? execution, true), invoke);
          return runProgramTool(caller, input, send, signal);
        };
      }
      return held;
    },

    describe(payload) {
      const calls = findCalls(payload);
      const firsts = new Map<string, string>();
      return {
        ...payload,
        review_configs: payload.review_configs.map((config) => {
          const [call, other] = calls.get(config.tool_call_id) ?? [];
          if (!call?.lasts || other) {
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
      const calls = payload.type === 'tool_approval' ? [...findCalls(payload).values()] : [];
      const cards = new Map(
        calls.flatMap((found) =>
          found.map((call) => [call, found.length > 1 ? 'unclear' : 'own'] as const),
        ),
      );
      const open = [...asked.values()].map((call) => ({ ...call, card: cards.get(call) }));
      return {
        ...(open.length > 0 && { pluginToolBindings: open }),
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
    const binding = pluginTools?.bindings?.find(
      (entry) => entry.callId === callId && entry.card === 'own',
    );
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
