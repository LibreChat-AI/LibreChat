import { getTenantId } from '@librechat/data-schemas';
import { Constants as AgentConstants } from '@librechat/agents';
import { Time, Constants, normalizeServerName, splitMCPToolKey } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AgentToolOptions } from 'librechat-data-provider';
import type { PendingOAuthStart, ReplayablePendingMCPOAuthStartOptions } from './oauth/pending';
import type { OAuthEventTransport, OAuthPromptCall, OAuthPromptReader } from './oauth/events';
import type { MCPLoad, MCPUnloaded } from '~/agents/authority/readiness';
import type { MCPToolApprovalMetadata } from '~/agents/hitl/metadata';
import type { LCAvailableTools, OAuthStartHandler } from './types';
import type { MCPToolAlias } from '~/tools/classification';
import type { FlowState } from '~/flow/types';
import { createMCPInitializationOAuthPrompts, canPublishOAuthPrompt } from './oauth/events';
import { getReplayablePendingMCPOAuthStart } from './oauth/pending';
import { isScheduleFireRequest } from '~/schedules/trigger';
import { readMCPLoad } from '~/agents/authority/readiness';
import { guardUnattendedOAuth } from './oauth/unattended';
import { getSafeErrorMetadata } from '~/utils/errors';
import { MCPOAuthHandler } from './oauth/handler';
import { ISSUER_MISMATCH } from './oauth/issuer';
import { isFlowCancelled } from '~/flow/manager';
import { detachOnAbort } from '~/utils/promises';
import { isMCPAllPlaceholder } from './utils';

/** How a sign-in the model asked for ended. Each has one fixed sentence. */
export type MCPSignInOutcome =
  | 'signed_in'
  | 'declined'
  | 'timed_out'
  | 'stopped'
  | 'failed'
  | 'unattended';

/** The tool call a sign-in is made for: its prompt is shown with that call. */
export interface MCPSignInCall extends OAuthPromptCall {
  signal?: AbortSignal;
}

export interface MCPSignInResult {
  content: string;
  /** The server's tools, for the agent whose call signed in. */
  toolAdditions?: LCTool[];
}

/** One server's selected tools, loaded again after its sign-in. */
export interface MCPSignInReload {
  toolDefinitions: LCTool[];
  toolRegistry: LCToolRegistry;
  mcpToolAliases?: readonly MCPToolAlias[];
}

export interface MCPToolsAdded {
  toolDefinitions: readonly LCTool[];
  mcpToolAliases: readonly MCPToolAlias[];
}

/** A server an agent goes without because its user has to sign in. */
export interface MCPSignIn {
  serverName: string;
  /** Present when someone can follow a prompt during this run. */
  attended?: {
    signIn: (call: MCPSignInCall) => Promise<MCPSignInOutcome>;
    reload: () => Promise<MCPSignInReload>;
  };
}

/** What runs when the model calls a sign-in tool. Never leaves the process. */
export interface MCPSignInRunner {
  /** The tool keys a sign-in may give the agent, or options are set for. None when unattended. */
  reachable: readonly string[];
  run: (call: MCPSignInCall) => Promise<MCPSignInResult>;
  /** Told of the tools a sign-in gave the agent, before the model can call them. */
  onAdded: (listener: (added: MCPToolsAdded) => void) => void;
}

const runnerKey: unique symbol = Symbol('mcpSignIn');

/**
 * A server's own tool may be called `sign_in` too, so a sign-in tool is known by its runner and
 * never by its name. Object spreads keep the runner; JSON and provider payloads cannot carry it.
 */
interface SignInTool {
  name?: string;
  [runnerKey]?: MCPSignInRunner;
}

export function getMCPSignInRunner(tool: SignInTool | undefined): MCPSignInRunner | undefined {
  return tool?.[runnerKey];
}

const OAUTH_FLOW = 'mcp_oauth';

/** Names listed in a result; a server can offer hundreds, and the model has their definitions. */
const MAX_LISTED_TOOLS = 30;

const unattendedText = (server: string): string =>
  `The "${server}" MCP server is attached to you, but it needs the user to sign in and nobody can do that during this run. Its tools are not available. If the task needs them, say so in your answer.`;

