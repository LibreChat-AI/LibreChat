import { Constants, normalizeServerName, splitMCPToolKey } from 'librechat-data-provider';
import type { ReachableAgent } from './traversal';
import { collectReachableAgents } from './traversal';

interface McpToolDefinitionLike {
  name?: string;
  serverName?: string;
}

interface McpRegisteredToolLike {
  mcpRawServerName?: string;
}

export interface McpIdentityAgent extends ReachableAgent<McpIdentityAgent> {
  accessibleMcpServerNames?: readonly string[];
  historicalMcpServerNames?: readonly string[];
  toolDefinitions?: readonly McpToolDefinitionLike[];
  toolRegistry?: Iterable<readonly [string, unknown]> | Record<string, unknown>;
  mcpAvailableTools?: Record<string, Record<string, { function?: unknown } | undefined>>;
}

export interface PersistedMcpToolCall {
  name?: string;
  mcpServerName?: string;
  subagent_content?: PersistedMcpContentPart[];
}

export interface PersistedMcpContentPart {
  tool_call?: PersistedMcpToolCall;
}

export interface StampMcpServerIdentitiesParams {
  contentParts?: PersistedMcpContentPart[];
  roots: readonly (McpIdentityAgent | null | undefined)[];
}

export interface StampMcpServerIdentitiesOnMessagesParams<T = unknown> {
  messages?: Iterable<T> | null;
  roots: readonly (McpIdentityAgent | null | undefined)[];
  /**
   * Whether to preserve existing `mcpServerName` fields on incoming messages.
   * Keep `true` for server-stored history; pass `false` for caller-supplied
   * requests (such as OpenAI `/v1/chat/completions`) so untrusted callers
   * cannot spoof MCP server identity.
   */
  trustExisting?: boolean;
  /** Caller-declared tool names that must never be stamped as MCP tools. */
  excludeToolNames?: ReadonlySet<string>;
}

export interface McpServerNameResolveContext {
  toolRegistry?: {
    get?: (toolName: string) => McpRegisteredToolLike | undefined;
  };
  mcpAvailableTools?: Record<string, Record<string, { function?: unknown } | undefined>>;
}

export interface McpRunStepHandler {
  handle: (event: string, data: unknown, metadata?: unknown, ...rest: unknown[]) => unknown;
}

export interface McpRunStepRecorder {
  recorded: ReadonlyMap<string, string>;
  wrapRunStep: (handler?: McpRunStepHandler | null) => McpRunStepHandler;
}

