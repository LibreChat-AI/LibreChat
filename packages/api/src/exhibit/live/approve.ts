import { randomUUID } from 'crypto';
import { HookRegistry, executeHooks } from '@librechat/agents';
import { Constants, normalizeServerName, stripServerNamePrefix } from 'librechat-data-provider';
import type { PreToolUseHookInput } from '@librechat/agents';
import type { MCPToolAlias } from '~/tools/classification';
import type { ArtifactCaller } from '../service';
import { healToolApprovalPolicy, resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { getPluginHookSource } from '~/agents/hooks/source';
import { buildHITLRunWiring } from '~/agents/hitl/runtime';

export interface ToolRequest {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Whether the deployment's rules let a tool run without anybody being asked. */
export type ApproveTool = (
  caller: ArtifactCaller,
  request: ToolRequest,
  signal: AbortSignal,
) => Promise<boolean>;

/** The names that rules can know a tool by: a chat leaves out a server's name at the beginning. */
function spell({ server, tool }: ToolRequest): string[] {
  const key = normalizeServerName(server);
  const names = [tool, stripServerNamePrefix(tool, key)];
  return [...new Set(names)].map((name) => `${name}${Constants.mcp_delimiter}${key}`);
}

/**
 * The same rules as in a chat: the approval policy with its mode, the hooks beside it and those of
 * plugins. A page cannot wait for a person, so a tool they would ask about does not run. Nor does
 * one whose arguments a hook would change, because the person agreed to others.
 */
export const approveTool: ApproveTool = async ({ user, config }, request, signal) => {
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
    return true;
  }
  const registry = wiring?.hooks ?? new HookRegistry();
  plugins?.register({ registry, askDecisionSupported: false, context: { userId: user.id } });

  const isApproved = async (toolName: string): Promise<boolean> => {
    const input: PreToolUseHookInput = {
      hook_event_name: 'PreToolUse',
      runId: randomUUID(),
      toolName,
      toolInput: structuredClone(request.args),
      toolUseId: randomUUID(),
    };
    const result = await executeHooks({ registry, input, matchQuery: toolName, signal });
    const isAllowed = wiring
      ? result.decision === 'allow'
      : result.decision === undefined || result.decision === 'allow';
    return (
      isAllowed &&
      result.updatedInput === undefined &&
      result.preventContinuation !== true &&
      result.hasHookFailures !== true &&
      result.errors.length === 0
    );
  };
  return (await Promise.all(names.map(isApproved))).every(Boolean);
};