const attendedText = (server: string): string =>
  `The "${server}" MCP server is attached to you, but the user has not signed in to it, so its tools are not listed. Calling this interrupts the user with a sign-in request; once they have signed in, the server's tools become available. Call it when the user asks for something stored in that server or asks for a change there. Do not call it for writing, planning or questions you can answer from the conversation, your own knowledge or your other tools, even if the server could add to the answer.`;

const FAILURE_TEXT: Record<Exclude<MCPSignInOutcome, 'signed_in'>, (server: string) => string> = {
  declined: (server) =>
    `The user declined to sign in to "${server}". Its tools are not available. Continue without them.`,
  timed_out: (server) =>
    `The user did not finish signing in to "${server}" in time. Its tools are not available. Continue without them.`,
  stopped: (server) =>
    `LibreChat stopped the sign-in to "${server}" because it could not confirm the provider that answered. Trying again will not help: an administrator has to check the sign-in settings of this server. Its tools are not available. Continue without them.`,
  failed: (server) =>
    `Signing in to "${server}" did not work. Its tools are not available. Continue without them.`,
  unattended: unattendedText,
};

const nextMessageText = (server: string): string =>
  `Signed in to "${server}". Its tools become available with the user's next message.`;

const unloadedText = (server: string): string =>
  `Signed in to "${server}", but its tools could not be loaded. Continue without them.`;

