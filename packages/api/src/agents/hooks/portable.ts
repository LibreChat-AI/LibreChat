import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type {
  HookRegistry,
  PreToolUseHookInput,
  PostToolUseHookInput,
  PostToolUseFailureHookInput,
} from '@librechat/agents';
import type { ProcessResult, Spawn } from './process';
import type { GuardFailureRule } from './guard';
import { describeExit, runProcess } from './process';
import { spawnWindowsProgram } from './windows';

/** The events of Agent Plugins §7.3. A client that supports portable hooks supports all of them. */
export const PORTABLE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;
export type PortableHookEvent = (typeof PORTABLE_HOOK_EVENTS)[number];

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
  PreToolUse: ToolInput;
  PostToolUse: ToolInput & { tool_result: unknown };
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

export interface RegisterPortableHooksOptions {
  registry: HookRegistry;
  plugins: readonly PortableHookPlugin[];
  context: { sessionId: string; cwd: string };
  timeoutMs: number;
  /** What a `PreToolUse` handler that failed means for the call. The operator's rule, not ours. */
  onGuardFailure: GuardFailureRule;
}

function toolFields(
  input: PreToolUseHookInput | PostToolUseHookInput | PostToolUseFailureHookInput,
): Pick<ToolInput, 'tool_use_id' | 'tool_name' | 'tool_input'> {
  return {
    tool_use_id: input.toolUseId,
    tool_name: input.toolName,
    tool_input: input.toolInput,
  };
}

/**
 * Registers the tool events of portable hooks for one run. A plugin can only tighten: its `allow`
 * is no opinion here, because every question LibreChat asks comes from a rule or from the person.
 */
export function registerPortableToolHooks(options: RegisterPortableHooksOptions): void {
  const { registry, plugins, context, timeoutMs, onGuardFailure } = options;
  const common: CommonInput = { session_id: context.sessionId, cwd: context.cwd };
  /** The runner ends a handler itself, so that a slow one is reported as such. */
  const timeout = timeoutMs + 2 * KILL_GRACE_MS;
  /** PowerShell needs `PATHEXT` to find and run programs. */
  const { PATHEXT } = process.env;
  const inherited = { ...getDefaultEnvironment(), ...(PATHEXT !== undefined && { PATHEXT }) };

  for (const { id, root, dataDirectory, hooks } of plugins) {
    const env = { ...inherited, PLUGIN_ROOT: root, PLUGIN_DATA: dataDirectory };
    const run = async <E extends PortableHookEvent>(
      event: E,
      handler: PortableHookHandler,
      input: PortableHookInputs[E],
      signal: AbortSignal,
    ): Promise<PortableHookResult<E>> => {
      const result = await runPortableHook({
        event,
        input,
        handler,
        root,
        env,
        timeoutMs,
        signal,
      });
      if (!result.ok) {
        logger.warn(`[pluginHooks] ${id} ${event}: a handler ${result.error.message}`);
      }
      return result;
    };

    for (const handler of hooks.PreToolUse ?? []) {
      registry.register('PreToolUse', {
        timeout,
        /** §7.3.6: a guard judges the arguments the tool will get, after every rewrite. */
        final: true,
        hooks: [
          async (input, signal) => {
            const fields = { ...common, ...toolFields(input) };
            const result = await run('PreToolUse', handler, fields, signal);
            if (!result.ok) {
              return onGuardFailure({ plugin: id, message: result.error.message });
            }
            return result.answer?.decision === 'deny' ? result.answer : {};
          },
        ],
      });
    }

    for (const handler of hooks.PostToolUse ?? []) {
      const review = async (
        input: PostToolUseHookInput | PostToolUseFailureHookInput,
        signal: AbortSignal,
      ): Promise<{ additionalContext?: string }> => {
        const toolResult = 'error' in input ? input.error : (input.toolOutput ?? null);
        const fields = { ...common, ...toolFields(input), tool_result: toolResult };
        const result = await run('PostToolUse', handler, fields, signal);
        return result.ok && result.answer
          ? { additionalContext: result.answer.additional_context }
          : {};
      };
      registry.register('PostToolUse', { timeout, hooks: [review] });
      registry.register('PostToolUseFailure', { timeout, hooks: [review] });
    }
  }
}
