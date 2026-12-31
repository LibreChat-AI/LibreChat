import {
  Tools,
  Constants,
  ContentTypes,
  ToolCallTypes,
  isMemoryTool,
  A2A_STEP_TOOL,
  parseCommandOutput,
  isBlockedToolOutput,
  isMemoryFailureOutput,
  resolveDisplayToolCall,
} from 'librechat-data-provider';
import type {
  Agents,
  TAttachment,
  PartMetadata,
  FunctionToolCall,
  StoredContentPart,
} from 'librechat-data-provider';
import type { ToolPreparationInput } from './preparation';
import { backgroundTaskOutcome, parseBackgroundTaskOutput } from './background';
import { parseBackgroundHandle, splitBackgroundAttachments } from './handle';
import { isArtifactWriter, parseRefusal } from './exhibit';
import { resolveToolCallPhase } from './toolCallPhase';
import { isBashProgrammaticToolCall } from './routing';
import { filterAttachmentsForPart } from '../files';
import { isToolCallPreparing } from './preparation';
import { isUnreported, readA2AStep } from './steps';
import { isDoubtful } from './rating';
import { isError } from './output';

/**
 * The one place a tool call's outcome is decided for anything that SUMMARIZES
 * calls — a group header, a live fold's line. Each signal below was added
 * because a summary disagreed with the card it stood for: the run step's
 * terminal verdict, memory tools' prose failures, a backgrounded task's status
 * attachment and its cancelled flag. A summary that derives its own verdict
 * re-learns those one review at a time, so it reads this instead.
 */
export interface ToolMeta {
  name: string;
  /** The remote agent's name for its own step. Every other call is labeled by `name`. */
  label?: string;
  iconName: string;
  hasOutput: boolean;
  failed: boolean;
  cancelled: boolean;
  preparing?: boolean;
  /** Set for a call that finished with nothing to show. */
  empty?: boolean;
  /** Set for a call whose result may not be what its label says. A failed call already says more. */
  doubtful?: boolean;
  /** Set for a call that a reviewer or a rule kept from running; see {@link isNotRun}. */
  notRun?: boolean;
  /** Set for a remote agent's step that ended without a result, so nothing says that it ran. */
  unreported?: boolean;
  /** Set for a detached task: its dispatch step is long closed, so whether the
   *  WORK is still going is a separate fact — the cards say "Running in
   *  background" until a status marker or harvested files arrive. */
  background?: 'running' | 'finished';
}

const FAILURES = new Set<PartMetadata['cause']>(['failed', 'timeout', 'unstarted']);

/**
 * The run closes a step as completed even when its tool never started or ran out of time. A card
 * and every summary of it read the status here, so that they agree on such a call.
 */
export function settledStatus({
  cause,
  runStepStatus,
}: Pick<PartMetadata, 'cause' | 'runStepStatus'>): PartMetadata['runStepStatus'] {
  return runStepStatus === 'completed' && FAILURES.has(cause) ? 'failed' : runStepStatus;
}

/**
 * True once a call ended without running: the reviewer rejected it or answered in its place, or a
 * rule refused it without asking anybody. The run closes all of them as completed, with an output
 * like any other: `Blocked: …`, or the reviewer's own words. The decision tells a reviewed call from
 * one that ran. A rule leaves no decision, but its call was never handed to the tool, so a tool that
 * prints the same words keeps its result.
 */
export function isNotRun({
  approval,
  output,
  runStepStatus,
  toolDispatchedAt,
  toolExecutionDurationMs,
}: Pick<Agents.ToolCall, 'approval'> &
  Pick<PartMetadata, 'runStepStatus' | 'toolDispatchedAt' | 'toolExecutionDurationMs'> & {
    output?: string | null;
  }): boolean {
  const isReviewed = approval?.decision === 'reject' || approval?.decision === 'respond';
  const isRefused =
    isBlockedToolOutput(output) && toolDispatchedAt == null && toolExecutionDurationMs == null;
  if (!isReviewed && !isRefused) {
    return false;
  }
  return runStepStatus == null ? !!output : runStepStatus === 'completed';
}