function signedInText(server: string, tools: readonly LCTool[]): string {
  if (tools.length === 0) {
    return `Signed in to "${server}", but it does not offer any of the tools selected for you.`;
  }
  const listed = tools.slice(0, MAX_LISTED_TOOLS).map(({ name }) => name);
  const rest = tools.length - listed.length;
  const names = `${listed.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
  return tools.every((tool) => tool.defer_loading === true)
    ? `Signed in to "${server}". Use ${AgentConstants.TOOL_SEARCH} to load its tools: ${names}.`
    : `Signed in to "${server}". Its tools are now available: ${names}.`;
}

/**
 * `sign_in_mcp_<server>`, or a longer name when the agent may hold the server's own `sign_in`:
 * it selected that tool, or every tool of a server whose list nobody has seen yet.
 */
function signInToolName(
  server: string,
  selected: readonly string[],
  taken: { has: (name: string) => boolean },
): string {
  const suffix = `${Constants.mcp_delimiter}${normalizeServerName(server)}`;
  const name = `sign_in${suffix}`;
  const every = selectMCPServerTools(selected, server).some(isMCPAllPlaceholder);
  return every || taken.has(name) ? `sign_in_to_server${suffix}` : name;
}

/** The agent's selected tool keys that belong to one server, under either spelling of its name. */
export function selectMCPServerTools(
  tools: readonly string[],
  serverName: string,
  knownServerNames: readonly string[] = [serverName, normalizeServerName(serverName)],
): string[] {
  const server = normalizeServerName(serverName);
  return tools.filter((tool) => {
    if (!tool.includes(Constants.mcp_delimiter)) return false;
    const [, parsed] = splitMCPToolKey(tool, knownServerNames);
    return parsed != null && normalizeServerName(parsed) === server;
  });
}

/** The part of an OAuth flow's shared record that says how it ended. */
interface SignInFlow extends Pick<FlowState, 'cancel' | 'callbackClaimed'> {
  status: string;
  createdAt: number;
  completedAt?: number;
  error?: string;
}

interface SignInFlows {
  getFlowState: (flowId: string, type: string) => Promise<SignInFlow | null | undefined>;
}

/** The provider's answer when its user says no, and the app's own cancel button. */
const DECLINED = /access_denied|user cancell?ed/i;
const EXPIRED = /timed? ?out|expired/i;

const isDeclined = (flow: SignInFlow | null | undefined): boolean =>
  isFlowCancelled(flow) || (flow?.status === 'FAILED' && DECLINED.test(flow.error ?? ''));

/** How an attempt the user did not complete ended, as far as its record says so. */
function readAnswer(
  flow: SignInFlow | null | undefined,
): 'declined' | 'timed_out' | 'stopped' | undefined {
  if (isDeclined(flow)) return 'declined';
  if (flow?.status === 'FAILED' && flow.error === ISSUER_MISMATCH) return 'stopped';
  /** Still waiting: nobody came back to it. */
  if (flow?.status === 'PENDING') return 'timed_out';
  return flow?.status === 'FAILED' && EXPIRED.test(flow.error ?? '') ? 'timed_out' : undefined;
}

/**
 * Why a sign-in did not complete, from the flow record every replica shares: the provider's
 * callback may have been received by another process, and only its record says what came back.
 */
async function readFailure(
  flows: SignInFlows,
  flowId: string,
  /** When the flow that had already failed before this sign-in was started. */
  failedBefore: number | undefined,
): Promise<'declined' | 'timed_out' | 'stopped' | 'failed'> {
  const flow = await flows.getFlowState(flowId, OAUTH_FLOW);
  /** Its record ran out: nobody came back to it. */
  if (!flow) return 'timed_out';
  /** A failure kept from an earlier sign-in says nothing about this one. */
  if (flow.status === 'FAILED' && flow.createdAt === failedBefore) return 'failed';
  return readAnswer(flow) ?? 'failed';
}

export interface MCPSignInConnection {
  signal: AbortSignal;
  oauthStart: OAuthStartHandler;
  oauthEnd: () => Promise<void>;
}

export interface CreateMCPSignInsParams {
  /** Servers the agent's load ended without because they need a sign-in. */
  servers: readonly string[];
  /** Whether someone can follow a prompt during this run. */
  attended: boolean;
  /** Of the servers, those whose sign-in is one this app can ask for. */
  oauthServers: ReadonlySet<string>;
  /** Servers whose sign-in was already asked for when the turn started. */
  prompted: ReadonlySet<string>;
  /** The run's request context: agents of one run share each server's sign-in. */
  context: object | null | undefined;
  userId: string;
  tenantId?: string;
  flowManager: SignInFlows;
  transport: OAuthEventTransport;
  /** A sign-in already under way for the server, whose page the user can still use. */
  findPending: (serverName: string) => Promise<PendingOAuthStart | undefined>;
  /** Connects to the server, waiting for the user to sign in if it has to. */
  connect: (
    serverName: string,
    connection: MCPSignInConnection,
  ) => Promise<{ success?: boolean; oauthRequired?: boolean } | null | undefined>;
  /** Loads the agent's selected tools of one server it is now connected to. */
  reload: (serverName: string) => Promise<MCPSignInReload>;
}

/** Sign-ins already asked for, by run, then server. */
const asked = new WeakMap<object, Map<string, Promise<MCPSignInOutcome>>>();

/**
 * The sign-ins one agent can ask for. A run asks for each server once: agents and parallel calls
 * share the prompt, and a later call gets the same answer. The wait itself is the existing
 * OAuth flow, whose state every replica shares.
 */
export function createMCPSignIns({
  servers,
  attended,
  oauthServers,
  prompted,
  context,
  userId,
  tenantId,
  flowManager,
  transport,
  findPending,
  connect,
  reload,
}: CreateMCPSignInsParams): MCPSignIn[] {
  if (!attended) return unattendedMCPSignIns(servers);
  const shared = (context && asked.get(context)) ?? new Map<string, Promise<MCPSignInOutcome>>();
  if (context) asked.set(context, shared);

  const readFlow = (serverName: string) =>
    flowManager.getFlowState(
      MCPOAuthHandler.generateFlowId(userId, serverName, tenantId),
      OAUTH_FLOW,
    );
  /** Read as the load ends: in a long turn the record can run out before the model calls. */
  const answers = new Map<string, Promise<ReturnType<typeof readAnswer>>>();
  for (const serverName of servers) {
    if (!prompted.has(serverName)) continue;
    answers.set(
      serverName,
      readFlow(serverName).then(readAnswer, () => undefined),
    );
  }

  const ask = async (serverName: string, call: MCPSignInCall): Promise<MCPSignInOutcome> => {
    const flowId = MCPOAuthHandler.generateFlowId(userId, serverName, tenantId);
    const [answer, before] = await Promise.all([answers.get(serverName), readFlow(serverName)]);
    /**
     * The user was asked when the turn started and said no, or did not answer. Asking again would
     * nag, and wait as long again. Once they have signed in after all, connecting asks nothing.
     */
    if (answer && before?.status !== 'COMPLETED') return answer;
    const failedBefore = before?.status === 'FAILED' ? before.createdAt : undefined;
    const guard = guardUnattendedOAuth(call.signal);
    const prompt = createMCPInitializationOAuthPrompts({ ...transport, userId, call }).forServer(
      serverName,
    );
    let shown = false;
    let refused = false;
    /** The turn may have ended, as under a detached subagent: then the prompt has no reader. */
    const oauthStart: OAuthStartHandler = async (authURL, options) => {
      try {
        await prompt.start(authURL, options);
        shown = true;
      } catch (error) {
        refused = true;
        guard.leave();
        throw error;
      }
    };
    try {
      const result = await prompt.run(async () => {
        const pending = await findPending(serverName);
        if (pending) await oauthStart(pending.authURL, pending.options);
        return connect(serverName, { signal: guard.signal, oauthStart, oauthEnd: prompt.end });
      });
      if (result?.success === true && result.oauthRequired !== true) return 'signed_in';
    } catch (error) {
      if (!refused && !call.signal?.aborted)
        transport.logger?.warn('[MCP OAuth] Sign-in tool failed', getSafeErrorMetadata(error));
    }
    call.signal?.throwIfAborted();
    if (refused) return 'unattended';
    return shown ? readFailure(flowManager, flowId, failedBefore) : 'failed';
  };

  const signIn = async (serverName: string, call: MCPSignInCall): Promise<MCPSignInOutcome> => {
    for (;;) {
      const others = shared.get(serverName);
      if (!others) {
        const outcome = ask(serverName, call);
        shared.set(serverName, outcome);
        try {
          return await outcome;
        } catch (error) {
          /** A call that was stopped got no answer: a later one may ask. */
          shared.delete(serverName);
          throw error;
        }
      }
      try {
        return await detachOnAbort(others, call.signal);
      } catch {
        /** Only the call that asked was stopped, so this one asks instead. */
        call.signal?.throwIfAborted();
      }
    }
  };

  return servers.map((serverName) => ({
    serverName,
    ...(oauthServers.has(serverName) && {
      attended: {
        signIn: (call: MCPSignInCall) => signIn(serverName, call),
        reload: () => reload(serverName),
      },
    }),
  }));
}

/** What a reconnect that waits for the user's sign-in adds to the caller's own options. */
export interface MCPSignInReconnect extends MCPSignInConnection {
  serverName: string;
  returnOnOAuth: false;
  connectionTimeout: number;
}

/**
 * Connects to a server, waiting for the user to sign in to it when it has to. A sign-in can end
 * before the wait for it begins, and storing it makes a connection outdated that is being opened.
 * Either fails an attempt although the user has signed in, so such an attempt is made once more.
 */
export function createMCPSignInConnect<
  Options extends { user: { id: string }; flowManager: SignInFlows },
  Result extends { availableTools?: LCAvailableTools | null },
>({
  reinit,
  options,
  remember,
}: {
  reinit: (input: Options & MCPSignInReconnect) => Promise<Result | null | undefined>;
  options: Options;
  /** Keeps the tools the connection lists, for the load that follows. */
  remember: (serverName: string, tools: LCAvailableTools | null | undefined) => void;
}): (serverName: string, connection: MCPSignInConnection) => Promise<Result | null | undefined> {
  const { user, flowManager } = options;
  const signedInSince = async (serverName: string, started: number): Promise<boolean> => {
    const flowId = MCPOAuthHandler.generateFlowId(user.id, serverName, getTenantId());
    const flow = await flowManager.getFlowState(flowId, OAUTH_FLOW).catch(() => null);
    return flow?.status === 'COMPLETED' && (flow.completedAt ?? 0) >= started;
  };
  return async (serverName, { signal, oauthStart, oauthEnd }) => {
    const connect = () =>
      reinit({
        ...options,
        signal,
        serverName,
        oauthStart,
        oauthEnd,
        returnOnOAuth: false,
        connectionTimeout: Time.TWO_MINUTES,
      });
    const started = Date.now();
    let result = await connect();
    if (!result?.availableTools && !signal.aborted && (await signedInSince(serverName, started)))
      result = await connect();
    remember(serverName, result?.availableTools);
    return result;
  };
}

export interface EndMCPSignInLoadParams
  extends Omit<
    CreateMCPSignInsParams,
    'servers' | 'oauthServers' | 'findPending' | 'reload' | 'flowManager'
  > {
  load: Pick<MCPLoad, 'end'>;
  agentId: string | undefined;
  /** Servers the load ended without, whatever the reason. */
  unloaded: readonly MCPUnloaded[] | undefined;
  /** Servers whose sign-in was left for the agent to ask for. */
  signInOnCall: ReadonlySet<string>;
  /** The tool keys the load was asked for. */
  tools: readonly string[];
  /** Server names those keys may use, in either spelling. */
  serverNames: readonly string[];
  loadDefinitions: (tools: string[]) => Promise<MCPSignInReload>;
  approval: Pick<MCPToolApprovalMetadata, 'attach'>;
  flowManager: SignInFlows & NonNullable<ReplayablePendingMCPOAuthStartOptions['flowManager']>;
}

/** Ends an agent's tool load, and gives the sign-ins for the servers it goes without. */
export function endMCPSignInLoad({
  load,
  agentId,
  unloaded = [],
  signInOnCall,
  tools,
  serverNames,
  loadDefinitions,
  approval,
  ...params
}: EndMCPSignInLoadParams): MCPSignIn[] {
  const { context, flowManager, prompted, userId } = params;
  const oauthServers = new Set([...prompted, ...signInOnCall]);
  load.end(agentId, unloaded, oauthServers);
  return createMCPSignIns({
    ...params,
    oauthServers,
    servers: listMCPSignInServers(context, agentId),
    findPending: (serverName) =>
      getReplayablePendingMCPOAuthStart({ flowManager, userId, serverName }),
    reload: async (serverName) => {
      const loaded = await loadDefinitions(selectMCPServerTools(tools, serverName, serverNames));
      approval.attach(loaded.toolDefinitions);
      return loaded;
    },
  });
}

/** Whether an agent that expects MCP tools has none, nor a sign-in that could bring them. */
export function lacksExpectedMCPTools({
  expected,
  resolved,
  signIns,
}: {
  expected: boolean;
  resolved: number | undefined;
  signIns: readonly MCPSignIn[];
}): boolean {
  return expected && resolved === 0 && !signIns.some((signIn) => signIn.attended);
}

/** The same servers for a run nobody is following: the model is told, and nothing is asked. */
export function unattendedMCPSignIns(servers: readonly string[]): MCPSignIn[] {
  return servers.map((serverName) => ({ serverName }));
}

export interface RegisterMCPSignInToolsParams {
  signIns: readonly MCPSignIn[];
  toolDefinitions: LCTool[] | undefined;
  toolRegistry: LCToolRegistry | undefined;
  /** The agent's selected tool keys, which may include a server's own `sign_in`. */
  selected?: readonly string[];
  toolOptions?: AgentToolOptions;
  /** Marks added tools deferred as the agent's other tools were. */
  defer?: (added: MCPSignInReload) => MCPSignInReload;
  /** Fits added tools to what the agent's model accepts. Execution keeps the original schemas. */
  limit?: (definitions: LCTool[]) => LCTool[];
  /** False for an agent runtime whose list of tools is fixed when its run starts. */
  canAddTools?: boolean;
}

/**
 * Adds one sign-in tool per server to an agent's definitions, after every other. Without any
 * the agent's definitions are returned untouched.
 *
 * Tools a sign-in gives the agent are put on its live registry, which the tool executor
 * reads, and returned as additions for the running agent. They take no intent label and never
 * run in the background: both are settled when the agent is initialized, for the whole run.
 */
export function registerMCPSignInTools({
  signIns,
  toolDefinitions,
  toolRegistry,
  selected = [],
  toolOptions,
  defer = (added) => added,
  limit = (definitions) => definitions,
  canAddTools = true,
}: RegisterMCPSignInToolsParams): {
  toolDefinitions: LCTool[] | undefined;
  toolRegistry: LCToolRegistry | undefined;
} {
  if (signIns.length === 0) return { toolDefinitions, toolRegistry };
  const registry: LCToolRegistry =
    toolRegistry ?? new Map((toolDefinitions ?? []).map((tool) => [tool.name, tool]));
  const taken = new Set([...selected, ...(toolDefinitions ?? []).map(({ name }) => name)]);
  const tools = signIns.map(({ serverName, attended }): LCTool => {
    const listeners: Array<(added: MCPToolsAdded) => void> = [];
    const load = async (): Promise<MCPSignInResult> => {
      if (!attended) return { content: unattendedText(serverName) };
      if (!canAddTools) return { content: nextMessageText(serverName) };
      const loaded = defer(await attended.reload());
      const toolAdditions = loaded.toolDefinitions.filter(({ name }) => !registry.has(name));
      for (const tool of toolAdditions) {
        registry.set(tool.name, loaded.toolRegistry.get(tool.name) ?? tool);
      }
      const names = new Set(toolAdditions.map(({ name }) => name));
      const added: MCPToolsAdded = {
        toolDefinitions: toolAdditions,
        mcpToolAliases: (loaded.mcpToolAliases ?? []).filter(({ name }) => names.has(name)),
      };
      for (const listener of listeners) listener(added);
      const own = toolAdditions.filter((tool) => tool.serverName != null);
      return { content: signedInText(serverName, own), toolAdditions: limit(toolAdditions) };
    };
    let loaded: Promise<MCPSignInResult> | undefined;
    const runner: MCPSignInRunner = {
      reachable: attended
        ? selectMCPServerTools([...selected, ...Object.keys(toolOptions ?? {})], serverName)
        : [],
      onAdded: (listener) => listeners.push(listener),
      run: async (call) => {
        const outcome = attended ? await attended.signIn(call) : 'unattended';
        if (outcome !== 'signed_in') return { content: FAILURE_TEXT[outcome](serverName) };
        loaded ??= load().catch(() => ({ content: unloadedText(serverName) }));
        return loaded;
      },
    };
    const tool: LCTool & SignInTool = {
      name: signInToolName(serverName, selected, taken),
      description: attended ? attendedText(serverName) : unattendedText(serverName),
      parameters: { type: 'object', properties: {} },
      allowed_callers: ['direct'],
      toolType: 'mcp',
      serverName,
      [runnerKey]: runner,
    };
    registry.set(tool.name, tool);
    return tool;
  });
  return { toolDefinitions: [...(toolDefinitions ?? []), ...tools], toolRegistry: registry };
}

/**
 * Whether someone can follow a sign-in prompt while this run goes on. A schedule's occurrence
 * has a stream its owner can open, but nobody is watching it.
 */
export function canSignInDuringRun({
  req,
  ...reader
}: OAuthPromptReader & { req: Parameters<typeof isScheduleFireRequest>[0] }): boolean {
  return canPublishOAuthPrompt(reader) && !isScheduleFireRequest(req);
}

/** The servers of an agent's load that were left out because their user has to sign in. */
export function listMCPSignInServers(
  context: object | null | undefined,
  agentId: string | undefined,
): string[] {
  return readMCPLoad(context)
    .filter((item) => item.agentId === agentId && item.status === 'mcp_reauth_required')
    .map((item) => item.server);
}

/**
 * Takes the sign-in tools out of a batch the tool loader is about to resolve: they are not tools
 * of the server, and asking the loader for one would try to connect to it.
 */
export function splitMCPSignInTools(
  toolNames: readonly string[],
  toolRegistry: ReadonlyMap<string, LCTool> | undefined,
): { toolNames: string[]; mcpSignIns?: ReadonlyMap<string, MCPSignInRunner> } {
  const signIns = new Map<string, MCPSignInRunner>();
  const rest = toolNames.filter((name) => {
    const runner = getMCPSignInRunner(toolRegistry?.get(name));
    if (runner) signIns.set(name, runner);
    return runner == null;
  });
  return { toolNames: rest, ...(signIns.size > 0 && { mcpSignIns: signIns }) };
}
