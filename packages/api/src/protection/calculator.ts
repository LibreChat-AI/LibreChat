import { randomUUID } from 'node:crypto';
import { isReservedTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  CalculatorToolName,
  Providers,
  ToolResultProtectionError,
  TOOL_RESULT_PROTECTION_VERSION,
} from '@librechat/agents';
import {
  decideDestinationWrite,
  destinationPolicyVersion,
  DEFAULT_PII_REDACTION_MAX_CHARACTERS,
  toolTextProtectionSchema,
} from 'librechat-data-provider';
import type {
  AgentInputs,
  CallerCapabilityProjectionSnapshot,
  SubagentExecutionContext,
  EventHandler,
  ToolCallRequest,
  ToolExecuteBatchRequest,
  ToolResultProtection,
} from '@librechat/agents';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { DestinationWrite, TCustomConfig } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { MCPSignInRunner } from '~/mcp/signin';
import type { ServerRequest } from '~/types';
import { createPatternContentInspector } from './detectors/pattern';
import { BoundedCalculator } from '~/tools/calculator';
import { runOutsideTracing } from '~/utils/tracing';

type Policy = NonNullable<NonNullable<TCustomConfig['outputProtection']>['toolText']>;
type Compiled = {
  timeoutMs: number;
  maxCharacters: number;
  detector: ReturnType<typeof createPatternContentInspector>;
};
const compiled = new WeakMap<Policy, Compiled>();

type Authority = {
  runId: string;
  tenantId?: string;
  resolveActiveTenant: () => string | undefined;
};

function compile(config: Policy): Compiled {
  const previous = compiled.get(config);
  if (previous != null) return previous;
  const parsed = toolTextProtectionSchema.safeParse(config);
  if (!parsed.success) throw new ToolResultProtectionError('incompatible');
  const { timeoutMs, maxCharacters = DEFAULT_PII_REDACTION_MAX_CHARACTERS } = parsed.data;
  try {
    const policy = {
      timeoutMs,
      maxCharacters,
      detector: createPatternContentInspector(parsed.data, { linearTime: true }),
    };
    compiled.set(config, policy);
    return policy;
  } catch {
    throw new ToolResultProtectionError('unavailable');
  }
}