function isPreparingTool(
  call: ToolPreparationInput,
  outcome: Pick<ToolMeta, 'hasOutput' | 'failed' | 'cancelled'>,
): boolean {
  return !outcome.hasOutput && !outcome.failed && !outcome.cancelled && isToolCallPreparing(call);
}

function hasFailedOutput(output: unknown): boolean {
  return typeof output === 'string' && isError(output);
}

/** A create_file overwrite displays the edit glyph in its own row. Headers use
 *  the same identity, without changing the tool name used for labels/counts. */
export function getToolIconName(
  name: string,
  args?: string | Record<string, unknown>,
  output?: string | null,
): string {
  if (name === 'create_file' && output?.startsWith('Updated ')) {
    return 'edit_file';
  }
  return isBashProgrammaticToolCall(name, args) ? Tools.bash_tool : name;
}

/**
 * Group metadata must agree with the individual card, which resolves its
 * outcome from the run step's terminal verdict through `resolveToolCallPhase`.
 * Reading output alone leaves a step the run closed as `failed` with empty or
 * benign output counted as neither failed nor finished, so the group sits on
 * "Running" until the response ends and then reports that it ran successfully
 * with no failures while the card beside it shows the failure. A closed step
 * is never running. Parts carrying no terminal status keep the legacy
 * output/progress signal, which is all the older endpoints emit.
 */
function resolveOutcome(
  runStepStatus: PartMetadata['runStepStatus'],
  completed: boolean,
  hasError: boolean,
): Pick<ToolMeta, 'hasOutput' | 'failed' | 'cancelled'> {
  if (runStepStatus == null) {
    return { hasOutput: completed, failed: hasError, cancelled: false };
  }
  const phase = resolveToolCallPhase({
    runStepStatus,
    displayProgress: 1,
    reportedProgress: 1,
    isSubmitting: false,
    hasError,
  });
  return {
    hasOutput: phase !== 'running',
    failed: phase === 'failed',
    /** Tracked separately from `failed`: a stopped step is settled and not an
     *  error, but the group still must not auto-collapse under a
     *  success-sounding header with the only cancellation notice hidden in the
     *  panel. */
    cancelled: phase === 'cancelled',
  };
}

