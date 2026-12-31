import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type {
  HookRegistry,
  PreToolUseHookInput,
  PostToolUseHookInput,
  PostToolUseFailureHookInput,
} from '@librechat/agents';
import type { ContinuationMessage } from './continuation';
import type { ProcessResult, Spawn } from './process';
import type { GuardFailureRule } from './guard';
import { findAsker, followsHook, awaitsCaller } from './continuation';
import { describeExit, runProcess } from './process';
import { spawnWindowsProgram } from './windows';
import { childEnv } from '~/utils/childEnv';

/** The events of Agent Plugins §7.3. A client that supports portable hooks supports all of them. */
export const PORTABLE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;
export type PortableHookEvent = (typeof PORTABLE_HOOK_EVENTS)[number];

/** The folder of the agent where its code runs. No folder of this machine stands for it. */
export const AGENT_FOLDER = '/mnt/data';

type FileOperation = { kind: 'edit' | 'write'; path: string };

/** Agent Plugins §7.3.6: a pending call in words that every client shares. */
interface ProfileInputs {
  mcp: { name: string; arguments: Record<string, unknown> };
  shell: { command: string };
  'file.read': { path: string };
  'file.modify': { operations: FileOperation[] };
  'web.search': { queries: string[] };
}
export type ToolProfile = {
  [Name in keyof ProfileInputs]: { name: Name; input: ProfileInputs[Name] };
}[keyof ProfileInputs];

type TextContent = { type: 'text'; text: string };
export type FileContent = TextContent | { type: 'binary'; media_type: string; data: string };
type McpContent = TextContent | { type: 'image'; mimeType: string; data: string };

/** §7.3.7: the same call with what came of it. */
interface ProfileResults {
  mcp: { content: McpContent[] };
  'file.read': { content: FileContent[] };
  'file.modify': Record<string, never>;
}
export type CompletedToolProfile = {
  [Name in keyof ProfileResults]: {
    name: Name;
    input: ProfileInputs[Name];
    result: ProfileResults[Name];
  };
}[keyof ProfileResults];

/** A tool call as the hooks of the library are told of it. */
export interface ProfiledCall {
  /** The agent whose tool it is, also inside a subagent. */
  executingAgentId?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

export interface ToolProfiler {
  /** `undefined` where no profile fits, or where LibreChat cannot tell exactly what would happen. */
  pending(call: ProfiledCall): ToolProfile | undefined;
  completed(call: ProfiledCall, output: unknown): CompletedToolProfile | undefined;
}

const KILL_GRACE_MS = 5_000;
const spawn: Spawn | undefined = process.platform === 'win32' ? spawnWindowsProgram : undefined;
const JSON_WHITESPACE = /^[\t\n\r ]*$/;

interface ContextAnswer {
  additional_context: string;
}

interface DenyAnswer {
  decision: 'deny';
  reason: string;
}

/** §7.3.4 to §7.3.8: the only answers a handler may give, besides none. */
interface PortableHookAnswers {
  SessionStart: ContextAnswer;
  UserPromptSubmit: ContextAnswer | DenyAnswer;
  PreToolUse: { decision: 'allow' } | DenyAnswer;
  PostToolUse: ContextAnswer;
  Stop: { decision: 'continue'; reason: string };
}

export type PortableHookAnswer<E extends PortableHookEvent = PortableHookEvent> =
  PortableHookAnswers[E];

const text = z.string().min(1);
const context = z.object({ additional_context: text }).strict();
const denial = z.object({ decision: z.literal('deny'), reason: text }).strict();

const answerSchemas: { [E in PortableHookEvent]: z.ZodType<PortableHookAnswers[E]> } = {
  SessionStart: context,
  UserPromptSubmit: z.union([context, denial]),
  PreToolUse: z.union([z.object({ decision: z.literal('allow') }).strict(), denial]),
  PostToolUse: context,
  Stop: z.object({ decision: z.literal('continue'), reason: text }).strict(),
};

interface CommonInput {
  /** The same for every event of one conversation. */
  session_id: string;
  /** Absolute path of the agent's folder, which is not where the handler runs. */
  cwd: string;
}

interface ToolInput extends CommonInput {
  tool_use_id: string;
  tool_name: string;
  tool_input: unknown;
}

/** §7.3.3 allows no property beyond these. */
export interface PortableHookInputs {
  SessionStart: CommonInput;
  UserPromptSubmit: CommonInput & { prompt: string };
  PreToolUse: ToolInput & { tool_profile?: ToolProfile };
  PostToolUse: ToolInput & { tool_result: unknown; tool_profile?: CompletedToolProfile };
  Stop: CommonInput & { continuation_active: boolean };
}

/** One handler of `hooks.json`, resolved and with its placeholders replaced. */
export interface PortableHookHandler {
  command: string;
  args: string[];
}

export type PortableHookFailure =
  | 'input_invalid'
  | 'not_started'
  | 'timed_out'
  | 'cancelled'
  | 'exit_status'
  | 'output_too_large'
  | 'output_invalid';

export interface PortableHookError {
  ok: false;
  error: { code: PortableHookFailure; message: string };
}

/** `answer` is missing when the handler has no opinion. A failure is never an answer. */
export type PortableHookResult<E extends PortableHookEvent = PortableHookEvent> =
  | { ok: true; answer?: PortableHookAnswer<E> }
  | PortableHookError;

export interface PortableHookRun<E extends PortableHookEvent> {
  event: E;
  input: PortableHookInputs[E];
  handler: PortableHookHandler;
  /** Plugin root, where every handler runs. */
  root: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

function failure(code: PortableHookFailure, message: string): PortableHookError {
  return { ok: false, error: { code, message } };
}

function decode(output: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output);
  } catch {
    return undefined;
  }
}

function parseJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

/**
 * Reads what a finished handler wrote, by the rules of §7.3.3. What it wrote to standard error may
 * repeat the call or a credential, so no message carries it.
 */
export function readPortableAnswer<E extends PortableHookEvent>(
  event: E,
  result: ProcessResult,
): PortableHookResult<E> {
  if (result.code !== 0) {
    return failure('exit_status', describeExit(result.code));
  }
  if (result.truncated) {
    return failure('output_too_large', 'wrote more output than allowed');
  }
  const source = decode(result.stdout);
  if (source === undefined) {
    return failure('output_invalid', 'wrote output that is not UTF-8');
  }
  if (JSON_WHITESPACE.test(source)) {
    return { ok: true };
  }
  const parsed = answerSchemas[event].safeParse(parseJson(source));
  if (!parsed.success) {
    return failure('output_invalid', `wrote output that is no ${event} answer`);
  }
  return { ok: true, answer: parsed.data };
}

/** Runs one handler for one event. Always resolves; what a failure means is up to the caller. */
export async function runPortableHook<E extends PortableHookEvent>(
  run: PortableHookRun<E>,
): Promise<PortableHookResult<E>> {
  const { event, input, handler, root, env, timeoutMs, signal } = run;
  if (signal?.aborted) {
    return failure('cancelled', 'was cancelled');
  }
  let source: string;
  try {
    source = JSON.stringify({ hook_event_name: event, ...input });
  } catch {
    return failure('input_invalid', 'could not be given the event as JSON');
  }
  const limit = AbortSignal.timeout(timeoutMs);
  try {
    const result = await runProcess({
      ...handler,
      env,
      cwd: root,
      spawn,
      killGraceMs: KILL_GRACE_MS,
      input: source,
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (signal?.aborted) {
      return failure('cancelled', 'was cancelled');
    }
    if (limit.aborted) {
      return failure('timed_out', `took longer than ${timeoutMs} ms`);
    }
    return readPortableAnswer(event, result);
  } catch {
    return failure('not_started', 'could not be started');
  }
}

export type PortableHooks = Partial<Record<PortableHookEvent, PortableHookHandler[]>>;

/** One installed plugin with portable hooks. */
export interface PortableHookPlugin {
  id: string;
  root: string;
  dataDirectory: string;
  hooks: PortableHooks;
}

export interface PortableHookSettings {
  context: { sessionId: string; cwd: string };
  timeoutMs: number;
}

export interface RegisterPortableHooksOptions extends PortableHookSettings {
  registry: HookRegistry;
  plugins: readonly PortableHookPlugin[];
  /** What a `PreToolUse` handler that failed means for the call. The operator's rule, not ours. */
  onGuardFailure: GuardFailureRule;
  /** Knows what the tools of the run do. Without it a handler gets only the native call. */
  profiler?: ToolProfiler;
  /** For a run that goes on after a pause: what it said and was told before. */
  readEarlier?: () => Promise<readonly ContinuationMessage[]>;
  /** §7.3.8: `false` where the agent could not go on, so nobody is asked whether it should. */
  canContinue?: boolean;
  clientToolNames?: ReadonlySet<string>;
}

const commonInput = ({ context }: PortableHookSettings): CommonInput => ({
  session_id: context.sessionId,
  cwd: context.cwd,
});

type ToolHookInput = PreToolUseHookInput | PostToolUseHookInput | PostToolUseFailureHookInput;

/**
 * §7.3.6: some providers use the id of a call again in a later answer or for an agent that works
 * beside this one. Each time the call belongs to another step, whose id a pause does not change.
 * A call that no answer of a model holds, such as one from code, has no step.
 */
const toCallId = ({ stepId, runId, executingAgentId, toolUseId }: ToolHookInput): string =>
  (stepId ? [stepId, toolUseId] : [runId, executingAgentId, toolUseId]).filter(Boolean).join(':');

function toolFields(
  input: ToolHookInput,
): Pick<ToolInput, 'tool_use_id' | 'tool_name' | 'tool_input'> {
  return {
    tool_use_id: toCallId(input),
    tool_name: input.toolName,
    tool_input: input.toolInput,
  };
}

/** Runs one handler of a plugin, and logs that it failed. */
async function runHandler<E extends PortableHookEvent>(
  { id, root, dataDirectory }: PortableHookPlugin,
  {
    signal,
    ...run
  }: Pick<PortableHookRun<E>, 'event' | 'input' | 'handler' | 'timeoutMs' | 'signal'>,
): Promise<PortableHookResult<E>> {
  const result = await runPortableHook({
    ...run,
    root,
    signal,
    env: {
      ...getDefaultEnvironment(),
      ...childEnv('command'),
      PLUGIN_ROOT: root,
      PLUGIN_DATA: dataDirectory,
    },
  });
  if (!result.ok) {
    logger.warn(`[pluginHooks] ${id} ${run.event}: a handler ${result.error.message}`);
  }
  return result;
}

/** Runs every handler that a plugin has for a message, all at once and with the same input. */
export function askPortableHooks(
  plugin: PortableHookPlugin,
  prompt: string,
  settings: PortableHookSettings,
  signal: AbortSignal,
): Promise<PortableHookResult<'UserPromptSubmit'>[]> {
  const input = { ...commonInput(settings), prompt };
  const { timeoutMs } = settings;
  return Promise.all(
    (plugin.hooks.UserPromptSubmit ?? []).map((handler) =>
      runHandler(plugin, { event: 'UserPromptSubmit', input, handler, timeoutMs, signal }),
    ),
  );
}

/** What the handlers of a plugin tell the model as a chat starts. One that fails adds nothing. */
export async function startPortableHooks(
  plugin: PortableHookPlugin,
  settings: PortableHookSettings,
): Promise<string[]> {
  const input = commonInput(settings);
  const { timeoutMs } = settings;
  const results = await Promise.all(
    (plugin.hooks.SessionStart ?? []).map((handler) =>
      runHandler(plugin, { event: 'SessionStart', input, handler, timeoutMs }),
    ),
  );
  return results.flatMap((result) =>
    result.ok && result.answer ? [result.answer.additional_context] : [],
  );
}

/** The runner ends a handler itself, so that a slow one is reported as such. */
export const getPortableLimitMs = (timeoutMs: number): number => timeoutMs + 2 * KILL_GRACE_MS;

/**
 * Registers what portable hooks do in one run: they judge and review its tool calls, and may ask
 * the agent to go on. A plugin can only tighten: its `allow` is no opinion here, because every
 * question LibreChat asks comes from a rule or from the person.
 */
export function registerPortableHooks(options: RegisterPortableHooksOptions): number {
  const { registry, plugins, timeoutMs, onGuardFailure, profiler } = options;
  const common = commonInput(options);
  const timeout = getPortableLimitMs(timeoutMs);
  let registered = 0;

  for (const plugin of plugins) {
    for (const handler of plugin.hooks.PreToolUse ?? []) {
      registered += 1;
      registry.register('PreToolUse', {
        timeout,
        /** §7.3.6: a guard judges the arguments the tool will get, after every rewrite. */
        final: true,
        hooks: [
          async (toolInput, signal) => {
            const tool_profile = profiler?.pending(toolInput);
            const input = {
              ...common,
              ...toolFields(toolInput),
              ...(tool_profile && { tool_profile }),
            };
            const event = 'PreToolUse';
            const result = await runHandler(plugin, { event, input, handler, timeoutMs, signal });
            if (!result.ok) {
              return onGuardFailure({ plugin: plugin.id, message: result.error.message });
            }
            return result.answer?.decision === 'deny' ? result.answer : {};
          },
        ],
      });
    }

    for (const handler of plugin.hooks.PostToolUse ?? []) {
      const review = async (
        toolInput: PostToolUseHookInput | PostToolUseFailureHookInput,
        signal: AbortSignal,
      ): Promise<{ additionalContext?: string }> => {
        const failed = 'error' in toolInput;
        const tool_result = failed ? toolInput.error : (toolInput.toolOutput ?? null);
        /** A failure may come from the tool or from LibreChat, which §7.3.7 keeps apart. */
        const tool_profile = failed ? undefined : profiler?.completed(toolInput, tool_result);
        const input = {
          ...common,
          ...toolFields(toolInput),
          tool_result,
          ...(tool_profile && { tool_profile }),
        };
        const event = 'PostToolUse';
        const result = await runHandler(plugin, { event, input, handler, timeoutMs, signal });
        return result.ok && result.answer
          ? { additionalContext: result.answer.additional_context }
          : {};
      };
      registered += 1;
      registry.register('PostToolUse', { timeout, hooks: [review] });
      registry.register('PostToolUseFailure', { timeout, hooks: [review] });
    }
  }
  return registered + registerStop(options);
}

/**
 * §7.3.8. All handlers run in one hook, so that they get the same input and the agent goes on once
 * with every reason.
 */
function registerStop(options: RegisterPortableHooksOptions): number {
  const { registry, plugins, timeoutMs, readEarlier, canContinue = true } = options;
  if (!canContinue) {
    return 0;
  }
  const handlers = plugins.flatMap((plugin) =>
    (plugin.hooks.Stop ?? []).map((handler) => ({ plugin, handler })),
  );
  if (handlers.length === 0) {
    return 0;
  }
  /** Whether hooks of any kind asked for the work that ends now. Unknown after a pause. */
  let continued: boolean | undefined;
  let asked = false;

  registry.register('Stop', {
    timeout: getPortableLimitMs(timeoutMs),
    hooks: [
      async (stop, signal) => {
        const { messages, stopReason, continuationCount, continuationBudgetRemaining } = stop;
        asked = false;
        if (stopReason != null || awaitsCaller(messages, options.clientToolNames)) {
          return {};
        }
        continued ??= continuationCount > 0 && followsHook((await readEarlier?.()) ?? []);
        /** §7.3.8: what a person asks for meanwhile is new work. */
        if (findAsker(messages) === 'steer') {
          continued = false;
        }
        const input = { ...commonInput(options), continuation_active: continued };
        const results = await Promise.all(
          handlers.map(({ plugin, handler }) =>
            runHandler(plugin, { event: 'Stop', input, handler, timeoutMs, signal }),
          ),
        );
        const reasons = results.flatMap((result) =>
          result.ok && result.answer ? [result.answer.reason] : [],
        );
        asked = reasons.length > 0;
        /** With no continuation left, the library ends the run with an error if one is asked for. */
        if (!asked || continuationBudgetRemaining === 0) {
          return {};
        }
        return { decision: 'block', additionalContext: reasons.join('\n\n') };
      },
    ],
  });

  /** Runs once the answers of all `Stop` hooks are known. */
  registry.register('StopFinalize', {
    hooks: [
      ({ continuationPlanned }) => {
        continued = continuationPlanned;
        if (asked && !continuationPlanned) {
          logger.warn('[pluginHooks] A plugin asked the agent to go on, but the run had to end');
        }
        return {};
      },
    ],
  });
  return handlers.length;
}
