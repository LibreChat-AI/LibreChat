import { Constants } from 'librechat-data-provider';
import { digestMCPAuthorityValue, logger } from '@librechat/data-schemas';
import type {
  Agents,
  ToolApprovalGrantScope,
  ToolApprovalGrantBinding,
} from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { PluginTool, PluginTools } from '~/agents/skills';
import type { RunApprovals } from '~/agents/host/context';
import type { ResolvedToolApprovalHook } from './hooks';
import type { AgentApprovalDefinition } from './modes';
import type { ReviewedToolApprovals } from './modes';
import type { ToolRules } from './allow';
import { getToolApprovalBinding, getToolApprovalExecutionScope } from '~/tools/approval';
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

export interface PluginToolReviewOptions {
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
  /** Adds to the card where the tool comes from and how long an answer may last. */
  describe: (payload: Agents.ToolApprovalInterruptPayload) => Agents.ToolApprovalInterruptPayload;
  /** What has to survive a pause. */
  capture: (
    payload: Agents.HumanInterruptPayload,
  ) => Pick<Agents.PendingAction, 'pluginToolBindings' | 'pluginToolAnswers'>;
}

const keyOf = ({ agentId, group, run }: Answer): string =>
  JSON.stringify([agentId, group, run ?? null]);
const toAnswer = ({ agentId, group, run }: Answer): Answer => ({
  agentId,
  group,
  ...(run !== undefined && { run }),
});

const isSame = (
  before: readonly ToolApprovalGrantBinding[],
  now: readonly ToolApprovalGrantBinding[],
): boolean =>
  before.length === now.length &&
  before.every(({ binding }) => now.some((grant) => grant.binding === binding));

/**
 * Asks before the first use of a tool that an agent has only because skills of plugins bring it.
 * An approval covers the tool in this agent until the answer ends, and "Always allow" covers it for
 * this person and these skills in every chat. It only ever asks: rules that refuse a tool, or ask
 * about each call, stay as they are.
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
  const owners = new Map(
    agents.flatMap((agent) => (agent.pluginTools ? [[agent.id, agent] as const] : [])),
  );
  if (owners.size === 0) {
    return undefined;
  }
  const { bindings, answers = [] } = reviewed?.pluginTools ?? {};
  const allowed = new Map(answers.map((answer) => [keyOf(answer), answer]));
  /** Asked again on the way back, so that the decision finds its call. */
  const decided = new Map<string, Agents.PluginToolBinding>();
  for (const { tool_call_id: callId, decision } of reviewed?.decisions ?? []) {
    const binding = bindings?.[callId];
    if (!binding) {
      continue;
    }
    decided.set(callId, binding);
    if (decision === 'approve') {
      allowed.set(keyOf(binding), toAnswer(binding));
    }
  }
  const remembered = new Set(
    (reviewed ? collectRememberedPluginTools(reviewed) : []).map(({ binding }) => binding),
  );
  const asked = new Map<string, Agents.PluginToolBinding & { plugin: string; lasts: boolean }>();

  /** One per skill. A tool of a server is only the same one while its connection is. */
  function toGrants(agent: PluginToolAgent, name: string, tool: PluginTool) {
    const definition = agent.toolDefinitions?.find((entry) => entry.name === name);
    const source = definition && getToolApprovalBinding(definition);
    if (!scope || (name.includes(Constants.mcp_delimiter) && !source)) {
      return [];
    }
    return tool.skills.flatMap(({ id, pluginId }): ToolApprovalGrantBinding[] =>
      pluginId === undefined
        ? []
        : [
            {
              agentId: pluginGrantOwner(pluginId),
              toolName: `${id}:${tool.group}`,
              instanceName: name,
              scope: 'always',
              authKind: 'other',
              oauthEpoch: null,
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

  /** Adds what the store knows now, and answers whether one of them was allowed for good. */
  async function isRemembered(grants: ToolApprovalGrantBinding[]): Promise<boolean> {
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
      }
      return grants.some(({ binding }) => found.get(binding)?.approved === true);
    } catch (error) {
      logger.warn('[plugins] Remembered answers could not be read', getSafeErrorMetadata(error));
      return false;
    }
  }

  /** Stores "Always allow" as the call goes on. Without the store the person is asked next time. */
  async function remember(grants: ToolApprovalGrantBinding[]): Promise<void> {
    const wanted = grants.filter(({ binding }) => remembered.delete(binding));
    if (!scope || !storage || wanted.length === 0) {
      return;
    }
    try {
      await storage.rememberToolApprovalGrants(scope, wanted);
    } catch (error) {
      logger.warn('[plugins] An answer could not be kept', getSafeErrorMetadata(error));
    }
  }

  return {
    async hook({ executingAgentId, toolName, toolUseId, executionContext }) {
      const agent = executingAgentId == null ? undefined : owners.get(executingAgentId);
      const tool = agent?.pluginTools && getPluginTool(agent.pluginTools, toolName);
      if (!agent || !tool) {
        return {};
      }
      const { isAllowed, canLast } = rules();
      const review = decided.get(toolUseId);
      if (isAllowed(toolName) && !review) {
        return {};
      }
      const run = getToolApprovalExecutionScope(executionContext);
      const answer = toAnswer({ agentId: agent.id, group: tool.group, run });
      if (allowed.has(keyOf(answer)) && !review) {
        return {};
      }
      const grants = toGrants(agent, toolName, tool);
      if (review) {
        if (keyOf(review) !== keyOf(answer) || !isSame(review.grants, grants)) {
          return { decision: 'deny', reason: 'The tool has changed. Ask for approval again.' };
        }
        await remember(review.grants);
      } else if (await isRemembered(grants)) {
        allowed.set(keyOf(answer), answer);
        return {};
      }
      if (!canAsk) {
        return {
          decision: 'ask',
          reason: `The plugin "${tool.plugin}" brings this tool, and the person has to allow it first. Nobody can answer in this run, so continue without it.`,
        };
      }
      const lasts = canLast(toolName);
      const always = lasts && canRemember && storage != null && grants.length > 0;
      asked.set(toolUseId, { ...answer, grants, always, lasts, plugin: tool.plugin });
      return { decision: 'ask' };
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
        return call?.lasts
          ? [[callId, { ...toAnswer(call), grants: call.grants, always: call.always }] as const]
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