export function getToolMeta(
  part: StoredContentPart,
  attachmentsByToolCallId?: Record<string, TAttachment[] | undefined>,
  /** Step ids other parts with this provider id already own. A call that has
   *  no step yet must not inherit what an earlier occurrence produced. */
  siblingStepIds?: ReadonlySet<string>,
): ToolMeta | null {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return null;
  }
  const toolCall = part[ContentTypes.TOOL_CALL];
  if (!toolCall) {
    return null;
  }
  /** Terminal verdict lives on the outer `tool_call` object (`PartMetadata`),
   *  not on the per-variant payload, so it is read before any narrowing cast. */
  const runStepStatus = settledStatus(toolCall);
  // A client handoff is not an action executed (or cancelled) by this agent.
  if (
    toolCall.clientToolCall &&
    runStepStatus == null &&
    !('output' in toolCall && toolCall.output != null)
  )
    return null;

  const isStandard =
    'args' in toolCall && (!toolCall.type || toolCall.type === ToolCallTypes.TOOL_CALL);
  if (isStandard) {
    /** `agentId` disambiguates attachments when a handoff response repeats a
     *  provider tool-call id across agents; `filterAttachmentsForPart` reads it
     *  the same way. */
    /** A dispatcher call is named, iconed and judged as the tool it ran. */
    const tc = resolveDisplayToolCall(
      toolCall as Agents.ToolCall & { progress?: number; agentId?: string },
    );
    /** Subagents can finish with `progress === 1` and no final output
     *  text (the parent saw "" / undefined back). Fall back to progress
     *  so the group header flips from "Running N agents" to "Ran N
     *  agents" on completion even when the child returned no text. */
    const completed = !!tc.output || tc.progress === 1;
    const name = tc.name ?? '';
    /** What it returned is a refusal or the reviewer's, never the tool's own verdict. */
    if (isNotRun(tc)) {
      return {
        name,
        iconName: getToolIconName(name, tc.args),
        hasOutput: true,
        failed: false,
        cancelled: false,
        notRun: true,
      };
    }
    const iconName = getToolIconName(name, tc.args, tc.output);
    const label = name === A2A_STEP_TOOL ? readA2AStep(tc.args).tool : '';
    /** Memory tools report failure in prose ("Invalid key ...") that generic
     *  `isError` parsing does not recognize, so `MemoryCall` classifies it with
     *  its own predicate. Reuse that here or a persisted call with no terminal
     *  status shows a failed card inside a group claiming success. */
    const ownAttachments = filterAttachmentsForPart(
      attachmentsByToolCallId?.[tc.id ?? ''],
      tc.agentId,
      toolCall.stepId,
      toolCall.stepId == null ? siblingStepIds : undefined,
    );
    /** `MemoryCall` also fails on a memory-error ARTIFACT, which arrives as an
     *  attachment beside output that can read as a success. */
    const failedOutput = isMemoryTool(name)
      ? isMemoryFailureOutput(name, tc.output ?? '') ||
        (ownAttachments ?? []).some((attachment) => attachment[Tools.memory]?.type === 'error')
      : hasFailedOutput(tc.output) ||
        (isArtifactWriter(name) && parseRefusal(tc.output) !== undefined) ||
        /** `BashCall` fails an attached-workspace command that reports a
         *  non-zero exit; only the server marker says the trailer is real. */
        (name === Tools.bash_tool &&
          toolCall.executor === 'attached_workspace' &&
          parseCommandOutput(tc.output ?? '')?.failed === true);
    /** A backgrounded bash/code task reports its verdict through a
     *  `background_task_status` attachment, not its output: the dispatch step
     *  keeps a benign handle and usually closes as `completed`. The child card
     *  folds that marker in as `extraError`, so without it here the group
     *  reported no failed action beside a card showing failure. Correlated the
     *  same way the child is, since provider tool-call ids repeat across agents
     *  and execution steps in handoff responses. */
    const backgroundHandle = parseBackgroundHandle(tc.output);
    const { backgroundStatus, fileAttachments } = splitBackgroundAttachments(ownAttachments, tc.id);
    const backgroundSettled = backgroundStatus != null || (fileAttachments?.length ?? 0) > 0;
    const backgroundFailed = backgroundHandle != null && backgroundStatus === 'error';
    const polled =
      name === Constants.CHECK_BACKGROUND_TASK ? parseBackgroundTaskOutput(tc.output) : null;
    const polledOutcome = backgroundTaskOutcome(polled);
    const backgroundCancelled =
      tc.backgroundTask?.cancelled === true ||
      (backgroundHandle != null && backgroundStatus === 'cancelled') ||
      polledOutcome === 'cancelled';
    const outcome = resolveOutcome(
      backgroundCancelled ? 'cancelled' : runStepStatus,
      completed,
      failedOutput || backgroundFailed || polledOutcome === 'failed',
    );
    return {
      name,
      iconName,
      ...(label && { label }),
      ...(name === A2A_STEP_TOOL &&
        isUnreported({ output: tc.output, runStepStatus }) && { unreported: true }),
      ...(backgroundHandle != null && {
        background: backgroundSettled ? ('finished' as const) : ('running' as const),
      }),
      ...(toolCall.cause === 'empty' &&
        outcome.hasOutput &&
        !outcome.failed &&
        !outcome.cancelled && { empty: true }),
      ...(toolCall.rating != null &&
        isDoubtful(toolCall.rating) &&
        !outcome.failed &&
        !outcome.cancelled && { doubtful: true }),
      ...outcome,
      ...(isPreparingTool(tc, outcome) && { preparing: true }),
    };
  }

  if (toolCall.type === ToolCallTypes.CODE_INTERPRETER) {
    const ci = (toolCall as { code_interpreter?: { outputs?: unknown[] } }).code_interpreter;
    return {
      name: 'code_interpreter',
      iconName: 'code_interpreter',
      ...resolveOutcome(runStepStatus, (ci?.outputs?.length ?? 0) > 0, false),
    };
  }

  if (toolCall.type === ToolCallTypes.RETRIEVAL || toolCall.type === ToolCallTypes.FILE_SEARCH) {
    const output = (toolCall as { output?: string }).output;
    return {
      name: 'file_search',
      iconName: 'file_search',
      ...resolveOutcome(runStepStatus, !!output, hasFailedOutput(output)),
    };
  }

  if (toolCall.type === ToolCallTypes.FUNCTION && ToolCallTypes.FUNCTION in toolCall) {
    const fn = (toolCall as FunctionToolCall).function;
    const outcome = resolveOutcome(
      runStepStatus,
      !!fn.output || toolCall.progress === 1,
      hasFailedOutput(fn.output),
    );
    const call = {
      args: fn.arguments as string,
      output: fn.output,
      progress: toolCall.progress,
      runStepStatus,
      toolPreparationStartedAt: toolCall.toolPreparationStartedAt,
      toolDispatchedAt: toolCall.toolDispatchedAt,
    };
    return {
      name: fn.name,
      iconName: fn.name,
      ...outcome,
      ...(isPreparingTool(call, outcome) && { preparing: true }),
    };
  }

  return null;
}

