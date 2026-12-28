import { randomUUID } from 'crypto';
import { HookRegistry, executeHooks } from '@librechat/agents';
import { Constants, normalizeServerName, stripServerNamePrefix } from 'librechat-data-provider';
import type { HookCallback, PreToolUseHookInput } from '@librechat/agents';
import type { MCPToolAlias } from '~/tools/classification';
import type { ArtifactCaller } from '../service';
import { healToolApprovalPolicy, resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { getPluginHookSource } from '~/agents/hooks/source';
import { buildHITLRunWiring } from '~/agents/hitl/runtime';
import { HOOK_FAILURE_REASON } from '~/agents/hitl/hooks';

export interface ToolRequest {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

/** What the deployment's rules say of a tool. */
type Answer = 'allow' | 'ask' | 'deny';

type AskRules<T> = (
  caller: ArtifactCaller,
  request: ToolRequest,
  signal: AbortSignal,
) => Promise<T>;

export type CheckTool = AskRules<Answer>;
/** Whether the deployment's rules let a tool run without anybody being asked. */
export type ApproveTool = AskRules<boolean>;

/** The names that rules can know a tool by: a chat leaves out a server's name at the beginning. */
function spell({ server, tool }: ToolRequest): string[] {
  const key = normalizeServerName(server);
  const names = [tool, stripServerNamePrefix(tool, key)];
  return [...new Set(names)].map((name) => `${name}${Constants.mcp_delimiter}${key}`);
}

/**
 * A hook that fails asks in a chat, where the question says so. Here nobody would learn of it, so
 * the tool is denied.
 */
function denyFailures(rules: HookRegistry): HookRegistry {
  const registry = new HookRegistry();
  for (const matcher of rules.getMatchers('PreToolUse')) {
    const hooks = matcher.hooks.map(
      (hook): HookCallback<'PreToolUse'> =>
        async (input, signal) => {
          const output = await hook(input, signal);
          return output.reason === HOOK_FAILURE_REASON ? { ...output, decision: 'deny' } : output;
        },
    );
    registry.register('PreToolUse', { ...matcher, hooks });
  }
  return registry;
}

/**
 * The same rules as in a chat: the approval policy with its mode, the hooks beside it and those of
 * plugins. A tool whose arguments a hook would change is denied, because the person agreed to
 * others. So is one that a plugin would ask about, because its question cannot be shown here.
 */
export const checkTool: CheckTool = async ({ user, config }, request, signal) => {
  const names = spell(request);
  const aliases: MCPToolAlias[] = names.flatMap((name) =>
    names.filter((other) => other !== name).map((aliasName) => ({ name, aliasName })),
  );
  const policy = resolveToolApprovalPolicy({ endpoint: config.endpoints?.agents?.toolApproval });
  const wiring = buildHITLRunWiring(
    healToolApprovalPolicy(policy, aliases),
    { userId: user.id, tenantId: user.tenantId, appConfig: config },
    aliases,
  );
  const plugins = getPluginHookSource();
  if (!wiring && plugins?.hasHooks() !== true) {
    return 'allow';
  }
  const registry = wiring ? denyFailures(wiring.hooks) : new HookRegistry();
  plugins?.register({ registry, askDecisionSupported: false, context: { userId: user.id } });

  const answer = async (toolName: string): Promise<Answer> => {
    const input: PreToolUseHookInput = {
      hook_event_name: 'PreToolUse',
      runId: randomUUID(),
      toolName,
      toolInput: structuredClone(request.args),
      toolUseId: randomUUID(),
    };
    const result = await executeHooks({ registry, input, matchQuery: toolName, signal });
    if (
      result.updatedInput !== undefined ||
      result.preventContinuation === true ||
      result.hasHookFailures === true ||
      result.errors.length > 0
    ) {
      return 'deny';
    }
    return result.decision ?? (wiring ? 'deny' : 'allow');
  };
  const answers = await Promise.all(names.map(answer));
  if (answers.includes('deny')) return 'deny';
  return answers.includes('ask') ? 'ask' : 'allow';
};

/** A page cannot wait for a person, so a tool the rules would ask about does not run. */
export const approveTool: ApproveTool = async (...call) => (await checkTool(...call)) === 'allow';
