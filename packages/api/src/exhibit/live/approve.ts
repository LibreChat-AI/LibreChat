import { randomUUID } from 'crypto';
import { HookRegistry, executeHooks, Constants as AgentConstants } from '@librechat/agents';
import {
  Tools,
  Constants,
  stripAgentIdSuffix,
  normalizeServerName,
  stripServerNamePrefix,
} from 'librechat-data-provider';
import type { HookCallback, PreToolUseHookInput } from '@librechat/agents';
import type { ToolApprovalHookContext } from '~/agents/hitl/hooks';
import type { MCPToolAlias } from '~/tools/classification';
import type { ToolProfile } from '~/agents/hooks/portable';
import type { ArtifactCaller } from '../service';
import { healToolApprovalPolicy, resolveToolApprovalPolicy } from '~/agents/hitl/policy';
import { getPluginHookSource } from '~/agents/hooks/source';
import { buildHITLRunWiring } from '~/agents/hitl/runtime';
import { isShortNameTaken } from '~/mcp/apps/scope';

/**
 * Where the App or the artifact that calls a tool was made. `null` says that there is none. What is
 * left out is not known, or not for this person to learn.
 */
export interface ToolOrigin {
  agentId?: string | null;
  conversationId?: string | null;
}

export interface ToolRequest {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** All tools of the server. Without them a shorter name of the tool can only restrict it. */
  catalog?: readonly string[];
  origin?: ToolOrigin;
}

/** A program that a person starts by hand. */
const NOWHERE: ToolOrigin = { agentId: null, conversationId: null };

const listUnknown = ({
  agentId,
  conversationId,
}: ToolOrigin): NonNullable<ToolApprovalHookContext['unknown']> => [
  ...(agentId === undefined ? (['agent'] as const) : []),
  ...(conversationId === undefined ? (['conversation'] as const) : []),
];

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
          return output.failed === true ? { ...output, decision: 'deny' } : output;
        },
    );
    registry.register('PreToolUse', { ...matcher, hooks });
  }
  return registry;
}

/** One tool under each name that a rule can know it by, with the arguments it takes there. */
type NamedCall = Record<string, Record<string, unknown>>;

/**
 * The same rules as in a chat: the approval policy with its mode, the hooks beside it and those of
 * plugins. A tool whose arguments a hook would change is denied, because the person agreed to
 * others. So is one that a plugin would ask about, because its question cannot be shown here.
 */
async function checkCall(
  { user, config }: ArtifactCaller,
  {
    call,
    origin = NOWHERE,
    profile,
    restrictOnly = false,
  }: { call: NamedCall; origin?: ToolOrigin; profile?: ToolProfile; restrictOnly?: boolean },
  signal: AbortSignal,
): Promise<Answer> {
  const names = Object.keys(call);
  const aliases: MCPToolAlias[] = names.flatMap((name) =>
    names.filter((other) => other !== name).map((aliasName) => ({ name, aliasName })),
  );
  const configured = resolveToolApprovalPolicy({
    endpoint: config.endpoints?.agents?.toolApproval,
  });
  const policy =
    restrictOnly && configured?.enabled ? { ...configured, mode: 'bypass' as const } : configured;
  const wiring = buildHITLRunWiring(
    healToolApprovalPolicy(policy, aliases),
    {
      userId: user.id,
      tenantId: user.tenantId,
      appConfig: config,
      conversationId: origin.conversationId ?? undefined,
      unknown: listUnknown(origin),
    },
    aliases,
  );
  const plugins = getPluginHookSource();
  if (!wiring && plugins?.hasHooks() !== true) {
    return 'allow';
  }
  const registry = wiring ? denyFailures(wiring.hooks) : new HookRegistry();
  plugins?.register({
    registry,
    askDecisionSupported: false,
    context: { userId: user.id },
    /** No agent has this call. Only what it asks for is judged here, never what came of it. */
    profiler: { pending: () => profile, completed: () => undefined },
  });

  const answer = async (toolName: string): Promise<Answer> => {
    const input: PreToolUseHookInput = {
      hook_event_name: 'PreToolUse',
      runId: randomUUID(),
      threadId: origin.conversationId ?? undefined,
      executingAgentId: origin.agentId ?? undefined,
      toolName,
      toolInput: structuredClone(call[toolName]),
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
}

/** The saved agent, also where several copies of it answer, and no chat before it has an id. */
const readOrigin = ({ agentId, conversationId }: ToolOrigin = {}): ToolOrigin => ({
  agentId: agentId && stripAgentIdSuffix(agentId),
  conversationId: conversationId === Constants.NEW_CONVO ? undefined : conversationId,
});

/**
 * What the rules say of a tool of a server. A name that a chat shows it under counts like its own.
 * While that is not known, or when the name belongs to another tool, it can only restrict.
 */
export const checkTool: CheckTool = async (caller, request, signal) => {
  const origin = readOrigin(request.origin);
  const server = normalizeServerName(request.server);
  const name = `${request.tool}${Constants.mcp_delimiter}${server}`;
  const short = stripServerNamePrefix(request.tool, server);
  const profile: ToolProfile = {
    name: 'mcp',
    input: { name: request.tool, arguments: request.args },
  };
  const alternate = `${short}${Constants.mcp_delimiter}${server}`;
  if (request.catalog && !isShortNameTaken(request, request.catalog)) {
    const call = { [name]: request.args, [alternate]: request.args };
    return checkCall(caller, { call, origin, profile }, signal);
  }
  const actual = checkCall(caller, { call: { [name]: request.args }, origin, profile }, signal);
  if (short === request.tool) return actual;

  const answers = await Promise.all([
    actual,
    checkCall(
      caller,
      { call: { [alternate]: request.args }, origin, profile, restrictOnly: true },
      signal,
    ),
  ]);
  if (answers.includes('deny')) return 'deny';
  return answers.includes('ask') ? 'ask' : 'allow';
};

/** What the rules say of a program that a person starts by hand. A run may know its tool as Bash. */
export const checkProgram = (
  caller: ArtifactCaller,
  { lang, code }: { lang?: unknown; code?: unknown },
  signal: AbortSignal,
): Promise<Answer> =>
  checkCall(
    caller,
    {
      call: { [Tools.execute_code]: { lang, code }, [AgentConstants.BASH_TOOL]: { command: code } },
      ...(lang === 'bash' &&
        typeof code === 'string' && { profile: { name: 'shell', input: { command: code } } }),
    },
    signal,
  );

/** A page cannot wait for a person, so a tool the rules would ask about does not run. */
export const approveTool: ApproveTool = async (...call) => (await checkTool(...call)) === 'allow';