export interface ResolveResponseMcpServerNamesParams {
  response: {
    output?: readonly { type?: string; call_id?: string; name?: string }[];
    tools?: readonly { type?: string; name?: string }[];
  };
  roots: readonly (McpIdentityAgent | null | undefined)[];
  liveServerNames?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface ResolveInputMcpServerNamesParams {
  content: unknown;
  roots: readonly (McpIdentityAgent | null | undefined)[];
  excludeToolNames?: ReadonlySet<string>;
}

interface ResolvableToolCall {
  id?: string;
  name?: string;
  mcpServerName?: string;
  function?: { name?: string };
  subagent_content?: PersistedMcpContentPart[];
}

function iterToolRegistry(
  registry: McpIdentityAgent['toolRegistry'],
): Iterable<readonly [string, unknown]> {
  if (registry == null || typeof registry !== 'object') {
    return [];
  }
  if (typeof (registry as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function') {
    return registry as Iterable<readonly [string, unknown]>;
  }
  return Object.entries(registry as Record<string, unknown>);
}

function buildMcpIdentityMaps(roots: readonly (McpIdentityAgent | null | undefined)[]): {
  serverByToolName: Map<string, string>;
  knownNames: string[];
} {
  const serverByToolName = new Map<string, string>();
  const boundaryNames = new Set<string>();
  for (const agent of collectReachableAgents(roots)) {
    for (const rawName of [
      ...(agent.accessibleMcpServerNames ?? []),
      ...(agent.historicalMcpServerNames ?? []),
    ]) {
      boundaryNames.add(rawName);
      boundaryNames.add(normalizeServerName(rawName));
    }
    for (const [serverName, tools] of Object.entries(agent.mcpAvailableTools ?? {})) {
      boundaryNames.add(serverName);
      boundaryNames.add(normalizeServerName(serverName));
      for (const [toolName, toolDef] of Object.entries(tools ?? {})) {
        if (toolDef?.function) {
          serverByToolName.set(toolName, serverName);
        }
      }
    }
    for (const definition of agent.toolDefinitions ?? []) {
      if (typeof definition.name === 'string' && typeof definition.serverName === 'string') {
        serverByToolName.set(definition.name, definition.serverName);
      }
    }
    for (const [name, tool] of iterToolRegistry(agent.toolRegistry)) {
      const rawServerName = (tool as McpRegisteredToolLike | null | undefined)?.mcpRawServerName;
      if (typeof rawServerName === 'string') {
        serverByToolName.set(name, rawServerName);
      }
    }
  }
  return { serverByToolName, knownNames: [...boundaryNames] };
}

function resolvePersistedServerName(
  name: string,
  existing: string | undefined,
  serverByToolName: Map<string, string>,
  knownNames: string[],
): string | undefined {
  let serverName = existing ?? serverByToolName.get(name);
  if (serverName == null && name.includes(Constants.mcp_delimiter)) {
    const [toolName, parsedServerName] = splitMCPToolKey(name, knownNames);
    if (toolName && parsedServerName) {
      serverName = parsedServerName;
    }
  }
  return typeof serverName === 'string' && serverName.length > 0
    ? normalizeServerName(serverName)
    : undefined;
}

/**
 * Stamps durable MCP server identities onto persisted native tool calls.
 *
 * Exact execution metadata wins. Tool registries, definitions, and catalogs
 * provide a server-owned fallback, followed by boundary-aware parsing for
 * legacy calls.
 */
export function stampMcpServerIdentities({
  contentParts,
  roots,
}: StampMcpServerIdentitiesParams): void {
  if (!Array.isArray(contentParts)) {
    return;
  }

  const { serverByToolName, knownNames } = buildMcpIdentityMaps(roots);
  const stampPart = (part: PersistedMcpContentPart): void => {
    const toolCall = part?.tool_call;
    if (!toolCall || typeof toolCall.name !== 'string') {
      return;
    }
    const serverName = resolvePersistedServerName(
      toolCall.name,
      toolCall.mcpServerName,
      serverByToolName,
      knownNames,
    );
    if (serverName != null) {
      toolCall.mcpServerName = serverName;
    }
    toolCall.subagent_content?.forEach(stampPart);
  };

  contentParts.forEach(stampPart);
}

/**
 * Stamps server-owned MCP identities onto message history used by
 * OpenAI-compatible and Responses runs without mutating inputs.
 *
 * Only authoritative server metadata (`toolRegistry`, `toolDefinitions`,
 * `mcpAvailableTools`) is used to assign missing identities; ambiguous
 * delimiter-bearing names without identity are never guessed, preserving
 * `buildRunToolSet`'s strict default.
 */
export function stampMcpServerIdentitiesOnMessages<T = unknown>({
  messages,
  roots,
  trustExisting = true,
  excludeToolNames,
}: StampMcpServerIdentitiesOnMessagesParams<T>): T[] {
  if (messages == null) {
    return [];
  }

  const { serverByToolName } = buildMcpIdentityMaps(roots);

  const mapToolCall = (value: unknown): unknown => {
    if (value == null || typeof value !== 'object') {
      return value;
    }
    const call = value as ResolvableToolCall & Record<string, unknown>;
    const name = call.name ?? call.function?.name;
    const excluded = typeof name === 'string' && excludeToolNames?.has(name) === true;

    let resolved: string | undefined;
    if (!excluded && typeof name === 'string') {
      const existing =
        trustExisting && typeof call.mcpServerName === 'string' && call.mcpServerName.length > 0
          ? call.mcpServerName
          : undefined;
      const raw = existing ?? serverByToolName.get(name);
      if (typeof raw === 'string' && raw.length > 0) {
        resolved = normalizeServerName(raw);
      }
    }

    const nested = Array.isArray(call.subagent_content)
      ? mapContentParts(call.subagent_content)
      : call.subagent_content;
    const nestedChanged = nested !== call.subagent_content;

    if (resolved == null) {
      if (!('mcpServerName' in call) && !nestedChanged) {
        return value;
      }
      const next: Record<string, unknown> = { ...call };
      delete next.mcpServerName;
      if (nestedChanged) {
        next.subagent_content = nested;
      }
      return next;
    }

    if (call.mcpServerName === resolved && !nestedChanged) {
      return value;
    }
    return {
      ...call,
      mcpServerName: resolved,
      ...(nestedChanged ? { subagent_content: nested } : {}),
    };
  };

  const mapContentParts = (parts: unknown[]): unknown[] => {
    let changed = false;
    const mapped = parts.map((part) => {
      if (part == null || typeof part !== 'object' || !('tool_call' in part)) {
        return part;
      }
      const record = part as { tool_call?: unknown } & Record<string, unknown>;
      const nextCall = mapToolCall(record.tool_call);
      if (nextCall === record.tool_call) {
        return part;
      }
      changed = true;
      return { ...record, tool_call: nextCall };
    });
    return changed ? mapped : parts;
  };

  const mapCallsArray = (calls: unknown[]): unknown[] => {
    let changed = false;
    const mapped = calls.map((entry) => {
      const next = mapToolCall(entry);
      if (next !== entry) {
        changed = true;
      }
      return next;
    });
    return changed ? mapped : calls;
  };

  const result: T[] = [];
  for (const value of messages) {
    if (value == null || typeof value !== 'object') {
      result.push(value);
      continue;
    }
    const message = value as {
      content?: unknown;
      tool_calls?: unknown;
      additional_kwargs?: { tool_calls?: unknown } & Record<string, unknown>;
    } & Record<string, unknown>;

    const nextContent = Array.isArray(message.content)
      ? mapContentParts(message.content)
      : message.content;
    const nextToolCalls = Array.isArray(message.tool_calls)
      ? mapCallsArray(message.tool_calls)
      : message.tool_calls;
    const nextAdditionalToolCalls = Array.isArray(message.additional_kwargs?.tool_calls)
      ? mapCallsArray(message.additional_kwargs.tool_calls)
      : message.additional_kwargs?.tool_calls;

    const contentChanged = nextContent !== message.content;
    const toolCallsChanged = nextToolCalls !== message.tool_calls;
    const additionalChanged = nextAdditionalToolCalls !== message.additional_kwargs?.tool_calls;

    if (!contentChanged && !toolCallsChanged && !additionalChanged) {
      result.push(value);
      continue;
    }

    result.push({
      ...message,
      ...(contentChanged ? { content: nextContent } : {}),
      ...(toolCallsChanged ? { tool_calls: nextToolCalls } : {}),
      ...(additionalChanged
        ? {
            additional_kwargs: {
              ...message.additional_kwargs,
              tool_calls: nextAdditionalToolCalls,
            },
          }
        : {}),
    } as T);
  }
  return result;
}

/**
 * Resolves an MCP server name from a per-agent tool context map, matching the
 * chat path lookup in `initialize.js` / `callbacks.js`.
 */
export function createMcpServerNameResolver(
  agentToolContexts: Map<string, McpServerNameResolveContext | undefined>,
): (toolName: string, agentId?: string) => string | undefined {
  return (toolName, agentId) => {
    if (typeof toolName !== 'string' || typeof agentId !== 'string') {
      return undefined;
    }
    const context = agentToolContexts.get(agentId);
    const registered = context?.toolRegistry?.get?.(toolName);
    if (typeof registered?.mcpRawServerName === 'string') {
      return normalizeServerName(registered.mcpRawServerName);
    }
    for (const [serverName, tools] of Object.entries(context?.mcpAvailableTools ?? {})) {
      if (tools?.[toolName]?.function) {
        return normalizeServerName(serverName);
      }
    }
    return undefined;
  };
}

/**
 * Stamps `mcpServerName` onto live run-step / subagent tool calls using a
 * host-resolved name callback (parity with `getDefaultHandlers` in callbacks).
 */
export function stampLiveMcpToolCallIdentities(
  toolCalls: Iterable<ResolvableToolCall | null | undefined> | null | undefined,
  resolveMcpServerName: ((toolName: string, agentId?: string) => string | undefined) | null,
  agentId?: string,
  recorded?: Map<string, string>,
): void {
  if (resolveMcpServerName == null || toolCalls == null) {
    return;
  }
  for (const toolCall of toolCalls) {
    if (toolCall == null) {
      continue;
    }
    const toolName = toolCall.name ?? toolCall.function?.name;
    if (typeof toolName !== 'string') {
      continue;
    }
    const serverName = resolveMcpServerName(toolName, agentId);
    if (serverName) {
      toolCall.mcpServerName = serverName;
      if (recorded && typeof toolCall.id === 'string' && toolCall.id.length > 0) {
        recorded.set(toolCall.id, serverName);
      }
    }
  }
}

/**
 * Wraps a Responses `on_run_step` handler to capture exact per-call MCP server
 * identities from `agentToolContexts` while keeping the public wire output clean.
 */
export function createMcpRunStepRecorder(
  agentToolContexts: Map<string, McpServerNameResolveContext | undefined>,
  defaultAgentId?: string,
): McpRunStepRecorder {
  const resolveMcpServerName = createMcpServerNameResolver(agentToolContexts);
  const recorded = new Map<string, string>();
  return {
    recorded,
    wrapRunStep: (handler) => ({
      handle: (event, data, metadata, ...rest) => {
        const stepData = data as {
          stepDetails?: { tool_calls?: Iterable<ResolvableToolCall | null | undefined> };
        } | null;
        const meta = metadata as { agent_id?: unknown; agentId?: unknown } | null | undefined;
        let agentId = defaultAgentId;
        if (typeof meta?.agent_id === 'string') {
          agentId = meta.agent_id;
        } else if (typeof meta?.agentId === 'string') {
          agentId = meta.agentId;
        }
        stampLiveMcpToolCallIdentities(
          stepData?.stepDetails?.tool_calls,
          resolveMcpServerName,
          agentId,
          recorded,
        );
        return typeof handler?.handle === 'function'
          ? handler.handle(event, data, metadata, ...rest)
          : undefined;
      },
    }),
  };
}

function readLiveServerName(
  liveServerNames: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  callId: string,
): string | undefined {
  if (!liveServerNames) {
    return undefined;
  }
  if (liveServerNames instanceof Map) {
    return liveServerNames.get(callId);
  }
  const value = (liveServerNames as Readonly<Record<string, string>>)[callId];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Resolves durable MCP server identities for server-executed `function_call`
 * items on a Responses API output, skipping caller-declared client tools.
 */
export function resolveResponseMcpServerNames({
  response,
  roots,
  liveServerNames,
}: ResolveResponseMcpServerNamesParams): Record<string, string> | undefined {
  const output = response.output;
  if (!Array.isArray(output) || output.length === 0) {
    return undefined;
  }
  const clientTools = new Set(
    response.tools?.flatMap((tool) =>
      tool.type === 'function' && typeof tool.name === 'string' ? [tool.name] : [],
    ),
  );
  const { serverByToolName, knownNames } = buildMcpIdentityMaps(roots);
  const resolved: Record<string, string> = {};
  for (const item of output) {
    if (
      item?.type !== 'function_call' ||
      typeof item.call_id !== 'string' ||
      item.call_id.length === 0 ||
      typeof item.name !== 'string' ||
      item.name.length === 0 ||
      clientTools.has(item.name)
    ) {
      continue;
    }
    const serverName = resolvePersistedServerName(
      item.name,
      readLiveServerName(liveServerNames, item.call_id),
      serverByToolName,
      knownNames,
    );
    if (serverName) {
      resolved[item.call_id] = serverName;
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Resolves server-owned MCP identities for replayed tool calls in Responses
 * input content without guessing ambiguous delimiter-bearing caller names.
 */
export function resolveInputMcpServerNames({
  content,
  roots,
  excludeToolNames,
}: ResolveInputMcpServerNamesParams): Record<string, string> | undefined {
  if (!Array.isArray(content) || content.length === 0) {
    return undefined;
  }
  const { serverByToolName } = buildMcpIdentityMaps(roots);
  const resolved: Record<string, string> = {};
  for (const part of content) {
    if (part == null || typeof part !== 'object' || !('tool_call' in part)) {
      continue;
    }
    const toolCall = (part as { tool_call?: { id?: unknown; name?: unknown } }).tool_call;
    if (
      !toolCall ||
      typeof toolCall.id !== 'string' ||
      toolCall.id.length === 0 ||
      typeof toolCall.name !== 'string' ||
      excludeToolNames?.has(toolCall.name) === true
    ) {
      continue;
    }
    const serverName = serverByToolName.get(toolCall.name);
    if (typeof serverName === 'string' && serverName.length > 0) {
      resolved[toolCall.id] = normalizeServerName(serverName);
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}