export function createCalculatorProtection(
  config: Policy,
  { runId, tenantId, resolveActiveTenant }: Authority,
): ToolResultProtection {
  if (TOOL_RESULT_PROTECTION_VERSION !== 1) throw new ToolResultProtectionError('incompatible');
  if (tenantId === SYSTEM_TENANT_ID || isReservedTenantId(tenantId)) {
    throw new ToolResultProtectionError('blocked');
  }
  const { detector, timeoutMs, maxCharacters } = compile(config);
  // The SDK budgets both copies of the text and its inspection bookkeeping.
  const maxAttemptBytes = maxCharacters * 16 + 65_536;
  return {
    version: 1,
    toolNames: [CalculatorToolName],
    timeoutMs,
    maxAttemptBytes,
    maxBufferedBytes: Math.max(8_388_608, maxAttemptBytes),
    classify: (text) =>
      /^[[{<]/u.test(text.trimStart()) || /[`\p{Cc}]/u.test(text) ? 'unsupported' : 'prose',
    inspect({ content, target, signal, toolName, toolCallId }) {
      if (signal.aborted) return { version: 1, ok: false, error: { code: 'cancelled' } };
      if (
        toolName !== CalculatorToolName ||
        !toolCallId ||
        content === '' ||
        target.outcome !== 'success'
      ) {
        return { version: 1, ok: false, error: { code: 'unsupported' } };
      }
      if (content.length > maxCharacters) {
        return { version: 1, ok: false, error: { code: 'overflow' } };
      }
      const finding = detector.inspectFragment({
        ...target,
        id: 'calculator.output',
        path: '/output',
        format: 'plain',
        treatment: 'inspect_only',
        text: content,
      });
      if (finding != null) return { version: 1, ok: false, error: { code: 'blocked' } };
      if (signal.aborted) return { version: 1, ok: false, error: { code: 'cancelled' } };
      const current = resolveActiveTenant();
      if (current === SYSTEM_TENANT_ID || isReservedTenantId(current)) {
        return { version: 1, ok: false, error: { code: 'blocked' } };
      }
      // The evidence belongs to this inspection, not a reusable tool-call ID.
      const binding = { tenantId: tenantId || '_', scopeId: runId, writeId: randomUUID() };
      const write: DestinationWrite = {
        destination: 'tool_result',
        scope: 'run',
        source: 'tool_result',
        payload: 'canonical_text',
        binding,
      };
      const decision = decideDestinationWrite(write, {
        ...write,
        binding: { ...binding, tenantId: current || '_' },
        version: destinationPolicyVersion,
        proof: 'clean',
      });
      return decision.ok
        ? { version: 1, ok: true, value: { content, replacements: 0, categories: [] } }
        : { version: 1, ok: false, error: { code: 'blocked' } };
    },
  };
}

function isTextOnly(content: BaseMessage['content']): boolean {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content) || content.length === 0) return false;
  for (const part of content) {
    if (
      part == null ||
      typeof part !== 'object' ||
      part.type !== 'text' ||
      typeof part.text !== 'string' ||
      Object.keys(part).some((key) => key !== 'type' && key !== 'text')
    ) {
      return false;
    }
  }
  return true;
}

export function assertCalculatorSurface(
  agent: AgentInputs,
  messages?: readonly BaseMessage[],
): void {
  const options = agent.clientOptions;
  const definition = agent.toolDefinitions?.[0];
  const entry = agent.toolRegistry?.get(CalculatorToolName);
  if (
    agent.provider !== Providers.OPENAI ||
    options == null ||
    ('useResponsesApi' in options && options.useResponsesApi === true) ||
    ('fallbacks' in options && Array.isArray(options.fallbacks) && options.fallbacks.length > 0) ||
    messages?.length !== 1 ||
    messages[0]._getType() !== 'human' ||
    !isTextOnly(messages[0].content) ||
    agent.tools?.length ||
    agent.graphTools?.length ||
    agent.subagentConfigs?.length ||
    agent.toolDefinitions?.length !== 1 ||
    definition?.name !== CalculatorToolName ||
    definition.defer_loading === true ||
    agent.toolRegistry?.size !== 1 ||
    entry?.name !== CalculatorToolName ||
    entry.serverName != null ||
    entry.toolType !== 'builtin' ||
    entry.defer_loading === true ||
    entry.allowed_callers?.some((caller) => caller !== 'direct')
  ) {
    throw new ToolResultProtectionError('unsupported');
  }
}

/** The exact built-in's body does not enter LangChain's raw tool-end callback path. */
async function invokeProtectedCalculator(tool: unknown, input: string): Promise<string> {
  if (
    !(tool instanceof BoundedCalculator) ||
    Object.getPrototypeOf(tool) !== BoundedCalculator.prototype
  ) {
    throw new ToolResultProtectionError('unsupported');
  }
  let result: unknown;
  try {
    result = await runOutsideTracing(() => BoundedCalculator.prototype._call.call(tool, input));
  } catch {
    throw new ToolResultProtectionError('unavailable');
  }
  if (typeof result !== 'string') throw new ToolResultProtectionError('unsupported');
  return result;
}

export type ToolBatchLoader = ((
  toolNames: string[],
  agentId?: string,
  /** Immutable run configuration available before deferred tools connect. */
  configurable?: Record<string, unknown>,
  /** SDK-owned live caller capability projection for this agent context. */
  callerCapabilityProjection?: CallerCapabilityProjectionSnapshot,
  /** Effective cancellation signal for this tool-execute batch. */
  signal?: AbortSignal,
  /** SDK-authored lineage; never derive child identity from saved agent IDs. */
  executionContext?: SubagentExecutionContext,
) => Promise<{
  loadedTools: StructuredToolInterface[];
  /** Additional configurable properties to merge (e.g., userMCPAuthMap) */
  configurable?: Record<string, unknown>;
  /** The batch's MCP sign-in tools, which the host runs itself instead of loading. */
  mcpSignIns?: ReadonlyMap<string, MCPSignInRunner>;
  /** The batch's MCP tools that the executing agent was not given. */
  mcpRefused?: ReadonlySet<string>;
  /** The batch's other tools that the executing agent was not given. */
  refused?: ReadonlySet<string>;
  /** The batch's tools that must not run this time, each with what the model is told. */
  unavailable?: ReadonlyMap<string, string>;
}>) & {
  /** Those of the names that the executing agent was given, whether or not they load. */
  given?: (
    toolNames: readonly string[],
    agentId?: string,
    executionContext?: SubagentExecutionContext,
  ) => string[];
};

type Blocked = (call: ToolCallRequest, req: ServerRequest | undefined, content?: string) => boolean;
const calculatorLoaders = new WeakMap<
  EventHandler,
  {
    load: ToolBatchLoader;
    blocked: Blocked;
  }
>();

export function bindCalculatorLoader(
  handler: EventHandler,
  load: ToolBatchLoader,
  blocked: Blocked,
): void {
  calculatorLoaders.set(handler, { load, blocked });
}

/** A protected batch has no host-owned output observers or alternate execution path. */
export function protectCalculatorHandler(
  handler: EventHandler | undefined,
  agentId: string,
  signal: AbortSignal,
): EventHandler {
  const bindings = handler != null ? calculatorLoaders.get(handler) : undefined;
  if (bindings == null) throw new ToolResultProtectionError('incompatible');
  const { load, blocked } = bindings;
  const claimed = new Set<string>();
  return {
    handle: async (_event, batch: ToolExecuteBatchRequest) => {
      const active =
        batch.signal != null && batch.signal !== signal
          ? AbortSignal.any([signal, batch.signal])
          : signal;
      try {
        if (active.aborted) throw new ToolResultProtectionError('cancelled');
        const [call] = batch.toolCalls;
        if (
          batch.agentId !== agentId ||
          batch.executionContext != null ||
          batch.toolCalls.length !== 1 ||
          call.name !== CalculatorToolName ||
          !call.id ||
          claimed.has(call.id) ||
          call.runtimeSessionHint != null ||
          call.codeSessionContext != null ||
          call.args == null ||
          Object.keys(call.args).length !== 1 ||
          typeof call.args.input !== 'string'
        ) {
          throw new ToolResultProtectionError('unsupported');
        }
        // Keep the claim even if dispatch or SDK inspection fails.
        claimed.add(call.id);
        const { loadedTools, configurable } = await runOutsideTracing(() =>
          load(
            [CalculatorToolName],
            agentId,
            batch.configurable,
            batch.callerCapabilityProjection,
            active,
          ),
        );
        if (loadedTools.length !== 1) throw new ToolResultProtectionError('unsupported');
        const req = (configurable?.req ?? batch.configurable?.req) as ServerRequest | undefined;
        if (active.aborted) throw new ToolResultProtectionError('cancelled');
        if (blocked(call, req)) {
          throw new ToolResultProtectionError('blocked');
        }
        const content = await invokeProtectedCalculator(loadedTools[0], call.args.input);
        if (active.aborted) throw new ToolResultProtectionError('cancelled');
        // The SDK skips inspection for empty strings. Do not hand one off as success.
        if (content === '' || blocked(call, req, content)) {
          throw new ToolResultProtectionError('blocked');
        }
        batch.resolve([{ toolCallId: call.id, status: 'success', content }]);
      } catch (error) {
        batch.reject(
          error instanceof ToolResultProtectionError
            ? error
            : new ToolResultProtectionError('unavailable'),
        );
      }
    },
  };
}