export type SpanOutcome = { failed: number; cancelled: number };

/** True when every call a summary stands for failed: the one case where the
 *  summary itself, not only the failed rows and the count, reads as failed. */
export function isSpanFailed(failed: number, total: number): boolean {
  return failed > 0 && failed >= total;
}

/** Mixed outcomes keep tool identity. The count still exposes every failed
 *  call, without turning the whole summary into an error indicator. */
export function getOutcomeStatus({
  failed,
  cancelled,
  total,
}: SpanOutcome & { total: number }): 'failed' | 'cancelled' | undefined {
  if (isSpanFailed(failed, total)) {
    return 'failed';
  }
  if (cancelled > 0) {
    return 'cancelled';
  }
  return undefined;
}

export type SpanSummary = SpanOutcome & {
  /** Calls that finished with nothing to show. */
  empty: number;
  /** Calls whose result may not be what their label says. */
  doubtful: number;
  /** Calls the reviewer rejected, or answered in place of. */
  notRun: number;
  /** Actual tool calls, excluding reasoning, labels and sparse slots. */
  total: number;
  /** Consecutive uses of the last tool, reset by another tool or an agent handoff.
   *  Reasoning and labels describe the work without breaking its sequence. */
  trailingToolCount: number;
  /** The verdict for one part of the span, scoped the way the count was. */
  metaOf: (part: StoredContentPart) => ToolMeta | null;
};

type CachedMeta = {
  attachments: TAttachment[] | undefined;
  siblings: string;
  meta: ToolMeta | null;
};

/** Content parts are immutable and a streamed delta replaces only the part it
 *  touched, so a verdict is good for as long as the part object, its
 *  attachment list and its sibling steps are the same ones. */
const metaCache = new WeakMap<StoredContentPart, CachedMeta>();

type ToolCallPart = Extract<StoredContentPart, { type: ContentTypes.TOOL_CALL }>;

