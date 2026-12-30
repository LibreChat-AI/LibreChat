import type { PluginGuardFailure, PluginNote } from 'librechat-data-provider';
import type { HookRegistry } from '@librechat/agents';
import type { ContinuationMessage } from './continuation';
import type { PluginHookRuntimeContext } from './runtime';
import type { ToolNames } from '~/agents/hitl/names';
import type { ToolProfiler } from './portable';

/** A message on its way in, after filters and moderation. Plugins get its text and the ids only. */
export interface SubmissionCheck {
  prompt: string;
  sessionId: string;
  userId?: string;
  /** Whether the sender can be asked when a check fails. */
  canAsk: boolean;
  /** The sender chose to send the message although a check failed. Counts for failures only. */
  sendUnchecked?: boolean;
}

/** What one plugin says about a message. */
export interface PluginAnswer {
  plugin: string;
  refusal?: string;
  failures: ReadonlyArray<{ demand?: PluginGuardFailure; slow?: boolean }>;
  notes: readonly string[];
}

export type SubmissionVerdict =
  | { ok: true; context: PluginNote[] }
  | { ok: false; code: 'prompt_refused'; plugin: string; reason: string }
  /** `canSend`: the sender may send the message all the same. `slow`: it ran out of its time. */
  | { ok: false; code: 'prompt_check_failed'; plugin: string; canSend: boolean; slow?: boolean };

export type SubmissionChecker = (
  check: SubmissionCheck,
  signal: AbortSignal,
) => Promise<SubmissionVerdict>;

/** A message that another process has checked. */
export interface HostedSubmission extends SubmissionCheck {
  /** The hooks which that process knows, by the names of their plugins. */
  hooks: string[];
}

export type SubmissionHost = (
  check: HostedSubmission,
  signal: AbortSignal,
  onGuardFailure?: PluginGuardFailure,
) => Promise<SubmissionVerdict>;

/** The plugins that read messages, and what it means when none of them answers. */
export interface SubmissionPlugins {
  unanswered: PluginAnswer[];
  onGuardFailure: PluginGuardFailure | undefined;
  /** After this long every one of them has answered or run out of its own time. */
  limitMs: number;
}

/**
 * The hooks that have to read the messages of a run, as the process that took its request knows
 * them, and what it means when the process that runs it does not have one of them.
 */
export interface MessageReaders {
  hooks: Array<{ plugin: string; demand?: PluginGuardFailure }>;
  onGuardFailure?: PluginGuardFailure;
}

export interface PluginHookSourceOptions {
  registry: HookRegistry;
  context?: PluginHookRuntimeContext;
  /** Whether the run can raise resumable `ask` interrupts (HITL wiring attached). */
  askDecisionSupported?: boolean;
  names?: ToolNames;
  profiler?: ToolProfiler;
  /** For a run that goes on after a pause: what it said and was told before. */
  readEarlier?: () => Promise<readonly ContinuationMessage[]>;
  /** `false` where a hook that asks for more could not make the agent go on. */
  canContinue?: boolean;
}

/** A chat that is about to ask the model for the first time. */
export interface SessionStart {
  sessionId: string;
  /** Asked only where a plugin wants to know. Whether nobody has told the plugins yet. */
  isDue: () => Promise<boolean>;
  /** Stores what they say at once, so that a turn that fails later does not lose it. */
  keep?: (notes: PluginNote[]) => Promise<void>;
}

/**
 * Host-supplied provider of plugin hooks for agent runs. Keeps the dependency
 * direction one-way: the run seam reads hooks through this seam while the
 * plugins package (which imports agents code) registers the implementation at
 * startup — mirroring the tool-approval hook registry pattern.
 */
export interface PluginHookSource {
  hasHooks(): boolean;
  /** Whether a ready deployment hook can participate in tool-approval decisions. */
  hasToolApprovalHooks?(toolNames?: readonly string[]): boolean;
  register(options: PluginHookSourceOptions): number;
  /** Stands for the plugins and hooks of this process. Equal where another process has the same. */
  fingerprint?(): string;
  /** Whether nothing may run without every guard that the plugins declare. */
  requiresGuards?(): boolean;
  /** The plugins that read messages before the agent does, if there are any. */
  submissionPlugins?(): SubmissionPlugins | undefined;
  /** Asks them, in this process. */
  checkSubmission?: SubmissionChecker;
  /** Whether a plugin wants to know when a chat starts. */
  startsSessions?(): boolean;
  /** Tells plugins that a chat starts, and gives back what they tell the model. */
  startSession?(start: SessionStart): Promise<PluginNote[]>;
}

let source: PluginHookSource | undefined;

export function setPluginHookSource(next: PluginHookSource | undefined): void {
  source = next;
}

export function getPluginHookSource(): PluginHookSource | undefined {
  return source;
}