const toolCallIdentity = (part: ToolCallPart): { id: string; stepId?: string } => {
  const toolCall = part[ContentTypes.TOOL_CALL];
  const stepId =
    toolCall != null && 'stepId' in toolCall && typeof toolCall.stepId === 'string'
      ? toolCall.stepId
      : undefined;
  return { id: toolCall?.id ?? '', stepId };
};

/**
 * Outcome of a span for a summary that shows only its newest line: how many
 * calls failed or were stopped — an earlier call can fail while a later one is
 * still running, and the line alone would never say so — plus the verdict for
 * any single part.
 *
 * Attachment ownership follows `ContentParts`: provider ids repeat across
 * steps, so a call with no step yet excludes what an earlier occurrence of its
 * id already owns. Runs per streamed delta; unchanged parts answer from the
 * cache.
 */
export function summarizeSpan(
  parts: ReadonlyArray<StoredContentPart | undefined>,
  attachmentsByToolCallId?: Record<string, TAttachment[] | undefined>,
  recovered?: ReadonlySet<string>,
): SpanSummary {
  /** Step ownership only matters when there are attachments to route, which
   *  most runs never have — so the extra walk is paid on first need, once. */
  let stepsById: Map<string, Set<string>> | undefined;
  const ownedSteps = (id: string): Set<string> | undefined => {
    if (attachmentsByToolCallId?.[id] == null) {
      return undefined;
    }
    if (stepsById == null) {
      stepsById = new Map();
      for (const part of parts) {
        if (part?.type !== ContentTypes.TOOL_CALL) {
          continue;
        }
        const owner = toolCallIdentity(part);
        if (owner.id === '' || owner.stepId == null) {
          continue;
        }
        const steps = stepsById.get(owner.id) ?? new Set<string>();
        steps.add(owner.stepId);
        stepsById.set(owner.id, steps);
      }
    }
    return stepsById.get(id);
  };
  const metaOf = (part: StoredContentPart): ToolMeta | null => {
    if (part.type !== ContentTypes.TOOL_CALL) {
      return null;
    }
    const { id } = toolCallIdentity(part);
    const attachments = attachmentsByToolCallId?.[id];
    const siblingSteps = ownedSteps(id);
    const siblings = siblingSteps == null ? '' : Array.from(siblingSteps).join('|');
    const cached = metaCache.get(part);
    if (cached != null && cached.attachments === attachments && cached.siblings === siblings) {
      return cached.meta?.failed && recovered?.has(id)
        ? { ...cached.meta, failed: false }
        : cached.meta;
    }
    const meta = getToolMeta(part, attachmentsByToolCallId, siblingSteps);
    metaCache.set(part, { attachments, siblings, meta });
    return meta?.failed && recovered?.has(id) ? { ...meta, failed: false } : meta;
  };
  let failed = 0;
  let cancelled = 0;
  let empty = 0;
  let doubtful = 0;
  let notRun = 0;
  let total = 0;
  let trailingToolCount = 0;
  let trailingTool: string | undefined;
  for (const part of parts) {
    if (part?.type === ContentTypes.AGENT_UPDATE) {
      trailingTool = undefined;
      trailingToolCount = 0;
    }
    const meta = part == null ? null : metaOf(part);
    if (meta != null) {
      total += 1;
      /** iconName retains full tool identity (including MCP names), with Bash
       *  wrappers already normalized by the cached metadata resolver. */
      trailingToolCount = meta.iconName === trailingTool ? trailingToolCount + 1 : 1;
      trailingTool = meta.iconName;
    }
    if (meta?.failed === true) {
      failed += 1;
    }
    if (meta?.cancelled === true) {
      cancelled += 1;
    }
    if (meta?.empty === true) {
      empty += 1;
    }
    if (meta?.doubtful === true) {
      doubtful += 1;
    }
    if (meta?.notRun === true) {
      notRun += 1;
    }
  }
  return { failed, cancelled, empty, doubtful, notRun, total, trailingToolCount, metaOf };
}
